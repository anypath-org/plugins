//! What the window shows and how it answers to keys and the pointer: a
//! search box over a grid of pictures.
use crate::img::{Img, Pic, Rect};
use crate::language::say;
use crate::paint::{block, panel, stroke};
use crate::text::Fonts;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// The size of the window, before scaling.
pub const SIZE: (f64, f64) = (640.0, 480.0);
/// Pictures are shown this large.
pub const SIDE: f32 = 96.0;
const HEAD: f32 = 58.0;
const FOOT: f32 = 30.0;
const PAD: f32 = 14.0;
const COLUMNS: usize = 5;
const CELL: f32 = 130.0;
const LABEL: f32 = 28.0;
const LINE: f32 = 28.0;
/// So many pictures stay in memory.
const KEPT: usize = 240;

#[derive(Clone, Debug, PartialEq)]
pub enum Input {
    Text(String),
    /// What an input method has so far.
    Compose(String),
    Backspace,
    Delete,
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
    All,
    Enter,
    Escape,
    Move(f32, f32),
    Leave,
    Click,
    /// The right button: what can be done with the one at the pointer.
    Menu,
    /// The same for the chosen one, by key.
    MenuKey,
    /// In pixels, positive towards the top.
    Wheel(f32),
}

/// In which form a picture is copied.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum How {
    /// As fits it: an animation as a file, others as a picture.
    Best,
    Still,
    File,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Out {
    Close,
    Copy(String, How),
    /// The tags of a picture were entered.
    Tag(String, String),
    Remove(String),
}

/// A picture on offer.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Offer {
    pub id: String,
    pub title: String,
    pub tags: String,
    pub animated: bool,
}

/// What a line of the menu does.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Act {
    Copy(How),
    Tag,
    /// Asks first.
    Ask,
    Remove,
    Nothing,
}
struct Menu {
    about: Offer,
    lines: Vec<(String, Act)>,
    /// Lines with a rule above.
    rules: Vec<usize>,
    chosen: Option<usize>,
    at: Rect,
}
/// An animation as it runs.
struct Film {
    id: String,
    frames: Vec<(Pic, Duration)>,
    at: usize,
    next: Instant,
}

struct Colors {
    back: [u8; 3],
    text: [u8; 3],
    muted: [u8; 3],
    line: [u8; 4],
    chosen: [u8; 4],
    select: [u8; 4],
    accent: [u8; 4],
    blank: [u8; 4],
}
fn colors(dark: bool) -> Colors {
    if dark {
        Colors { back: [30, 36, 43], text: [232, 237, 242], muted: [147, 161, 175], line: [255, 255, 255, 26], chosen: [255, 255, 255, 30], select: [53, 196, 165, 90], accent: [53, 196, 165, 255], blank: [255, 255, 255, 22] }
    } else {
        Colors { back: [250, 251, 252], text: [24, 33, 43], muted: [107, 118, 132], line: [24, 33, 43, 26], chosen: [24, 33, 43, 20], select: [0, 133, 111, 60], accent: [0, 133, 111, 255], blank: [24, 33, 43, 16] }
    }
}

pub struct View {
    scale: f32,
    pub dark: bool,
    query: String,
    /// In bytes.
    caret: usize,
    marked: bool,
    composed: String,
    /// What is looked for has changed.
    asked: bool,
    /// Nothing is kept at all.
    pub empty: bool,
    shown: Vec<Offer>,
    /// The titles of the parts of the grid, and where each offer is in it.
    parts: Vec<(String, f32)>,
    spots: Vec<(f32, f32)>,
    pics: HashMap<String, (Pic, u64)>,
    /// Counts up, to tell which pictures were seen last.
    turn: u64,
    film: Option<Film>,
    menu: Option<Menu>,
    /// The tags of this picture are being typed, in place of what is
    /// searched.
    tagging: Option<Offer>,
    chosen: usize,
    scroll: f32,
    pointer: Option<(f32, f32)>,
    /// A line at the bottom instead of the help.
    note: Option<String>,
}

impl View {
    pub fn new(scale: f32, dark: bool) -> Self {
        Self {
            scale,
            dark,
            query: String::new(),
            caret: 0,
            marked: false,
            composed: String::new(),
            asked: true,
            empty: false,
            shown: Vec::new(),
            parts: Vec::new(),
            spots: Vec::new(),
            pics: HashMap::new(),
            turn: 0,
            film: None,
            menu: None,
            tagging: None,
            chosen: 0,
            scroll: 0.0,
            pointer: None,
            note: None,
        }
    }

    /// Pictures have to be loaded anew when the scale changes.
    pub fn rescale(&mut self, scale: f32) {
        if scale != self.scale {
            self.scale = scale;
            self.pics.clear();
            self.film = None;
        }
    }
    pub fn side(&self) -> usize {
        (SIDE * self.scale).round() as usize
    }
    pub fn size(&self) -> (usize, usize) {
        ((SIZE.0 as f32 * self.scale).round() as usize, (SIZE.1 as f32 * self.scale).round() as usize)
    }

