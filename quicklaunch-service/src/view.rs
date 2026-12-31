//! What the window shows and how it answers to keys and the pointer: a
//! search box over a grid of apps, or over the list of what was found.
use crate::calc::calc;
use crate::config::Usage;
use crate::img::{Img, Pic, Rect};
use crate::language::say;
use crate::paint::{block, circle, panel, stroke};
use crate::search::{Entry, Kind, find};
use crate::text::Fonts;
use std::collections::HashMap;

/// The size of the window, before scaling.
pub const SIZE: (f64, f64) = (640.0, 460.0);
/// Icons are kept this large.
pub const ICON: f32 = 48.0;
const HEAD: f32 = 58.0;
const FOOT: f32 = 30.0;
const PAD: f32 = 16.0;
const COLUMNS: usize = 6;
const CELL: f32 = 94.0;
const LABEL: f32 = 28.0;
const ROW: f32 = 46.0;
/// So many of the most used come first.
const OFTEN: usize = 12;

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
    /// The right button.
    Pin,
    /// In pixels, positive towards the top.
    Wheel(f32),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Out {
    Close,
    /// The number of the entry and where it leads.
    Open(String, String),
    Copy(String),
    /// What is pinned has changed.
    Pinned,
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
    all: Vec<Entry>,
    icons: HashMap<String, Pic>,
    small: HashMap<String, Pic>,
    pub usage: Usage,
    query: String,
    /// In bytes.
    caret: usize,
    marked: bool,
    composed: String,
    /// What is offered, in order; the first `often` of a grid stand apart.
    shown: Vec<Entry>,
    often: usize,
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
            all: Vec::new(),
            icons: HashMap::new(),
            small: HashMap::new(),
            usage: Usage::default(),
            query: String::new(),
            caret: 0,
            marked: false,
            composed: String::new(),
            shown: Vec::new(),
            often: 0,
            chosen: 0,
            scroll: 0.0,
            pointer: None,
            note: None,
        }
    }

    /// Icons have to be loaded anew when the scale changes.
    pub fn rescale(&mut self, scale: f32) -> bool {
        let changed = scale != self.scale;
        if changed {
            self.scale = scale;
            self.icons.clear();
            self.small.clear();
        }
        changed
    }
    pub fn icon_size(&self) -> usize {
        (ICON * self.scale).round() as usize
    }
    pub fn size(&self) -> (usize, usize) {
        ((SIZE.0 as f32 * self.scale).round() as usize, (SIZE.1 as f32 * self.scale).round() as usize)
    }

    pub fn entries(&mut self, all: Vec<Entry>) {
        self.all = all;
        let kept = self.shown.get(self.chosen).map(|e| e.id.clone());
        self.refresh();
        if let Some(i) = kept.and_then(|id| self.shown.iter().position(|e| e.id == id)) {
            self.chosen = i;
        }
    }
    pub fn icon(&mut self, id: String, pic: Pic) {
        self.small.remove(&id);
        self.icons.insert(id, pic);
    }

    /// As when the window opens: nothing typed, the first one chosen.
    pub fn reset(&mut self) {
        self.query.clear();
        self.composed.clear();
        (self.caret, self.marked, self.scroll, self.pointer, self.note) = (0, false, 0.0, None, None);
        self.search();
    }
    pub fn tell(&mut self, note: String) {
        self.note = Some(note);
    }

    fn grid(&self) -> bool {
        self.query.is_empty() && self.composed.is_empty()
    }
    /// With what an input method has: `wx` finds before a word is chosen.
    fn wanted(&self) -> String {
        let composed: String = self.composed.chars().filter(|c| !c.is_whitespace() && *c != '\'').collect();
        format!("{}{composed}{}", &self.query[..self.caret], &self.query[self.caret..])
    }
    fn search(&mut self) {
        self.refresh();
        self.chosen = 0;
        self.scroll = 0.0;
    }
    fn refresh(&mut self) {
        self.often = 0;
        if self.grid() {
            let place = |e: &Entry| self.usage.pinned.iter().position(|p| *p == e.id);
            let mut first: Vec<&Entry> = self.all.iter().filter(|e| place(e).is_some()).collect();
            first.sort_by_key(|e| place(e));
            let mut used: Vec<(f32, &Entry)> = self.all.iter().filter(|e| place(e).is_none()).map(|e| (self.usage.weight(&e.id), e)).filter(|u| u.0 > 0.0).collect();
            used.sort_by(|a, b| b.0.total_cmp(&a.0));
            let room = OFTEN.saturating_sub(first.len());
            first.extend(used.into_iter().take(room).map(|u| u.1));
            self.often = first.len();
            self.shown = first.into_iter().chain(&self.all).cloned().collect();
        } else {
            let text = self.wanted();
            self.shown = find(&self.all, &text, |id| self.usage.weight(id)).into_iter().take(50).cloned().collect();
            if let Some(v) = calc(&text) {
                self.shown.insert(0, Entry::new(Kind::Sum, String::new(), v.clone(), "", "", v));
            }
        }
        self.chosen = self.chosen.min(self.shown.len().saturating_sub(1));
    }

    // Where things are, in pixels of the content above the scroll position

    fn place(&self, i: usize) -> Rect {
        let s = self.scale;
        let (x, y, w, h) = if self.grid() {
            let cell = (SIZE.0 as f32 - 2.0 * PAD) / COLUMNS as f32;
            let top = LABEL + if self.often > 0 { self.often.div_ceil(COLUMNS) as f32 * CELL + LABEL } else { 0.0 };
            let (n, top) = if i < self.often { (i, LABEL) } else { (i - self.often, top) };
            (PAD + (n % COLUMNS) as f32 * cell, top + (n / COLUMNS) as f32 * CELL, cell, CELL)
        } else {
            (PAD / 2.0, 6.0 + i as f32 * ROW, SIZE.0 as f32 - PAD, ROW)
        };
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
        let top = r.y as f32 - if self.grid() { label } else { 6.0 * self.scale };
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
        if !self.grid() {
            return self.step(if down { 1 } else { -1 });
        }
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
        match input {
            Input::Text(t) => {
                let t: String = t.chars().map(|c| if c == '\n' || c == '\t' { ' ' } else { c }).filter(|c| !c.is_control()).collect();
                self.composed.clear();
                // A space at the start would only hide the grid.
                let t = if self.query.is_empty() || self.marked { t.trim_start() } else { &t };
                if t.is_empty() {
                    self.refresh();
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
            Input::Left | Input::Right if self.grid() => self.step(if input == Input::Left { -1 } else { 1 }),
            Input::Left => (self.caret, self.marked) = (if self.marked { 0 } else { self.before() }, false),
            Input::Right => (self.caret, self.marked) = (if self.marked { self.query.len() } else { self.after() }, false),
            Input::Home => (self.caret, self.marked) = (0, false),
            Input::End => (self.caret, self.marked) = (self.query.len(), false),
            Input::All => (self.caret, self.marked) = (self.query.len(), !self.query.is_empty()),
            Input::Up => self.row(false),
            Input::Down => self.row(true),
            Input::Enter => return self.open(self.chosen),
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
            Input::Click => return self.pointer.and_then(|p| self.at(p)).and_then(|i| self.open(i)),
            Input::Pin => {
                let e = self.pointer.and_then(|p| self.at(p)).map(|i| self.shown[i].clone())?;
                if e.kind == Kind::Sum {
                    return None;
                }
                let on = self.usage.pin(&e.id);
                self.refresh();
                self.note = Some(say(&if on { format!("已置顶：{}", e.name) } else { format!("已取消置顶：{}", e.name) }));
                return Some(Out::Pinned);
            }
            Input::Wheel(d) => self.scroll = (self.scroll - d).clamp(0.0, self.reach()),
        }
        None
    }

    fn open(&self, i: usize) -> Option<Out> {
        let e = self.shown.get(i)?;
        Some(if e.kind == Kind::Sum { Out::Copy(e.target.clone()) } else { Out::Open(e.id.clone(), e.target.clone()) })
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
            fonts.draw(&mut img, &say("搜索应用，或输入算式"), left + 3.0 * s, top, size, c.muted);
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
            p.push_circle(27.0 * s, 28.0 * s, 6.5 * s);
            p.move_to(32.0 * s, 33.0 * s);
            p.line_to(37.0 * s, 38.0 * s);
            p.finish()
        };
        if let Some(p) = glass {
            stroke(&mut img, &p, 1.8 * s, [c.muted[0], c.muted[1], c.muted[2], 255]);
        }
        block(&mut img, caret, c.accent);

        let foot = match &self.note {
            Some(n) => n.clone(),
            None if self.shown.first().is_some_and(|e| e.kind == Kind::Sum) && self.chosen == 0 => say("回车复制结果"),
            None => say("方向键选择 · 回车打开 · 右键置顶 · Esc 关闭"),
        };
        let (foot, _) = fonts.fit(&foot, 12.0 * s, (SIZE.0 as f32 - 2.0 * PAD) * s);
        fonts.draw(&mut img, &foot, PAD * s, h as f32 - 23.0 * s, 12.0 * s, if self.note.is_some() { c.text } else { c.muted });
        img
    }

    fn content(&mut self, img: &mut Img, fonts: &mut Fonts, c: &Colors) {
        let (s, area, grid) = (self.scale, self.area(), self.grid());
        let off = area.y - self.scroll.round() as i32;
        if self.shown.is_empty() {
            let text = if self.all.is_empty() { say("正在读取应用…") } else { say("没有找到") };
            let wide = fonts.width(&text, 14.0 * s);
            fonts.draw(img, &text, (img.w as f32 - wide) / 2.0, area.y as f32 + 60.0 * s, 14.0 * s, c.muted);
            return;
        }
        if grid {
            let mut label = |text: &str, i: usize| {
                if i < self.shown.len() {
                    let y = (self.place(i).y + off) as f32 - LABEL * s;
                    fonts.draw(img, &say(text), (PAD + 6.0) * s, y + 8.0 * s, 12.0 * s, c.muted);
                }
            };
            if self.often > 0 {
                label("常用", 0);
            }
            label("全部", self.often);
        }
        for i in 0..self.shown.len() {
            let mut r = self.place(i);
            r.y += off;
            if r.clip(&area).is_empty() {
                continue;
            }
            let e = &self.shown[i];
            if i == self.chosen {
                let m = if grid { (2.0 * s) as i32 } else { 0 };
                panel(img, Rect::new(r.x + m, r.y + m, r.w - 2 * m, r.h - 2 * m), 9.0 * s, c.chosen);
            }
            let size = if grid { self.icon_size() } else { (28.0 * s).round() as usize };
            let (x, y) = if grid { (r.x + (r.w - size as i32) / 2, r.y + (12.0 * s) as i32) } else { (r.x + (12.0 * s) as i32, r.y + (r.h - size as i32) / 2) };
            let pic = if grid {
                self.icons.get(&e.id)
            } else {
                if let (false, Some(p)) = (self.small.contains_key(&e.id), self.icons.get(&e.id)) {
                    self.small.insert(e.id.clone(), p.scaled(size));
                }
                self.small.get(&e.id)
            };
            match pic {
                Some(p) => img.stamp(p, x, y, area),
                None => {
                    panel(img, Rect::new(x, y, size as i32, size as i32), size as f32 * 0.22, if e.kind == Kind::App { c.blank } else { c.accent });
                    if e.kind != Kind::App {
                        // The first letter stands for an entry without an icon.
                        let sign = if e.kind == Kind::Sum { "=".into() } else { e.name.chars().next().unwrap_or(' ').to_uppercase().to_string() };
                        let px = size as f32 * 0.5;
                        let wide = fonts.width(&sign, px);
                        fonts.draw(img, &sign, x as f32 + (size as f32 - wide) / 2.0, y as f32 + size as f32 / 2.0 - px * 0.68, px, if self.dark { [6, 34, 28] } else { [255, 255, 255] });
                    }
                }
            }
            if grid {
                let (name, wide) = fonts.fit(&e.name, 12.0 * s, r.w as f32 - 12.0 * s);
                fonts.draw(img, &name, r.x as f32 + (r.w as f32 - wide) / 2.0, r.y as f32 + 67.0 * s, 12.0 * s, c.text);
                if self.usage.pinned.contains(&e.id) && i < self.often {
                    circle(img, (r.right() as f32) - 14.0 * s, r.y as f32 + 14.0 * s, 3.0 * s, c.accent);
                }
            } else {
                let kind = match e.kind {
                    Kind::App => "应用",
                    Kind::Item => "自定义",
                    Kind::Sum => "计算",
                };
                let kind = say(kind);
                let wide = fonts.width(&kind, 12.0 * s);
                fonts.draw(img, &kind, r.right() as f32 - wide - 14.0 * s, r.y as f32 + 15.0 * s, 12.0 * s, c.muted);
                let (name, _) = fonts.fit(&e.name, 15.0 * s, r.w as f32 - wide - 80.0 * s);
                fonts.draw(img, &name, r.x as f32 + 52.0 * s, r.y as f32 + 13.0 * s, 15.0 * s, c.text);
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

    #[cfg(any(test, feature = "drive"))]
    pub fn state(&self) -> (String, usize, Vec<String>) {
        (self.wanted(), self.chosen, self.shown.iter().map(|e| e.name.clone()).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(n: usize) -> View {
        let mut v = View::new(1.0, false);
        let mut all: Vec<Entry> = (0..n).map(|i| Entry::new(Kind::App, format!("app{i}"), format!("App {i:02}"), "", "", format!("/app{i}"))).collect();
        all.push(Entry::new(Kind::App, "wx".into(), "微信".into(), "WeChat", "", "/wx".into()));
        v.entries(all);
        v.reset();
        v
    }
    fn chosen(v: &View) -> String {
        let (_, i, names) = v.state();
        names[i].clone()
    }

    #[test]
    fn typing_finds_and_opens() {
        let mut v = view(30);
        v.input(Input::Text("wx".into()));
        assert_eq!(v.input(Input::Enter), Some(Out::Open("wx".into(), "/wx".into())));
        v.input(Input::Backspace);
        v.input(Input::Backspace);
        assert_eq!(v.state().2.len(), 31);
        v.input(Input::Text("zzz".into()));
        assert_eq!(v.input(Input::Enter), None);
        v.input(Input::All);
        v.input(Input::Text("1+2".into()));
        assert_eq!(v.input(Input::Enter), Some(Out::Copy("3".into())));
        assert_eq!(v.input(Input::Escape), Some(Out::Close));
    }

    #[test]
    fn composing_finds_already() {
        let mut v = view(3);
        v.input(Input::Compose("w'x".into()));
        assert_eq!(v.state().2, ["微信"]);
        v.input(Input::Compose(String::new()));
        assert_eq!(v.state().2.len(), 4);
        v.input(Input::Text("微信".into()));
        assert_eq!((v.state().0.as_str(), chosen(&v).as_str()), ("微信", "微信"));
    }

    #[test]
    fn editing_keeps_whole_characters() {
        let mut v = view(1);
        v.input(Input::Text("a微b".into()));
        v.input(Input::Left);
        v.input(Input::Backspace);
        assert_eq!(v.state().0, "ab");
        v.input(Input::Home);
        v.input(Input::Delete);
        v.input(Input::Text("信\n".into()));
        assert_eq!(v.state().0, "信 b");
        v.input(Input::All);
        v.input(Input::Backspace);
        assert_eq!(v.state().0, "");
        v.input(Input::Text("  ".into()));
        assert_eq!(v.state().0, "");
    }

    #[test]
    fn arrows_walk_the_grid_and_scroll() {
        let mut v = view(40);
        for id in ["app3", "app5"] {
            v.usage.pin(id);
        }
        v.usage.opened("app9");
        v.reset();
        assert_eq!(v.state().2[..4], ["App 03", "App 05", "App 09", "App 00"]);
        v.input(Input::Right);
        v.input(Input::Down);
        assert_eq!((chosen(&v).as_str(), v.state().1), ("App 01", 4));
        v.input(Input::Up);
        assert_eq!(chosen(&v), "App 05");
        v.input(Input::Up);
        assert_eq!(chosen(&v), "App 05");
        for _ in 0..20 {
            v.input(Input::Down);
        }
        assert!(v.scroll > 0.0 && v.scroll <= v.reach());
        let p = v.middle(v.chosen);
        assert!(v.area().contains(p.0, p.1));
        v.input(Input::Wheel(1e6));
        assert_eq!(v.scroll, 0.0);
    }

    #[test]
    fn the_pointer_opens_and_pins() {
        let mut v = view(8);
        let p = v.middle(2);
        v.input(Input::Move(p.0, p.1));
        assert_eq!(v.chosen, 0, "a resting pointer chooses nothing");
        v.input(Input::Move(p.0 + 1.0, p.1));
        assert_eq!(v.input(Input::Click), Some(Out::Open("app2".into(), "/app2".into())));
        assert_eq!(v.input(Input::Pin), Some(Out::Pinned));
        assert_eq!(v.state().2[0], "App 02");
        v.input(Input::Move(p.0, 5.0));
        assert_eq!(v.input(Input::Click), None);
    }

    /// PICTURES=<directory> keeps them to look at.
    #[test]
    fn draws_at_every_scale() {
        let mut fonts = Fonts::new();
        for (scale, dark) in [(1.0, false), (1.5, true), (2.0, false)] {
            let mut v = view(30);
            let _ = v.rescale(scale);
            v.dark = dark;
            v.usage.pin("wx");
            v.usage.opened("app7");
            let size = v.icon_size();
            for i in 0..30 {
                v.icon(format!("app{i}"), Pic { size, px: [(i * 8) as u8, 90, 160, 255].repeat(size * size) });
            }
            for (name, text) in [("grid", ""), ("list", "a"), ("sum", "12*3.5"), ("none", "没有这个"), ("long", &"很长的输入 long text ".repeat(6))] {
                v.reset();
                if !text.is_empty() {
                    v.input(Input::Text(text.into()));
                }
                let img = v.render(&mut fonts);
                assert_eq!((img.w, img.h), v.size());
                let caret = v.caret(&mut fonts);
                assert!(caret.right() < img.w as i32, "{name}");
                if let Ok(dir) = std::env::var("PICTURES") {
                    let mut map = tiny_skia::Pixmap::new(img.w as u32, img.h as u32).unwrap();
                    map.data_mut().copy_from_slice(&img.px);
                    map.save_png(format!("{dir}/{name}-{scale}.png")).unwrap();
                }
            }
        }
    }
}
