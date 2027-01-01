//! What the window shows and how it answers to keys and the pointer: a
//! search box over a grid of apps, or over the list of what was found.
use crate::apps::{How, Removal};
use crate::calc::calc;
use crate::config::{GROUPS, Usage};
use crate::img::{Img, Pic, Rect};
use crate::language::say;
use crate::paint::{block, panel, stroke};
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
/// So many of the most used stand before all of them; fewer when there are
/// favourites.
const OFTEN: (usize, usize) = (12, 6);
const LINE: f32 = 28.0;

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

#[derive(Clone, Debug, PartialEq)]
pub enum Out {
    Close,
    /// The number of the entry and where it leads.
    Open(String, String),
    Copy(String),
    /// The favourites have changed.
    Kept,
    Remove(Removal),
}

/// What a line of the menu does.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Act {
    Open,
    /// A favourite, in this group or in none.
    Put(Option<usize>),
    Remove,
    New,
    Rename(usize),
    /// Changes places with the one before or after.
    Swap(usize, usize),
    Dissolve(usize),
    /// Asks whether to uninstall it.
    Doubt,
    Uninstall,
    Nothing,
}
struct Menu {
    /// What it is about; empty for a group.
    entry: Option<Entry>,
    lines: Vec<(String, Act)>,
    /// Lines with a rule above.
    rules: Vec<usize>,
    chosen: Option<usize>,
    at: Rect,
}
/// The name of a group is being typed, in place of what is searched.
enum Naming {
    New(String),
    Rename(usize),
}
/// A part of the grid with a title.
struct Part {
    title: String,
    group: Option<usize>,
    top: f32,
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
    /// What is offered, in order.
    shown: Vec<Entry>,
    /// The parts of the grid, and where each offer is in it.
    parts: Vec<Part>,
    spots: Vec<(f32, f32)>,
    menu: Option<Menu>,
    naming: Option<Naming>,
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
            parts: Vec::new(),
            spots: Vec::new(),
            menu: None,
            naming: None,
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
        // Reading the apps again must not close the menu.
        let menu = self.menu.take();
        self.refresh();
        self.menu = menu;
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
        (self.menu, self.naming) = (None, None);
        self.search();
    }
    pub fn tell(&mut self, note: String) {
        self.note = Some(note);
    }

    fn grid(&self) -> bool {
        self.naming.is_some() || (self.query.is_empty() && self.composed.is_empty())
    }
    /// With what an input method has: `wx` finds before a word is chosen.
    fn wanted(&self) -> String {
        let composed: String = self.composed.chars().filter(|c| !c.is_whitespace() && *c != '\'').collect();
        format!("{}{composed}{}", &self.query[..self.caret], &self.query[self.caret..])
    }
    fn search(&mut self) {
        if self.naming.is_some() {
            return;
        }
        self.refresh();
        self.chosen = 0;
        self.scroll = 0.0;
    }
    fn refresh(&mut self) {
        // What it was about may have moved.
        self.menu = None;
        if self.grid() {
            let of = |ids: &[String]| -> Vec<Entry> { ids.iter().filter_map(|id| self.all.iter().find(|e| e.id == *id)).cloned().collect() };
            let mut parts = vec![(say("收藏"), None, of(&self.usage.pinned))];
            parts.extend(self.usage.groups.iter().enumerate().map(|(i, g)| (g.name.clone(), Some(i), of(&g.apps))));
            let kept = parts.iter().any(|p| !p.2.is_empty());
            let mut used: Vec<(f32, &Entry)> = self.all.iter().filter(|e| !self.usage.favourite(&e.id)).map(|e| (self.usage.weight(&e.id), e)).filter(|u| u.0 > 0.0).collect();
            used.sort_by(|a, b| b.0.total_cmp(&a.0));
            let room = if kept { OFTEN.1 } else { OFTEN.0 };
            parts.push((say("常用"), None, used.into_iter().take(room).map(|u| u.1.clone()).collect()));
            parts.push((say("全部"), None, self.all.clone()));
            (self.shown, self.parts, self.spots) = Default::default();
            let (cell, mut y) = ((SIZE.0 as f32 - 2.0 * PAD) / COLUMNS as f32, 0.0);
            for (title, group, list) in parts.into_iter().filter(|p| !p.2.is_empty()) {
                self.parts.push(Part { title, group, top: y });
                y += LABEL;
                self.spots.extend((0..list.len()).map(|n| (PAD + (n % COLUMNS) as f32 * cell, y + (n / COLUMNS) as f32 * CELL)));
                y += list.len().div_ceil(COLUMNS) as f32 * CELL;
                self.shown.extend(list);
            }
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
            let (x, y) = self.spots[i];
            (x, y, (SIZE.0 as f32 - 2.0 * PAD) / COLUMNS as f32, CELL)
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
        if self.menu.is_some() {
            match self.steer(&input) {
                Some(out) => return out,
                // Anything else closes it and counts as always.
                None => self.menu = None,
            }
        }
        if self.naming.is_some() {
            match input {
                Input::Enter => return self.name(),
                Input::Escape => {
                    self.reset();
                    return None;
                }
                Input::Up | Input::Down | Input::Menu | Input::MenuKey | Input::Click => return None,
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
                    if self.naming.is_none() {
                        self.refresh();
                    }
                    return None;
                }
                self.unmark();
                if self.query.len() + t.len() <= if self.naming.is_some() { 60 } else { 300 } {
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
            Input::Left | Input::Right if self.grid() && self.naming.is_none() => self.step(if input == Input::Left { -1 } else { 1 }),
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
            Input::Menu => {
                let p = self.pointer?;
                match self.at(p) {
                    Some(i) => {
                        self.chosen = i;
                        self.about(i, p);
                    }
                    None => self.about_group(p),
                }
            }
            Input::MenuKey => {
                if !self.shown.is_empty() {
                    self.follow();
                    let (r, top) = (self.place(self.chosen), self.area().y as f32 - self.scroll);
                    let x = if self.grid() { r.x as f32 + r.w as f32 * 0.6 } else { r.x as f32 + 52.0 * self.scale };
                    self.about(self.chosen, (x, r.y as f32 + top + r.h as f32 * 0.6));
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
        let e = self.shown[i].clone();
        if e.kind == Kind::Sum {
            return;
        }
        let home = self.usage.home(&e.id);
        let mut lines = vec![(say("打开"), Act::Open)];
        let mut rules = vec![1];
        if home != Some(None) {
            lines.push((say(if home.is_none() { "收藏" } else { "移出分组" }), Act::Put(None)));
        }
        for (n, g) in self.usage.groups.iter().enumerate().filter(|(n, _)| home != Some(Some(*n))) {
            lines.push((say(&if home.is_none() { format!("收藏到「{}」", g.name) } else { format!("移到「{}」", g.name) }), Act::Put(Some(n))));
        }
        if self.usage.groups.len() < GROUPS {
            lines.push((say("新建分组…"), Act::New));
        }
        if home.is_some() {
            rules.push(lines.len());
            lines.push((say("取消收藏"), Act::Remove));
        }
        if e.removal.is_some() {
            rules.push(lines.len());
            lines.push((say("卸载…"), Act::Doubt));
        }
        self.unfold(Some(e), lines, rules, at);
    }
    /// The title of a group has a menu too.
    fn about_group(&mut self, at: (f32, f32)) {
        let a = self.area();
        if !self.grid() || !a.contains(at.0, at.1) {
            return;
        }
        let y = (at.1 - a.y as f32 + self.scroll) / self.scale;
        let groups: Vec<usize> = self.parts.iter().filter_map(|p| p.group).collect();
        let Some(g) = self.parts.iter().find(|p| y >= p.top && y < p.top + LABEL).and_then(|p| p.group) else { return };
        let here = groups.iter().position(|n| *n == g).unwrap_or(0);
        let mut lines = vec![(say("改名…"), Act::Rename(g))];
        if here > 0 {
            lines.push((say("上移"), Act::Swap(g, groups[here - 1])));
        }
        if let Some(next) = groups.get(here + 1) {
            lines.push((say("下移"), Act::Swap(g, *next)));
        }
        let rules = vec![lines.len()];
        lines.push((say("解散分组"), Act::Dissolve(g)));
        self.unfold(None, lines, rules, at);
    }
    fn unfold(&mut self, entry: Option<Entry>, lines: Vec<(String, Act)>, rules: Vec<usize>, at: (f32, f32)) {
        let s = self.scale;
        let (w, h) = ((210.0 * s) as i32, ((lines.len() as f32 * LINE + 10.0) * s) as i32);
        let (wide, high) = self.size();
        // Whole inside of the window.
        let edge = (6.0 * s) as i32;
        let x = (at.0 as i32).min(wide as i32 - w - edge).max(edge);
        let y = (at.1 as i32).min(high as i32 - h - edge).max(edge);
        self.menu = Some(Menu { entry, lines, rules, chosen: None, at: Rect::new(x, y, w, h) });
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
        if m.lines[i].1 == Act::Doubt {
            // In the same place, with the one that does no harm first.
            if let Some(r) = m.entry.as_ref().and_then(|e| e.removal.clone()) {
                let at = (m.at.x as f32, m.at.y as f32);
                let lines = vec![(say("取消"), Act::Nothing), (say(&format!("确认卸载「{}」", r.name)), Act::Uninstall)];
                self.unfold(m.entry, lines, vec![1], at);
                self.note = Some(say(match r.how {
                    How::Program => "会打开它自己的卸载程序，按提示完成",
                    How::Store => "它的数据也会一起删除",
                    How::Trash => "会移到废纸篓，可以放回",
                    How::Finder => "需要管理员密码，会在访达里选中它",
                }));
            }
            return Some(None);
        }
        Some(self.act(m.lines[i].1, m.entry))
    }
    fn act(&mut self, act: Act, entry: Option<Entry>) -> Option<Out> {
        let id = entry.as_ref().map(|e| e.id.clone()).unwrap_or_default();
        match act {
            Act::Open => return entry.map(|e| Out::Open(e.id, e.target)),
            Act::New | Act::Rename(_) => {
                self.reset();
                if let Act::Rename(g) = act {
                    self.query = self.usage.groups.get(g)?.name.clone();
                    (self.caret, self.marked) = (self.query.len(), true);
                    self.naming = Some(Naming::Rename(g));
                } else {
                    self.naming = Some(Naming::New(id));
                }
                return None;
            }
            Act::Put(g) => {
                let name = entry.map(|e| e.name).unwrap_or_default();
                let to = g.and_then(|g| self.usage.groups.get(g)).map(|g| g.name.clone());
                self.usage.put(&id, g);
                self.note = Some(say(&to.map_or_else(|| format!("已收藏：{name}"), |to| format!("{name} 已放进「{to}」"))));
            }
            Act::Remove => {
                self.usage.remove(&id);
                self.note = Some(say(&format!("已取消收藏：{}", entry.map(|e| e.name).unwrap_or_default())));
            }
            Act::Swap(a, b) => self.usage.groups.swap(a, b),
            Act::Dissolve(g) => self.usage.dissolve(g),
            Act::Uninstall => return entry.and_then(|e| e.removal).map(Out::Remove),
            Act::Doubt | Act::Nothing => return None,
        }
        self.settle(&id);
        Some(Out::Kept)
    }
    /// After a change to the favourites: keeps in sight what was there, for
    /// everything below moves with them.
    fn settle(&mut self, id: &str) {
        let old = self.shown.iter().position(|e| e.id == id).filter(|_| self.grid()).map(|_| self.place(self.chosen).y);
        let last = self.shown.len().saturating_sub(self.chosen);
        self.refresh();
        // The same place in the list of all, counted from its end.
        let all = self.shown.len().saturating_sub(last);
        if self.shown.get(all).is_some_and(|e| e.id == id) {
            self.chosen = all;
        } else if let Some(i) = self.shown.iter().position(|e| e.id == id) {
            self.chosen = i;
        }
        if let (Some(old), false) = (old, self.shown.is_empty()) {
            self.scroll += (self.place(self.chosen).y - old) as f32;
        }
        self.scroll = self.scroll.clamp(0.0, self.reach());
    }
    /// The name of a group was entered.
    fn name(&mut self) -> Option<Out> {
        let name: String = self.query.trim().chars().take(20).collect();
        if name.is_empty() {
            self.note = Some(say("请填写名称"));
            return None;
        }
        let note = match self.naming.take()? {
            Naming::New(id) => {
                self.usage.gather(&id, &name);
                None
            }
            Naming::Rename(g) => {
                if self.usage.groups.iter().enumerate().any(|(i, o)| i != g && o.name == name) {
                    self.naming = Some(Naming::Rename(g));
                    self.note = Some(say("已有同名的分组"));
                    return None;
                }
                self.usage.groups.get_mut(g)?.name = name.clone();
                None
            }
        };
        self.reset();
        self.note = note;
        // Shows the group.
        if let Some(y) = self.parts.iter().find(|p| p.group.is_some() && p.title == name).map(|p| p.top * self.scale) {
            self.scroll = y.min(self.reach());
            self.chosen = (0..self.shown.len()).find(|i| self.place(*i).y as f32 >= y).unwrap_or(0);
        }
        Some(Out::Kept)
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
        if self.naming.is_some() {
            let r = img.rect();
            block(&mut img, r, [c.back[0], c.back[1], c.back[2], 170]);
        }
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
            fonts.draw(&mut img, &say(if self.naming.is_some() { "分组名称" } else { "搜索应用，或输入算式" }), left + 3.0 * s, top, size, c.muted);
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
            if self.naming.is_some() {
                // A folder
                for (i, (x, y)) in [(19.5, 37.0), (19.5, 21.5), (26.0, 21.5), (28.5, 24.5), (37.5, 24.5), (37.5, 37.0)].into_iter().enumerate() {
                    if i == 0 { p.move_to(x * s, y * s) } else { p.line_to(x * s, y * s) }
                }
                p.close();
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
            None if self.naming.is_some() => say("回车保存 · Esc 取消"),
            None if self.shown.first().is_some_and(|e| e.kind == Kind::Sum) && self.chosen == 0 => say("回车复制结果"),
            None => say("方向键选择 · 回车打开 · 右键更多 · Esc 关闭"),
        };
        let (foot, _) = fonts.fit(&foot, 12.0 * s, (SIZE.0 as f32 - 2.0 * PAD) * s);
        fonts.draw(&mut img, &foot, PAD * s, h as f32 - 23.0 * s, 12.0 * s, if self.note.is_some() { c.text } else { c.muted });
        self.unfolded(&mut img, fonts, &c);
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
            for p in &self.parts {
                let y = p.top * s + off as f32;
                if y + LABEL * s > area.y as f32 && y < area.bottom() as f32 {
                    let (title, _) = fonts.fit(&p.title, 12.0 * s, (SIZE.0 as f32 - 4.0 * PAD) * s);
                    fonts.draw(img, &title, (PAD + 6.0) * s, y + 8.0 * s, 12.0 * s, c.muted);
                }
            }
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
    pub fn parts(&self) -> Vec<String> {
        self.parts.iter().map(|p| p.title.clone()).collect()
    }
    /// The texts of the menu and the middle of each line.
    #[cfg(any(test, feature = "drive"))]
    pub fn menu(&self) -> Vec<(String, f32, f32)> {
        let y = |i: usize, m: &Menu| m.at.y as f32 + (5.0 + (i as f32 + 0.5) * LINE) * self.scale;
        self.menu.iter().flat_map(|m| m.lines.iter().enumerate().map(move |(i, l)| (l.0.clone(), m.at.x as f32 + m.at.w as f32 / 2.0, y(i, m)))).collect()
    }
    /// On the title of a part of the grid.
    #[cfg(any(test, feature = "drive"))]
    pub fn heading(&self, i: usize) -> (f32, f32) {
        (60.0 * self.scale, self.area().y as f32 - self.scroll + (self.parts[i].top + LABEL / 2.0) * self.scale)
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
            v.usage.put(id, None);
        }
        v.usage.opened("app9");
        v.reset();
        assert_eq!(v.state().2[..4], ["App 03", "App 05", "App 09", "App 00"]);
        v.input(Input::Right);
        v.input(Input::Down);
        assert_eq!((chosen(&v).as_str(), v.state().1), ("App 09", 2), "the next part has a shorter row");
        v.input(Input::Up);
        v.input(Input::Up);
        assert_eq!(chosen(&v), "App 03");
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
    fn the_pointer_opens() {
        let mut v = view(8);
        let p = v.middle(2);
        v.input(Input::Move(p.0, p.1));
        assert_eq!(v.chosen, 0, "a resting pointer chooses nothing");
        v.input(Input::Move(p.0 + 1.0, p.1));
        assert_eq!(v.input(Input::Click), Some(Out::Open("app2".into(), "/app2".into())));
        v.input(Input::Move(p.0, 5.0));
        assert_eq!(v.input(Input::Click), None);
    }

    fn point(v: &mut View, p: (f32, f32)) {
        v.input(Input::Move(p.0 - 1.0, p.1));
        v.input(Input::Move(p.0, p.1));
    }
    fn pick(v: &mut View, text: &str) -> Option<Out> {
        let (_, x, y) = v.menu().into_iter().find(|l| l.0 == text).unwrap_or_else(|| panic!("{text} not in {:?}", v.menu()));
        point(v, (x, y));
        v.input(Input::Click)
    }
    fn lines(v: &View) -> Vec<String> {
        v.menu().into_iter().map(|l| l.0).collect()
    }

    #[test]
    fn the_right_button_only_opens_a_menu() {
        let mut v = view(20);
        let before = v.state().2;
        let p = v.middle(2);
        point(&mut v, p);
        assert_eq!(v.input(Input::Menu), None);
        v.entries(v.all.clone());
        assert_eq!(lines(&v), ["打开", "收藏", "新建分组…"]);
        assert_eq!((v.state().2, chosen(&v)), (before.clone(), "App 02".into()));
        // Beside it: only closes.
        point(&mut v, (5.0, 440.0));
        assert_eq!((v.input(Input::Click), v.menu().len()), (None, 0));
        point(&mut v, p);
        v.input(Input::Menu);
        assert_eq!(v.input(Input::Escape), None, "closes the menu, not the window");
        assert_eq!((v.input(Input::Escape), v.state().2), (Some(Out::Close), before));
        v.input(Input::Menu);
        assert_eq!(pick(&mut v, "打开"), Some(Out::Open("app2".into(), "/app2".into())));
        v.input(Input::Menu);
        v.input(Input::Text("wx".into()));
        assert_eq!((v.menu().len(), v.state().2), (0, vec!["微信".to_string()]));
        v.input(Input::Text("1".into()));
    }

    #[test]
    fn favourites_and_groups() {
        let mut v = view(20);
        let p = v.middle(2);
        point(&mut v, p);
        v.input(Input::Menu);
        assert_eq!(pick(&mut v, "收藏"), Some(Out::Kept));
        assert_eq!((v.parts(), v.state().2[0].as_str(), chosen(&v).as_str()), (vec!["收藏".into(), "全部".into()], "App 02", "App 02"));
        // By key: from the search, into a new group.
        v.input(Input::Text("wx".into()));
        v.input(Input::MenuKey);
        v.input(Input::Up);
        assert_eq!(v.input(Input::Enter), None);
        assert_eq!(v.input(Input::Enter), None, "a name is needed");
        v.input(Input::Compose("gongzuo".into()));
        v.input(Input::Text("工作".into()));
        assert_eq!(v.state().2.len(), 22, "a name is not searched");
        assert_eq!(v.input(Input::Enter), Some(Out::Kept));
        assert_eq!((v.parts(), chosen(&v).as_str()), (vec!["收藏".into(), "工作".into(), "全部".into()], "微信"));
        // Into it, and out again.
        v.reset();
        let p = v.middle(0);
        point(&mut v, p);
        v.input(Input::Menu);
        assert_eq!(lines(&v), ["打开", "移到「工作」", "新建分组…", "取消收藏"]);
        pick(&mut v, "移到「工作」");
        assert_eq!((v.parts(), &v.state().2[..2]), (vec!["工作".into(), "全部".into()], &["微信".to_string(), "App 02".into()][..]));
        v.reset();
        let p = v.middle(1);
        point(&mut v, p);
        v.input(Input::Menu);
        pick(&mut v, "移出分组");
        assert_eq!(v.usage.home("app2"), Some(None));
        // The title of a group.
        v.reset();
        let p = v.heading(1);
        point(&mut v, p);
        v.input(Input::Menu);
        assert_eq!(lines(&v), ["改名…", "解散分组"]);
        pick(&mut v, "改名…");
        v.input(Input::Text("聊天".into()));
        v.input(Input::Enter);
        assert_eq!(v.parts()[1], "聊天");
        v.reset();
        let p = v.heading(1);
        point(&mut v, p);
        v.input(Input::Menu);
        pick(&mut v, "解散分组");
        assert_eq!((v.parts(), v.usage.pinned.len()), (vec!["收藏".into(), "全部".into()], 2));
        v.reset();
        let p = v.heading(0);
        point(&mut v, p);
        v.input(Input::Menu);
        assert!(v.menu().is_empty(), "favourites are no group");
    }

    #[test]
    fn groups_change_places_and_menus_fit() {
        let mut v = view(20);
        for i in 0..GROUPS {
            v.usage.gather(&format!("app{i}"), &format!("组{i}"));
        }
        v.reset();
        let p = v.heading(1);
        point(&mut v, p);
        v.input(Input::Menu);
        pick(&mut v, "上移");
        assert_eq!(v.parts()[..2], ["组1", "组0"]);
        // The one furthest down has the longest menu.
        v.input(Input::Wheel(-1e6));
        let p = (630.0, 425.0);
        v.usage.put("wx", None);
        v.input(Input::Text("a".into()));
        point(&mut v, p);
        v.input(Input::Menu);
        let m = v.menu.as_ref().unwrap();
        assert!(!lines(&v).contains(&"新建分组…".to_string()));
        assert_eq!(m.at.clip(&Rect::new(0, 0, 640, 460)), m.at);
    }

    #[test]
    fn uninstalling_asks_first() {
        let mut v = View::new(1.0, false);
        let r = Removal { id: "u1".into(), name: "Suite".into(), how: How::Trash };
        v.entries(vec![Entry::new(Kind::App, "a".into(), "A".into(), "", "", "/a".into()).with(Some(r.clone())), Entry::new(Kind::App, "b".into(), "B".into(), "", "", "/b".into())]);
        v.reset();
        let menu = |v: &mut View, i: usize| {
            let p = v.middle(i);
            v.input(Input::Move(p.0, p.1));
            v.input(Input::Menu);
            v.menu().into_iter().map(|l| l.0).collect::<Vec<_>>()
        };
        let pick = |v: &mut View, text: &str| {
            let (_, x, y) = v.menu().into_iter().find(|l| l.0 == text).unwrap();
            v.input(Input::Move(x, y));
            v.input(Input::Click)
        };
        assert!(!menu(&mut v, 1).contains(&"卸载…".into()));
        assert_eq!(menu(&mut v, 0).last().unwrap(), "卸载…");
        assert_eq!(pick(&mut v, "卸载…"), None);
        assert_eq!(v.menu()[1].0, "确认卸载「Suite」");
        // Clicking twice at the same place must not do it, nor does Enter.
        assert_eq!(v.input(Input::Enter), None);
        assert_eq!(pick(&mut v, "取消"), None);
        assert!(v.menu().is_empty());
        menu(&mut v, 0);
        pick(&mut v, "卸载…");
        assert_eq!(pick(&mut v, "确认卸载「Suite」"), Some(Out::Remove(r)));
    }

    #[test]
    fn a_change_leaves_things_in_sight() {
        let mut v = view(60);
        v.input(Input::Wheel(-300.0));
        let at = (0..60).find(|i| v.middle(*i).1 > 200.0).unwrap();
        let p = v.middle(at);
        point(&mut v, p);
        v.input(Input::Menu);
        pick(&mut v, "收藏");
        assert_eq!(v.middle(v.chosen), p, "it stays under the pointer");
    }

    /// PICTURES=<directory> keeps them to look at.
    #[test]
    fn draws_at_every_scale() {
        let mut fonts = Fonts::new();
        for (scale, dark) in [(1.0, false), (1.5, true), (2.0, false)] {
            let mut v = view(30);
            let _ = v.rescale(scale);
            v.dark = dark;
            v.usage.put("wx", None);
            v.usage.gather("app3", "工作");
            v.usage.gather("app4", "工作");
            v.usage.gather("app5", "游戏");
            v.usage.opened("app7");
            let size = v.icon_size();
            for i in 0..30 {
                v.icon(format!("app{i}"), Pic { size, px: [(i * 8) as u8, 90, 160, 255].repeat(size * size) });
            }
            for (name, text) in [("grid", ""), ("menu", ""), ("naming", ""), ("list", "a"), ("sum", "12*3.5"), ("none", "没有这个"), ("long", &"很长的输入 long text ".repeat(6))] {
                v.reset();
                if !text.is_empty() {
                    v.input(Input::Text(text.into()));
                }
                if name == "menu" || name == "naming" {
                    let p = v.middle(1);
                    point(&mut v, p);
                    v.input(Input::Menu);
                    if name == "naming" {
                        pick(&mut v, "新建分组…");
                    } else {
                        v.input(Input::Down);
                        v.input(Input::Down);
                    }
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