    /// What to look for, when that has changed since it was last asked.
    pub fn wanted(&mut self) -> Option<String> {
        std::mem::take(&mut self.asked).then(|| self.sought())
    }
    pub fn again(&mut self) {
        self.asked = true;
    }
    /// What was found, in parts with titles. The one chosen stays so when it
    /// is still there, unless something else was typed.
    pub fn offer(&mut self, parts: Vec<(String, Vec<Offer>)>) {
        let kept = self.shown.get(self.chosen).map(|o| o.id.clone()).filter(|_| self.chosen > 0);
        (self.shown, self.parts, self.spots) = Default::default();
        let (cell, mut y) = (self.cell(), 0.0);
        for (title, list) in parts.into_iter().filter(|p| !p.1.is_empty()) {
            self.parts.push((title, y));
            y += LABEL;
            self.spots.extend((0..list.len()).map(|n| (PAD + (n % COLUMNS) as f32 * cell, y + (n / COLUMNS) as f32 * CELL)));
            y += list.len().div_ceil(COLUMNS) as f32 * CELL;
            self.shown.extend(list);
        }
        self.chosen = kept.and_then(|id| self.shown.iter().position(|o| o.id == id)).unwrap_or(self.chosen.min(self.shown.len().saturating_sub(1)));
        self.scroll = self.scroll.clamp(0.0, self.reach());
        self.menu = None;
    }
    fn cell(&self) -> f32 {
        (SIZE.0 as f32 - 2.0 * PAD) / COLUMNS as f32
    }
    /// Goes to the newest picture, as after one was taken in.
    pub fn newest(&mut self) {
        self.query.clear();
        self.composed.clear();
        (self.caret, self.marked, self.asked, self.tagging, self.menu) = (0, false, true, None, None);
        self.front();
    }
    /// Chooses the first one.
    pub fn front(&mut self) {
        (self.chosen, self.scroll) = (0, 0.0);
    }

    /// The pictures in sight that are not loaded.
    pub fn missing(&self) -> Vec<String> {
        let a = self.area();
        let off = a.y - self.scroll.round() as i32;
        let mut out: Vec<String> = Vec::new();
        for (i, o) in self.shown.iter().enumerate() {
            let mut r = self.place(i);
            r.y += off;
            if !r.clip(&a).is_empty() && !self.pics.contains_key(&o.id) && !out.contains(&o.id) {
                out.push(o.id.clone());
            }
        }
        out
    }
    pub fn picture(&mut self, id: String, pic: Pic) {
        // One of the old size comes from before a change of scale.
        if pic.size != self.side() {
            return;
        }
        self.turn += 1;
        self.pics.insert(id, (pic, self.turn));
        if self.pics.len() > KEPT + 40 {
            let mut turns: Vec<u64> = self.pics.values().map(|p| p.1).collect();
            turns.sort_unstable();
            let from = turns[turns.len() - KEPT];
            self.pics.retain(|_, p| p.1 >= from);
        }
    }

    /// The chosen picture, when it moves and its frames are not there.
    pub fn still(&self) -> Option<String> {
        let o = self.shown.get(self.chosen).filter(|o| o.animated && self.tagging.is_none())?;
        self.film.as_ref().is_none_or(|f| f.id != o.id).then(|| o.id.clone())
    }
    pub fn film(&mut self, id: String, frames: Vec<(Pic, Duration)>) {
        if frames.first().is_none_or(|f| f.0.size == self.side()) {
            let next = Instant::now() + frames.first().map_or(Duration::ZERO, |f| f.1);
            self.film = Some(Film { id, frames, at: 0, next });
        }
    }
    fn running(&self) -> bool {
        self.film.as_ref().is_some_and(|f| f.frames.len() > 1 && self.shown.get(self.chosen).is_some_and(|o| o.id == f.id))
    }
    /// When the next frame is due.
    pub fn due(&self) -> Option<Instant> {
        self.film.as_ref().filter(|_| self.running()).map(|f| f.next)
    }
    /// Goes on to the frame for now. True when that is another one.
    pub fn run(&mut self, now: Instant) -> bool {
        if !self.running() {
            return false;
        }
        let Some(f) = self.film.as_mut().filter(|f| f.next <= now) else { return false };
        f.at = (f.at + 1) % f.frames.len();
        // What was missed is not made up for.
        f.next = now + f.frames[f.at].1;
        true
    }

    /// As when the window opens: nothing typed, the first one chosen.
    pub fn reset(&mut self) {
        self.query.clear();
        self.composed.clear();
        (self.caret, self.marked, self.scroll, self.pointer, self.note) = (0, false, 0.0, None, None);
        (self.menu, self.tagging) = (None, None);
        self.search();
    }
    pub fn tell(&mut self, note: String) {
        self.note = Some(note);
    }

    /// With what an input method has: `wy` finds before a word is chosen.
    fn sought(&self) -> String {
        let composed: String = self.composed.chars().filter(|c| !c.is_whitespace() && *c != '\'').collect();
        format!("{}{composed}{}", &self.query[..self.caret], &self.query[self.caret..])
    }
    fn search(&mut self) {
        if self.tagging.is_none() {
            (self.asked, self.chosen, self.scroll, self.menu) = (true, 0, 0.0, None);
        }
    }

    // Where things are, in pixels of the content above the scroll position

    fn place(&self, i: usize) -> Rect {
        let s = self.scale;
        let (x, y) = self.spots[i];
        let (w, h) = (self.cell(), CELL);
        let (left, top) = ((x * s).round() as i32, (y * s).round() as i32);
        Rect::new(left, top, ((x + w) * s).round() as i32 - left, ((y + h) * s).round() as i32 - top)
    }
    fn area(&self) -> Rect {
        let (w, h) = self.size();
        let (top, foot) = ((HEAD * self.scale).round() as i32, (FOOT * self.scale).round() as i32);
        Rect::new(0, top, w as i32, h as i32 - top - foot)
    }
    fn reach(&self) -> f32 {
        let end = self.shown.len().checked_sub(1).map_or(0, |i| self.place(i).bottom()) as f32 + 8.0 * self.scale;
        (end - self.area().h as f32).max(0.0)
    }
    /// Scrolls no more than needed to see the chosen one.
    fn follow(&mut self) {
        if self.shown.is_empty() {
            return;
        }
        let (r, h) = (self.place(self.chosen), self.area().h as f32);
        let label = LABEL * self.scale;
        let top = r.y as f32 - label;
        self.scroll = self.scroll.min(top).max(r.bottom() as f32 + 8.0 * self.scale - h).clamp(0.0, self.reach());
    }
    fn at(&self, p: (f32, f32)) -> Option<usize> {
        let a = self.area();
        if !a.contains(p.0, p.1) {
            return None;
        }
        (0..self.shown.len()).find(|i| self.place(*i).contains(p.0, p.1 - a.y as f32 + self.scroll))
    }
    /// The middle of an offer in the window, for tests.
    #[cfg(any(test, feature = "drive"))]
    pub fn middle(&self, i: usize) -> (f32, f32) {
        let r = self.place(i);
        (r.x as f32 + r.w as f32 / 2.0, (r.y + self.area().y) as f32 - self.scroll + r.h as f32 / 2.0)
    }

    // Input

    fn before(&self) -> usize {
        self.query[..self.caret].char_indices().next_back().map_or(0, |c| c.0)
    }
    fn after(&self) -> usize {
        self.query[self.caret..].chars().next().map_or(self.caret, |c| self.caret + c.len_utf8())
    }
    /// Takes out what is marked. True when something was.
    fn unmark(&mut self) -> bool {
        let was = self.marked && !self.query.is_empty();
        if was {
            self.query.clear();
            self.caret = 0;
        }
        self.marked = false;
        was
    }
    fn step(&mut self, by: isize) {
        let n = self.shown.len();
        if n > 0 {
            self.chosen = self.chosen.saturating_add_signed(by).min(n - 1);
            self.follow();
        }
    }
    /// Up and down in the grid, whose first part may end with a short row.
    fn row(&mut self, down: bool) {
        if self.shown.is_empty() {
            return;
        }
        let here = self.place(self.chosen);
        let far = |i: &usize| (self.place(*i).x - here.x).abs();
        let rows = (0..self.shown.len()).filter(|i| if down { self.place(*i).y > here.y } else { self.place(*i).y < here.y });
        let next = if down { rows.map(|i| (self.place(i).y, i)).min() } else { rows.map(|i| (self.place(i).y, i)).max() };
        if let Some((y, _)) = next {
            self.chosen = (0..self.shown.len()).filter(|i| self.place(*i).y == y).min_by_key(far).unwrap_or(self.chosen);
        }
        self.follow();
    }

    pub fn input(&mut self, input: Input) -> Option<Out> {
        if !matches!(input, Input::Move(..) | Input::Leave) {
            self.note = None;
        }
        if self.menu.is_some() {
            match self.steer(&input) {
                Some(out) => return out,
                // Anything else closes it and counts as always.
                None => self.menu = None,
            }
        }
        if let Some(o) = &self.tagging {
            match input {
                Input::Enter => {
                    let out = Out::Tag(o.id.clone(), std::mem::take(&mut self.query));
                    self.reset();
                    return Some(out);
                }
                Input::Escape => {
                    self.reset();
                    return None;
                }
                Input::Up | Input::Down | Input::Menu | Input::MenuKey | Input::Click | Input::Wheel(_) => return None,
                _ => {}
            }
        }
        match input {
            Input::Text(t) => {
                let t: String = t.chars().map(|c| if c == '\n' || c == '\t' { ' ' } else { c }).filter(|c| !c.is_control()).collect();
                self.composed.clear();
                // A space at the start would only hide the grid.
                let t = if self.query.is_empty() || self.marked { t.trim_start() } else { &t };
                if t.is_empty() {
                    self.search();
                    return None;
                }
                self.unmark();
                if self.query.len() + t.len() <= 300 {
                    self.query.insert_str(self.caret, t);
                    self.caret += t.len();
                }
                self.search();
            }
            Input::Compose(t) => {
                if t != self.composed {
                    if !t.is_empty() {
                        self.unmark();
                    }
                    self.composed = t;
                    self.search();
                }
            }
            Input::Backspace | Input::Delete => {
                if !self.unmark() {
                    let (a, b) = if input == Input::Backspace { (self.before(), self.caret) } else { (self.caret, self.after()) };
                    if a == b {
                        return None;
                    }
                    self.query.replace_range(a..b, "");
                    self.caret = a;
                }
                self.search();
            }
            Input::Left | Input::Right if self.query.is_empty() && self.composed.is_empty() && self.tagging.is_none() => self.step(if input == Input::Left { -1 } else { 1 }),
            Input::Left => (self.caret, self.marked) = (if self.marked { 0 } else { self.before() }, false),
            Input::Right => (self.caret, self.marked) = (if self.marked { self.query.len() } else { self.after() }, false),
            Input::Home => (self.caret, self.marked) = (0, false),
            Input::End => (self.caret, self.marked) = (self.query.len(), false),
            Input::All => (self.caret, self.marked) = (self.query.len(), !self.query.is_empty()),
            Input::Up => self.row(false),
            Input::Down => self.row(true),
            Input::Enter => return self.copy(self.chosen),
            Input::Escape => return Some(Out::Close),
            Input::Move(x, y) => {
                // The window opening under a resting pointer chooses nothing.
                let moved = self.pointer.is_some_and(|p| p != (x, y));
                self.pointer = Some((x, y));
                if let Some(i) = self.at((x, y)).filter(|_| moved) {
                    self.chosen = i;
                }
            }
            Input::Leave => self.pointer = None,
            Input::Click => return self.pointer.and_then(|p| self.at(p)).and_then(|i| self.copy(i)),
            Input::Menu => {
                let p = self.pointer?;
                if let Some(i) = self.at(p) {
                    self.chosen = i;
                    self.about(i, p);
                }
            }
            Input::MenuKey => {
                if !self.shown.is_empty() {
                    self.follow();
                    let (r, top) = (self.place(self.chosen), self.area().y as f32 - self.scroll);
                    self.about(self.chosen, (r.x as f32 + r.w as f32 * 0.6, r.y as f32 + top + r.h as f32 * 0.6));
                    if let Some(m) = &mut self.menu {
                        m.chosen = Some(0);
                    }
                }
            }
            Input::Wheel(d) => self.scroll = (self.scroll - d).clamp(0.0, self.reach()),
        }
        None
    }

    // The menu

    fn about(&mut self, i: usize, at: (f32, f32)) {
        let o = self.shown[i].clone();
        let other = if o.animated { ("复制为静态图", How::Still) } else { ("复制为文件", How::File) };
        let lines = vec![(say("复制"), Act::Copy(How::Best)), (say(other.0), Act::Copy(other.1)), (say("编辑标签…"), Act::Tag), (say("删除"), Act::Ask)];
        self.unfold(o, lines, vec![2, 3], at);
    }
    fn unfold(&mut self, about: Offer, lines: Vec<(String, Act)>, rules: Vec<usize>, at: (f32, f32)) {
        let s = self.scale;
        let (w, h) = ((210.0 * s) as i32, ((lines.len() as f32 * LINE + 10.0) * s) as i32);
        let (wide, high) = self.size();
        // Whole inside of the window.
        let edge = (6.0 * s) as i32;
        let x = (at.0 as i32).min(wide as i32 - w - edge).max(edge);
        let y = (at.1 as i32).min(high as i32 - h - edge).max(edge);
        self.menu = Some(Menu { about, lines, rules, chosen: None, at: Rect::new(x, y, w, h) });
    }
    fn line_at(&self, m: &Menu, p: (f32, f32)) -> Option<usize> {
        let i = ((p.1 - m.at.y as f32) / self.scale - 5.0) / LINE;
        (m.at.contains(p.0, p.1) && i >= 0.0 && (i as usize) < m.lines.len()).then_some(i as usize)
    }
    /// Input while the menu is open; None when it is not for the menu.
    fn steer(&mut self, input: &Input) -> Option<Option<Out>> {
        let mut m = self.menu.take()?;
        let n = m.lines.len();
        let mut act = None;
        match input {
            Input::Move(x, y) => {
                let moved = self.pointer != Some((*x, *y));
                self.pointer = Some((*x, *y));
                if moved {
                    m.chosen = self.line_at(&m, (*x, *y));
                }
            }
            Input::Leave => self.pointer = None,
            Input::Up => m.chosen = Some(m.chosen.map_or(n - 1, |c| (c + n - 1) % n)),
            Input::Down => m.chosen = Some(m.chosen.map_or(0, |c| (c + 1) % n)),
            Input::Enter => act = m.chosen,
            Input::Click => match self.pointer.filter(|p| m.at.contains(p.0, p.1)) {
                Some(p) => act = self.line_at(&m, p),
                // Beside it: closes it and opens nothing.
                None => return Some(None),
            },
            Input::Escape | Input::MenuKey => return Some(None),
            Input::Left | Input::Right | Input::Wheel(_) => {}
            _ => return None,
        }
        let Some(i) = act else {
            self.menu = Some(m);
            return Some(None);
        };
        Some(self.act(m.lines[i].1, m.about, (m.at.x as f32, m.at.y as f32)))
    }
    fn act(&mut self, act: Act, about: Offer, at: (f32, f32)) -> Option<Out> {
        match act {
            Act::Copy(how) => return Some(Out::Copy(about.id, how)),
            Act::Tag => {
                self.reset();
                self.query = about.tags.clone();
                if !self.query.is_empty() {
                    self.query.push(' ');
                }
                self.caret = self.query.len();
                self.tagging = Some(about);
            }
            Act::Ask => self.unfold(about, vec![(say("确认删除"), Act::Remove), (say("取消"), Act::Nothing)], vec![], at),
            Act::Remove => return Some(Out::Remove(about.id)),
            Act::Nothing => {}
        }
        None
    }
    fn unfolded(&self, img: &mut Img, fonts: &mut Fonts, c: &Colors) {
        let Some(m) = &self.menu else { return };
        let s = self.scale;
        // A soft shadow, then an edge.
        for i in (1..=9).rev() {
            let d = (i as f32 * 1.2 * s) as i32;
            panel(img, Rect::new(m.at.x - d, m.at.y - d + (2.0 * s) as i32, m.at.w + 2 * d, m.at.h + 2 * d), 9.0 * s + d as f32, [0, 0, 0, 5]);
        }
        let thin = s.round().max(1.0) as i32;
        let line = if self.dark { [74, 83, 93, 255] } else { [214, 219, 225, 255] };
        panel(img, Rect::new(m.at.x - thin, m.at.y - thin, m.at.w + 2 * thin, m.at.h + 2 * thin), 9.0 * s, line);
        panel(img, m.at, 8.0 * s, if self.dark { [42, 49, 58, 255] } else { [255, 255, 255, 255] });
        for (i, (text, _)) in m.lines.iter().enumerate() {
            let y = m.at.y as f32 + (5.0 + i as f32 * LINE) * s;
            if m.rules.contains(&i) {
                block(img, Rect::new(m.at.x + (10.0 * s) as i32, y as i32, m.at.w - (20.0 * s) as i32, thin), c.line);
            }
            if m.chosen == Some(i) {
                panel(img, Rect::new(m.at.x + (5.0 * s) as i32, (y + s) as i32, m.at.w - (10.0 * s) as i32, ((LINE - 2.0) * s) as i32), 6.0 * s, c.chosen);
            }
            let (text, _) = fonts.fit(text, 13.0 * s, m.at.w as f32 - 28.0 * s);
            fonts.draw(img, &text, m.at.x as f32 + 14.0 * s, y + 5.5 * s, 13.0 * s, c.text);
        }
    }

    fn copy(&self, i: usize) -> Option<Out> {
        self.shown.get(i).map(|o| Out::Copy(o.id.clone(), How::Best))
    }

    // Drawing

    const TEXT: f32 = 20.0;
    /// The text with what is being composed, how far the caret is into it,
    /// and how far it is moved to the left to keep the caret in sight.
    fn line(&self, fonts: &mut Fonts) -> (String, f32, f32) {
        let text = format!("{}{}{}", &self.query[..self.caret], self.composed, &self.query[self.caret..]);
        // A space at the end counts too.
        let to = &text[..self.caret + self.composed.len()];
        let end = fonts.width("|", Self::TEXT * self.scale);
        let x = if to.is_empty() { 0.0 } else { fonts.width(&format!("{to}|"), Self::TEXT * self.scale) - end };
        let room = (SIZE.0 as f32 - 52.0 - PAD) * self.scale;
        (text, x, (x - room).max(0.0))
    }
    /// Where an input method puts its window.
    pub fn caret(&self, fonts: &mut Fonts) -> Rect {
        let (_, x, off) = self.line(fonts);
        let s = self.scale;
        Rect::new((52.0 * s + x - off) as i32, (17.0 * s) as i32, (2.0 * s).max(1.0) as i32, (26.0 * s) as i32)
    }

    pub fn render(&mut self, fonts: &mut Fonts) -> Img {
        let (s, c) = (self.scale, colors(self.dark));
        let (w, h) = self.size();
        let mut img = Img::new(w, h, c.back);
        self.content(&mut img, fonts, &c);
        // The head and the foot cover what scrolls under them.
        let opaque = [c.back[0], c.back[1], c.back[2], 255];
        let area = self.area();
        let thin = s.round().max(1.0) as i32;
        block(&mut img, Rect::new(0, 0, w as i32, area.y), opaque);
        block(&mut img, Rect::new(0, area.bottom(), w as i32, h as i32 - area.bottom()), opaque);
        block(&mut img, Rect::new(0, area.y - thin, w as i32, thin), c.line);
        block(&mut img, Rect::new(0, area.bottom(), w as i32, thin), c.line);

        let (text, _, off) = self.line(fonts);
        let caret = self.caret(fonts);
        let (left, top, size) = (52.0 * s, 15.0 * s, Self::TEXT * s);
        if text.is_empty() {
            fonts.draw(&mut img, &say(if self.tagging.is_some() { "标签，用空格分开" } else { "搜索标签、名称或图上的文字" }), left + 3.0 * s, top, size, c.muted);
        } else {
            if self.marked {
                let wide = fonts.width(&text, size);
                block(&mut img, Rect::new(left as i32, caret.y, (wide - off) as i32, caret.h), c.select);
            }
            fonts.draw(&mut img, &text, left - off, top, size, c.text);
            if !self.composed.is_empty() {
                let start = fonts.width(&text[..self.caret], size);
                let end = fonts.width(&text[..self.caret + self.composed.len()], size);
                block(&mut img, Rect::new((left + start - off) as i32, caret.bottom(), (end - start) as i32, thin), c.accent);
            }
        }
        if off > 0.0 {
            // What was moved out must not run into the glass.
            block(&mut img, Rect::new(0, 0, left as i32 - 2, area.y - thin), opaque);
        }
        // A magnifying glass
        let glass = {
            let mut p = tiny_skia::PathBuilder::new();
            if self.tagging.is_some() {
                // A label
                for (i, (x, y)) in [(20.0, 21.0), (29.0, 21.0), (38.0, 30.0), (30.0, 38.0), (20.0, 29.0)].into_iter().enumerate() {
                    if i == 0 { p.move_to(x * s, y * s) } else { p.line_to(x * s, y * s) }
                }
                p.close();
                p.push_circle(25.0 * s, 26.0 * s, 1.2 * s);
            } else {
                p.push_circle(27.0 * s, 28.0 * s, 6.5 * s);
                p.move_to(32.0 * s, 33.0 * s);
                p.line_to(37.0 * s, 38.0 * s);
            }
            p.finish()
        };
        if let Some(p) = glass {
            stroke(&mut img, &p, 1.8 * s, [c.muted[0], c.muted[1], c.muted[2], 255]);
        }
        block(&mut img, caret, c.accent);

        let foot = match &self.note {
            Some(n) => n.clone(),
            None if self.tagging.is_some() => say("回车保存 · Esc 取消"),
            None => say(if cfg!(target_os = "macos") { "回车复制，再到聊天窗口粘贴 · ⌘V 收藏剪贴板里的图 · 右键更多" } else { "回车复制，再到聊天窗口粘贴 · Ctrl+V 收藏剪贴板里的图 · 右键更多" }),
        };
        let (foot, _) = fonts.fit(&foot, 12.0 * s, (SIZE.0 as f32 - 2.0 * PAD) * s);
        fonts.draw(&mut img, &foot, PAD * s, h as f32 - 23.0 * s, 12.0 * s, if self.note.is_some() { c.text } else { c.muted });
        self.unfolded(&mut img, fonts, &c);
        img
    }

    fn content(&mut self, img: &mut Img, fonts: &mut Fonts, c: &Colors) {
        let (s, area) = (self.scale, self.area());
        if let Some(o) = &self.tagging {
            let side = self.side() as i32;
            let r = Rect::new((area.w - side) / 2, area.y + (60.0 * s) as i32, side, side);
            self.show(img, o, r, area, c);
            return;
        }
        if self.shown.is_empty() {
            let lines: &[&str] = if self.empty { &["还没有收藏表情包", "在聊天软件或网页里复制一张图，再回到这里粘贴；", "也可以在 AnyPath 的插件页导入整个文件夹。"] } else { &["没有找到"] };
            for (i, text) in lines.iter().enumerate() {
                let (text, size) = (say(text), if i == 0 { 15.0 } else { 13.0 } * s);
                let (text, wide) = fonts.fit(&text, size, img.w as f32 - 40.0 * s);
                let y = area.y as f32 + (if self.empty { 130.0 } else { 60.0 } + i as f32 * 26.0) * s;
                fonts.draw(img, &text, (img.w as f32 - wide) / 2.0, y, size, if i == 0 && self.empty { c.text } else { c.muted });
            }
            return;
        }
        let off = area.y - self.scroll.round() as i32;
        for (title, top) in &self.parts {
            let y = top * s + off as f32;
            if y + LABEL * s > area.y as f32 && y < area.bottom() as f32 {
                fonts.draw(img, title, (PAD + 6.0) * s, y + 8.0 * s, 12.0 * s, c.muted);
            }
        }
        for i in 0..self.shown.len() {
            let mut r = self.place(i);
            r.y += off;
            if r.clip(&area).is_empty() {
                continue;
            }
            let o = self.shown[i].clone();
            if let Some(p) = self.pics.get_mut(&o.id) {
                self.turn += 1;
                p.1 = self.turn;
            }
            let m = (2.0 * s) as i32;
            if i == self.chosen {
                panel(img, Rect::new(r.x + m, r.y + m, r.w - 2 * m, r.h - 2 * m), 9.0 * s, c.chosen);
            }
            let side = self.side() as i32;
            let at = Rect::new(r.x + (r.w - side) / 2, r.y + (9.0 * s) as i32, side, side);
            self.show(img, &o, at, area, c);
            if o.animated && i != self.chosen {
                let (text, size) = ("GIF", 9.0 * s);
                let wide = fonts.width(text, size);
                let b = Rect::new(at.right() - (wide + 8.0 * s) as i32, at.bottom() - (14.0 * s) as i32, (wide + 8.0 * s) as i32, (14.0 * s) as i32);
                panel(img, b, 4.0 * s, [0, 0, 0, 150]);
                fonts.draw(img, text, b.x as f32 + 4.0 * s, b.y as f32 + 0.5 * s, size, [255, 255, 255]);
            }
            let (name, wide) = fonts.fit(&o.title, 12.0 * s, r.w as f32 - 12.0 * s);
            if !name.is_empty() {
                fonts.draw(img, &name, r.x as f32 + (r.w as f32 - wide) / 2.0, r.y as f32 + 108.0 * s, 12.0 * s, c.text);
            }
        }
        // How far down the content is.
        let reach = self.reach();
        if reach > 0.0 {
            let (h, all) = (area.h as f32, area.h as f32 + reach);
            let bar = (h * h / all).max(24.0 * s);
            let y = area.y as f32 + (h - bar) * self.scroll / reach;
            panel(img, Rect::new(area.right() - (6.0 * s) as i32, y as i32, (3.0 * s) as i32, bar as i32), 2.0 * s, c.chosen);
        }
    }

    /// A picture, its frame for now when it is the one that moves.
    fn show(&self, img: &mut Img, o: &Offer, at: Rect, area: Rect, c: &Colors) {
        let frame = self.film.as_ref().filter(|f| f.id == o.id).and_then(|f| f.frames.get(f.at)).map(|f| &f.0);
        match frame.or_else(|| self.pics.get(&o.id).map(|p| &p.0)) {
            Some(p) => {
                // Black letters without a ground would vanish in the dark.
                if p.clear && self.dark {
                    panel(img, at, 8.0 * self.scale, [236, 239, 242, 255]);
                }
                img.stamp(p, at.x, at.y, area);
            }
            None => panel(img, at, 8.0 * self.scale, c.blank),
        }
    }

    #[cfg(feature = "drive")]
    pub fn parts(&self) -> Vec<String> {
        self.parts.iter().map(|p| p.0.clone()).collect()
    }
    /// The texts of the menu and the middle of each line.
    #[cfg(any(test, feature = "drive"))]
    pub fn menu(&self) -> Vec<(String, f32, f32)> {
        let y = |i: usize, m: &Menu| m.at.y as f32 + (5.0 + (i as f32 + 0.5) * LINE) * self.scale;
        self.menu.iter().flat_map(|m| m.lines.iter().enumerate().map(move |(i, l)| (l.0.clone(), m.at.x as f32 + m.at.w as f32 / 2.0, y(i, m)))).collect()
    }
    #[cfg(feature = "drive")]
    pub fn state(&self) -> (String, usize, Vec<String>) {
        (self.sought(), self.chosen, self.shown.iter().map(|o| o.id.clone()).collect())
    }
    #[cfg(feature = "drive")]
    pub fn said(&self) -> Option<&str> {
        self.note.as_deref()
    }
    #[cfg(feature = "drive")]
    pub fn loaded(&self) -> (usize, usize) {
        (self.pics.len(), self.film.as_ref().map_or(0, |f| f.frames.len()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offers(n: usize) -> Vec<Offer> {
        (0..n).map(|i| Offer { id: format!("p{i}"), title: if i % 4 == 3 { String::new() } else { format!("无语 {i}") }, tags: "无语".into(), animated: i % 3 == 1 }).collect()
    }
    fn view(n: usize) -> View {
        let mut v = View::new(1.0, false);
        v.reset();
        assert_eq!(v.wanted().as_deref(), Some(""));
        v.offer(vec![("常用".into(), offers(2)), ("全部".into(), offers(n))]);
        v
    }
    fn point(v: &mut View, p: (f32, f32)) {
        v.input(Input::Move(p.0 - 1.0, p.1));
        v.input(Input::Move(p.0, p.1));
    }
    fn lines(v: &View) -> Vec<String> {
        v.menu().into_iter().map(|l| l.0).collect()
    }
    fn pick(v: &mut View, text: &str) -> Option<Out> {
        let (_, x, y) = v.menu().into_iter().find(|l| l.0 == text).unwrap_or_else(|| panic!("{text} not in {:?}", lines(v)));
        point(v, (x, y));
        v.input(Input::Click)
    }

    #[test]
    fn typing_asks_and_enter_copies() {
        let mut v = view(20);
        assert_eq!(v.wanted(), None);
        assert_eq!(v.input(Input::Enter), Some(Out::Copy("p0".into(), How::Best)));
        v.input(Input::Compose("w'y".into()));
        assert_eq!(v.wanted().as_deref(), Some("wy"));
        v.input(Input::Compose(String::new()));
        v.input(Input::Text("无语x".into()));
        v.input(Input::Backspace);
        assert_eq!(v.wanted().as_deref(), Some("无语"));
        v.offer(vec![("结果".into(), vec![])]);
        assert_eq!(v.input(Input::Enter), None);
        v.input(Input::All);
        v.input(Input::Delete);
        assert_eq!(v.wanted().as_deref(), Some(""));
        assert_eq!(v.input(Input::Escape), Some(Out::Close));
    }

    #[test]
    fn arrows_walk_the_grid_and_scroll() {
        let mut v = view(40);
        v.input(Input::Right);
        v.input(Input::Down);
        assert_eq!(v.chosen, 3, "below it, in the next part");
        v.input(Input::Up);
        assert_eq!(v.chosen, 1);
        for _ in 0..30 {
            v.input(Input::Down);
        }
        assert!(v.scroll > 0.0 && v.scroll <= v.reach());
        let p = v.middle(v.chosen);
        assert!(v.area().contains(p.0, p.1));
        // What is found again keeps the chosen one.
        let id = v.shown[v.chosen].id.clone();
        v.offer(vec![("全部".into(), offers(40))]);
        assert_eq!(v.shown[v.chosen].id, id);
    }

    #[test]
    fn the_pointer_and_the_menu() {
        let mut v = view(20);
        let p = v.middle(3);
        v.input(Input::Move(p.0, p.1));
        assert_eq!(v.chosen, 0, "a resting pointer chooses nothing");
        point(&mut v, p);
        assert_eq!(v.input(Input::Click), Some(Out::Copy("p1".into(), How::Best)));
        v.input(Input::Menu);
        assert_eq!(lines(&v), ["复制", "复制为静态图", "编辑标签…", "删除"]);
        assert_eq!(pick(&mut v, "复制为静态图"), Some(Out::Copy("p1".into(), How::Still)));
        // Deleting asks, and the menu closes before the window does.
        point(&mut v, p);
        v.input(Input::Menu);
        assert_eq!(pick(&mut v, "删除"), None);
        assert_eq!(lines(&v), ["确认删除", "取消"]);
        assert_eq!(v.input(Input::Escape), None);
        v.input(Input::MenuKey);
        v.input(Input::Up);
        v.input(Input::Enter);
        v.input(Input::Down);
        assert_eq!(v.input(Input::Enter), Some(Out::Remove("p1".into())));
        let p = v.middle(2);
        point(&mut v, p);
        v.input(Input::Menu);
        assert_eq!(pick(&mut v, "复制为文件"), Some(Out::Copy("p0".into(), How::File)));
    }

    #[test]
    fn tags_are_typed_in_the_box() {
        let mut v = view(5);
        v.input(Input::MenuKey);
        v.input(Input::Down);
        v.input(Input::Down);
        v.input(Input::Enter);
        v.wanted();
        v.input(Input::Text("震惊".into()));
        assert_eq!(v.wanted(), None, "tags are not searched");
        assert_eq!(v.input(Input::Enter), Some(Out::Tag("p0".into(), "无语 震惊".into())));
        assert!(v.tagging.is_none() && v.query.is_empty());
    }

    #[test]
    fn only_what_is_seen_is_loaded_and_the_chosen_one_moves() {
        let mut v = view(1000);
        let n = v.missing().len();
        assert!((10..30).contains(&n), "{n}");
        let pic = |c| Pic { size: 96, px: [c, 0, 0, 255].repeat(96 * 96), clear: false };
        for i in 0..1000 {
            v.picture(format!("p{i}"), pic(1));
        }
        assert!(v.pics.len() <= KEPT + 40);
        v.picture("other".into(), Pic { size: 50, px: vec![], clear: false });
        assert!(!v.pics.contains_key("other"));
        assert_eq!(v.still(), None);
        v.input(Input::Right);
        assert_eq!(v.still().as_deref(), Some("p1"));
        v.film("p1".into(), vec![(pic(2), Duration::from_millis(50)), (pic(3), Duration::from_millis(70))]);
        let due = v.due().unwrap();
        assert!(v.still().is_none() && !v.run(due - Duration::from_millis(1)) && v.run(due));
        assert_eq!(v.due(), Some(due + Duration::from_millis(70)));
        v.input(Input::Left);
        assert_eq!(v.due(), None);
    }

    /// PICTURES=<directory> keeps them to look at.
    #[test]
    fn draws_at_every_scale() {
        let mut fonts = Fonts::new();
        for (scale, dark) in [(1.0, false), (1.5, true), (2.0, false)] {
            let mut v = view(30);
            v.rescale(scale);
            v.dark = dark;
            let size = v.side();
            for i in 0..28 {
                v.picture(format!("p{i}"), Pic { size, px: [(i * 8) as u8, 90, 160, 255].repeat(size * size), clear: i % 5 == 0 });
            }
            for name in ["grid", "menu", "ask", "tags", "none", "empty"] {
                v.reset();
                v.wanted();
                if name == "none" || name == "empty" {
                    v.offer(vec![]);
                    v.empty = name == "empty";
                } else {
                    let p = v.middle(3);
                    point(&mut v, p);
                }
                if ["menu", "ask", "tags"].contains(&name) {
                    v.input(Input::Menu);
                    match name {
                        "ask" => drop(pick(&mut v, "删除")),
                        "tags" => drop(pick(&mut v, "编辑标签…")),
                        _ => drop(v.input(Input::Down)),
                    }
                }
                let img = v.render(&mut fonts);
                assert_eq!((img.w, img.h), v.size());
                assert!(v.caret(&mut fonts).right() < img.w as i32, "{name}");
                if let Ok(dir) = std::env::var("PICTURES") {
                    let mut map = tiny_skia::Pixmap::new(img.w as u32, img.h as u32).unwrap();
                    map.data_mut().copy_from_slice(&img.px);
                    map.save_png(format!("{dir}/{name}-{scale}.png")).unwrap();
                }
            }
        }
    }
}
