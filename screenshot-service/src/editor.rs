//! Choosing a region on a frozen screen and drawing on it, or drawing on a
//! long screenshot in a window of its own. Takes input and paints frames in
//! physical pixels; it knows nothing of the window system, so all of it is
//! tested without one.
use crate::annotate::{Kind, Mark, Marks, Point, View};
use crate::img::{Img, Rect};
use crate::paint::{self, Icon};
use crate::text::Fonts;
use serde::{Deserialize, Serialize};
use winit::window::CursorIcon;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tool {
    Rect,
    Ellipse,
    Arrow,
    Pen,
    Text,
    Mosaic,
}
const TOOLS: [Tool; 6] = [Tool::Rect, Tool::Ellipse, Tool::Arrow, Tool::Pen, Tool::Text, Tool::Mosaic];
/// The colours to draw with, in the order of the buttons.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Color {
    #[default]
    Red,
    Yellow,
    Green,
    Blue,
    Black,
    White,
}
/// How thick lines are, and how large texts and mosaics.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Width {
    Thin,
    #[default]
    Medium,
    Thick,
}
const COLORS: [[u8; 3]; 6] = [[229, 57, 53], [251, 176, 5], [34, 168, 84], [30, 118, 230], [20, 20, 22], [255, 255, 255]];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Pointer,
    Tool(Tool),
    Undo,
    Redo,
    Long,
    Cancel,
    Save,
    Copy,
    Color(usize),
    Width(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Escape,
    Enter,
    Delete,
    Backspace,
    Left,
    Right,
    Home,
    End,
}

#[derive(Clone, Debug)]
pub enum Input {
    Move(f32, f32),
    Leave,
    Down,
    Up,
    Double,
    /// Scrolling in pixels; `true` zooms.
    Wheel(f32, f32, bool),
    Key(Key),
    /// A letter with Ctrl, or Command on macOS; `true` with Shift.
    Command(char, bool),
    Text(String),
    /// Text an input method has not finished yet.
    Compose(String),
    Resize(usize, usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Out {
    Cancel,
    Copy,
    Save,
    /// Take a long screenshot of this region.
    Long(Rect),
}

enum Drag {
    None,
    Select(Point),
    Move(Point, Rect),
    /// The edges that follow the pointer: -1, 0 or 1 across and down.
    Size(i32, i32, Rect),
    Draw(Mark),
    Shift(usize, Point, Vec<Mark>),
}

struct Edit {
    /// The object being changed; none for a new one.
    index: Option<usize>,
    mark: Mark,
    caret: usize,
    compose: String,
}
impl Edit {
    fn text(&mut self) -> &mut String {
        match &mut self.mark.kind {
            Kind::Text(t) => t,
            _ => unreachable!("only texts are edited"),
        }
    }
    /// The object as shown, with the unfinished input at the caret.
    fn shown(&self) -> Mark {
        let mut m = self.mark.clone();
        if let Kind::Text(t) = &mut m.kind {
            t.insert_str(self.caret, &self.compose);
        }
        m
    }
}

pub struct Editor {
    pub base: Img,
    /// The base darkened, around the selection.
    dim: Img,
    ui: f32,
    w: usize,
    h: usize,
    /// A long screenshot in a window, not a frozen screen.
    page: bool,
    /// The region is for a long screenshot, which starts when it is chosen.
    long: bool,
    windows: Vec<Rect>,
    pub sel: Option<Rect>,
    view: View,
    pub tool: Option<Tool>,
    /// The tool to take up when the first region is chosen.
    start: Option<Tool>,
    /// The tool was taken up that way and nothing is drawn yet: the region
    /// can still be changed at its edges, and Escape ends the screenshot.
    fresh: bool,
    color: usize,
    width: usize,
    pub marks: Marks,
    chosen: Option<usize>,
    drag: Drag,
    pointer: Option<Point>,
    edit: Option<Edit>,
    toast: Option<String>,
    pub dirty: bool,
    /// What the window shows, and what `update` needs to know of it.
    frame: Img,
    shown: Option<Rect>,
    ink: Vec<Ink>,
    /// Where something lies over the picture: lines, labels, the bar.
    over: Vec<Rect>,
    /// The visible part of a long screenshot at the size it is shown.
    seen: Option<(Rect, f32, Img)>,
}

/// An object as painted: the area it may touch, itself, and for the outline
/// around the chosen one or the caret in a text a number that tells them apart.
#[derive(Clone, PartialEq)]
struct Ink(Rect, Mark, usize);

const SCRIM: [u8; 4] = [0, 0, 0, 120];
const PANEL: [u8; 4] = [32, 34, 38, 250];
const LIGHT: [u8; 4] = [240, 242, 245, 255];
const FAINT: [u8; 4] = [240, 242, 245, 90];
const ACCENT: [u8; 4] = [0, 166, 138, 255];

impl Editor {
    /// A frozen screen. `windows` are the windows on it, frontmost first.
    pub fn screen(base: Img, ui: f32, windows: Vec<Rect>, long: bool) -> Self {
        let mut dim = base.clone();
        let all = dim.rect();
        paint::block(&mut dim, all, SCRIM);
        let (w, h) = (base.w, base.h);
        Self::make(base, dim, ui, w, h, windows, false, long)
    }
    /// A finished long screenshot in a window of `w` by `h`.
    pub fn page(base: Img, ui: f32, w: usize, h: usize) -> Self {
        let mut e = Self::make(base, Img::default(), ui, w, h, Vec::new(), true, false);
        e.fit();
        e
    }
    #[allow(clippy::too_many_arguments)]
    fn make(base: Img, dim: Img, ui: f32, w: usize, h: usize, windows: Vec<Rect>, page: bool, long: bool) -> Self {
        Self {
            base,
            dim,
            ui,
            w,
            h,
            page,
            long,
            windows,
            sel: None,
            view: View { origin: (0.0, 0.0), scale: 1.0 },
            tool: None,
            start: None,
            fresh: false,
            color: Color::default() as usize,
            width: Width::default() as usize,
            marks: Marks::default(),
            chosen: None,
            drag: Drag::None,
            pointer: None,
            edit: None,
            toast: None,
            dirty: true,
            frame: Img::default(),
            shown: None,
            ink: Vec::new(),
            over: Vec::new(),
            seen: None,
        }
    }

    fn px(&self, v: f32) -> i32 {
        (v * self.ui).round() as i32
    }
    /// Height of the bar above a long screenshot.
    fn top(&self) -> i32 {
        if self.page { self.px(92.0) } else { 0 }
    }
    fn fit(&mut self) {
        let room = (self.w as f32 - 32.0 * self.ui).max(50.0);
        self.view.scale = (room / self.base.w as f32).min(1.0);
        self.bound();
    }
    /// Keeps the long screenshot in the window: centred when it is narrower.
    fn bound(&mut self) {
        let (w, h) = (self.w as f32 / self.view.scale, (self.h as i32 - self.top()).max(1) as f32 / self.view.scale);
        let pad = 16.0 * self.ui / self.view.scale;
        let place = |at: f32, size: f32, room: f32| {
            if size + 2.0 * pad <= room { (size - room) / 2.0 } else { at.clamp(-pad, size + pad - room) }
        };
        self.view.origin.0 = place(self.view.origin.0, self.base.w as f32, w).round();
        // A short picture starts at the top.
        let y = if self.base.h as f32 + 2.0 * pad <= h { -pad } else { place(self.view.origin.1, self.base.h as f32, h) };
        self.view.origin.1 = y.round();
        self.dirty = true;
    }
    /// From the window to the picture.
    fn at(&self, p: Point) -> Point {
        self.view.from((p.0, p.1 - self.top() as f32))
    }
    /// The part of the picture that is worked on.
    pub fn area(&self) -> Rect {
        if self.page { self.base.rect() } else { self.sel.unwrap_or_default() }
    }
    fn stroke(&self) -> f32 {
        [2.0, 4.0, 8.0][self.width] * self.ui / self.fix()
    }
    /// A long screenshot is drawn on at the size it is shown.
    fn fix(&self) -> f32 {
        if self.page { self.view.scale } else { 1.0 }
    }
    fn size_for(&self, tool: Tool) -> f32 {
        match tool {
            Tool::Text => [18.0, 26.0, 40.0][self.width] * self.ui / self.fix(),
            Tool::Mosaic => ([10.0, 16.0, 28.0][self.width] * self.ui / self.fix()).max(8.0),
            _ => self.stroke(),
        }
    }

    pub fn toast(&mut self, text: impl AsRef<str>) {
        self.toast = Some(crate::language::say(text.as_ref()));
        self.dirty = true;
    }
    /// The picture with everything drawn on it.
    pub fn export(&mut self, fonts: &mut Fonts) -> Img {
        self.commit();
        self.marks.export(&self.base, self.area(), fonts)
    }
    /// Starts with `tool` instead of the pointer once a region is chosen.
    pub fn prefer(&mut self, tool: Option<Tool>) {
        self.start = tool;
    }
    /// The colour and width to draw with until others are chosen.
    pub fn style(&mut self, color: Color, width: Width) {
        self.color = color as usize;
        self.width = width as usize;
        self.dirty = true;
    }
    fn take_up(&mut self) {
        if let Some(t) = self.start.take() {
            self.tool = Some(t);
            self.fresh = true;
        }
    }
    /// Selects a region without the pointer.
    pub fn select(&mut self, r: Rect) {
        self.sel = Some(r.clip(&self.base.rect()));
        self.take_up();
        self.dirty = true;
    }
    pub fn deselect(&mut self) {
        if self.marks.list.is_empty() && matches!(self.drag, Drag::None) {
            self.sel = None;
            self.dirty = true;
        }
    }

    // Buttons

    fn rows(&self) -> [Vec<Button>; 2] {
        let mut bar = vec![Button::Pointer];
        bar.extend(TOOLS.map(Button::Tool));
        bar.extend([Button::Undo, Button::Redo]);
        if !self.page {
            bar.push(Button::Long);
        }
        bar.extend([Button::Cancel, Button::Save, Button::Copy]);
        let mut style = Vec::new();
        if self.page || self.tool.is_some() || self.chosen.is_some() {
            style.extend((0..3).map(Button::Width));
            style.extend((0..COLORS.len()).map(Button::Color));
        }
        [bar, style]
    }
    /// Panels and buttons where they are now.
    fn layout(&self) -> (Vec<Rect>, Vec<(Rect, Button)>) {
        if !self.page && (self.sel.is_none() || matches!(self.drag, Drag::Select(_) | Drag::Move(..) | Drag::Size(..))) {
            return (Vec::new(), Vec::new());
        }
        let (b, small, pad, gap) = (self.px(34.0), self.px(28.0), self.px(5.0), self.px(8.0));
        let rows = self.rows();
        // A little air before undo and before the actions.
        let extra = |k: Button| if matches!(k, Button::Undo | Button::Long) || (self.page && k == Button::Cancel) || k == Button::Color(0) { gap } else { 0 };
        let sizes: Vec<(i32, i32)> = rows
            .iter()
            .enumerate()
            .map(|(i, row)| {
                let s = if i == 0 { b } else { small };
                (row.iter().map(|k| s + extra(*k)).sum::<i32>() + 2 * pad, s + 2 * pad)
            })
            .collect();
        let tall = sizes[0].1 + if rows[1].is_empty() { 0 } else { gap / 2 + sizes[1].1 };
        let (w, h) = (self.w as i32, self.h as i32);
        let (right, y, up) = if self.page {
            ((w + sizes[0].0) / 2, pad, false)
        } else {
            let s = self.area();
            // Room for the second row, so that the bar does not jump.
            let need = b + small + 4 * pad + 2 * gap;
            if s.bottom() + need <= h {
                (s.right(), s.bottom() + gap, false)
            } else if s.y >= need {
                (s.right(), s.y - gap - tall, true)
            } else {
                (s.right() - gap, s.bottom().min(h) - gap - tall, true)
            }
        };
        let left = (right - sizes[0].0).clamp(0, (w - sizes[0].0).max(0));
        let mut panels = Vec::new();
        let mut out = Vec::new();
        // The styles are on the far side of the picture's edge.
        let order: [usize; 2] = if up { [1, 0] } else { [0, 1] };
        let mut top = y;
        for i in order {
            if rows[i].is_empty() {
                continue;
            }
            let s = if i == 0 { b } else { small };
            let mut x = left + pad;
            if self.page && i == 1 {
                x += (sizes[0].0 - sizes[1].0) / 2;
            }
            panels.push(Rect::new(x - pad, top, sizes[i].0, sizes[i].1));
            for k in &rows[i] {
                x += extra(*k);
                out.push((Rect::new(x, top + pad, s, s), *k));
                x += s;
            }
            top += sizes[i].1 + gap / 2;
        }
        (panels, out)
    }
    fn button(&self) -> Option<Button> {
        let p = self.pointer?;
        self.layout().1.iter().find(|(r, _)| r.contains(p.0, p.1)).map(|(_, b)| *b)
    }
    fn on_panel(&self) -> bool {
        self.pointer.is_some_and(|p| self.layout().0.iter().any(|r| r.contains(p.0, p.1)))
    }
    /// The middle of a button, for tests that click like a user.
    #[cfg(any(test, feature = "drive"))]
    pub fn find(&self, b: Button) -> Option<Point> {
        self.layout().1.iter().find(|(_, k)| *k == b).map(|(r, _)| (r.x as f32 + r.w as f32 / 2.0, r.y as f32 + r.h as f32 / 2.0))
    }

    fn press(&mut self, b: Button) -> Option<Out> {
        match b {
            Button::Pointer => {
                self.commit();
                self.tool = None;
                self.fresh = false;
            }
            Button::Tool(t) => {
                self.commit();
                self.chosen = None;
                self.tool = if self.tool == Some(t) { None } else { Some(t) };
                self.fresh = false;
            }
            Button::Undo => {
                self.commit();
                self.chosen = None;
                self.marks.undo();
            }
            Button::Redo => {
                self.commit();
                self.chosen = None;
                self.marks.redo();
            }
            Button::Color(i) => {
                self.color = i;
                self.restyle();
            }
            Button::Width(i) => {
                self.width = i;
                self.restyle();
            }
            Button::Cancel => return Some(Out::Cancel),
            Button::Save => return Some(Out::Save),
            Button::Copy => return Some(Out::Copy),
            Button::Long => {
                if !self.marks.list.is_empty() {
                    self.toast("长截图会重新截取，请先撤销标注，截完后再标注");
                    return None;
                }
                return self.sel.map(Out::Long);
            }
        }
        None
    }
    /// Gives the object being worked on the colour and size just chosen.
    fn restyle(&mut self) {
        let color = COLORS[self.color];
        if self.edit.is_some() {
            let size = self.size_for(Tool::Text);
            if let Some(e) = &mut self.edit {
                e.mark.color = color;
                e.mark.size = size;
            }
        } else if let Some(i) = self.chosen {
            let tool = match self.marks.list[i].kind {
                Kind::Text(_) => Tool::Text,
                Kind::Mosaic => Tool::Mosaic,
                _ => Tool::Rect,
            };
            let size = self.size_for(tool);
            self.marks.change(|l| {
                l[i].color = color;
                l[i].size = size;
            });
        }
    }

    /// Finishes the text being written.
    pub fn commit(&mut self) {
        let Some(e) = self.edit.take() else { return };
        self.dirty = true;
        let empty = e.mark.is_empty();
        self.marks.change(|l| match (e.index, empty) {
            (Some(i), true) => {
                l.remove(i);
            }
            (Some(i), false) => l[i] = e.mark,
            (None, false) => l.push(e.mark),
            (None, true) => {}
        });
    }
    fn write(&mut self, index: Option<usize>, mark: Mark) {
        self.chosen = None;
        let caret = if let Kind::Text(t) = &mark.kind { t.len() } else { 0 };
        self.edit = Some(Edit { index, mark, caret, compose: String::new() });
        self.tool = Some(Tool::Text);
        self.fresh = false;
    }

    // Input

    pub fn input(&mut self, input: Input, fonts: &mut Fonts) -> Option<Out> {
        match input {
            Input::Resize(w, h) => {
                (self.w, self.h) = (w.max(1), h.max(1));
                if self.page {
                    self.fit();
                }
                None
            }
            Input::Move(x, y) => {
                let before = (self.button(), self.hovered());
                self.pointer = Some((x, y));
                self.moved((x, y));
                if before != (self.button(), self.hovered()) || !matches!(self.drag, Drag::None) {
                    self.dirty = true;
                }
                None
            }
            Input::Leave => {
                self.pointer = None;
                self.dirty = true;
                None
            }
            Input::Down => {
                self.dirty = true;
                self.toast = None;
                self.down(fonts)
            }
            Input::Up => {
                self.dirty = true;
                self.up()
            }
            Input::Double => {
                self.dirty = true;
                self.double(fonts)
            }
            Input::Wheel(x, y, zoom) => {
                if self.page {
                    let p = self.pointer.unwrap_or((self.w as f32 / 2.0, self.h as f32 / 2.0));
                    let at = self.at(p);
                    if zoom {
                        self.commit();
                        self.view.scale = (self.view.scale * (1.0 + (y * 0.004).clamp(-0.3, 0.3))).clamp(0.05, 4.0);
                        let now = self.at(p);
                        self.view.origin.0 += at.0 - now.0;
                        self.view.origin.1 += at.1 - now.1;
                    } else {
                        self.view.origin.0 -= x / self.view.scale;
                        self.view.origin.1 -= y / self.view.scale;
                    }
                    self.bound();
                }
                None
            }
            Input::Key(k) => {
                self.dirty = true;
                self.key(k)
            }
            Input::Command(c, shift) => {
                self.dirty = true;
                match (c.to_ascii_lowercase(), shift) {
                    ('z', false) => self.press(Button::Undo),
                    ('z', true) | ('y', _) => self.press(Button::Redo),
                    ('s', _) if self.ready() => Some(Out::Save),
                    ('c', _) if self.ready() => Some(Out::Copy),
                    ('a', _) if !self.page && self.marks.list.is_empty() => {
                        self.sel = Some(self.base.rect());
                        self.chosen_region()
                    }
                    _ => None,
                }
            }
            Input::Text(s) => {
                if let Some(e) = &mut self.edit {
                    e.compose.clear();
                    let s: String = s.chars().filter(|c| !c.is_control() || *c == '\n').collect();
                    let caret = e.caret;
                    e.text().insert_str(caret, &s);
                    e.caret += s.len();
                    self.dirty = true;
                }
                None
            }
            Input::Compose(s) => {
                if let Some(e) = &mut self.edit {
                    e.compose = s;
                    self.dirty = true;
                }
                None
            }
        }
    }
    fn ready(&self) -> bool {
        self.page || (self.sel.is_some() && matches!(self.drag, Drag::None))
    }
    /// The window that a click would choose.
    fn hovered(&self) -> Option<Rect> {
        if self.page || self.sel.is_some() || !matches!(self.drag, Drag::None) {
            return None;
        }
        let p = self.pointer?;
        let all = self.base.rect();
        Some(self.windows.iter().map(|r| r.clip(&all)).find(|r| !r.is_empty() && r.contains(p.0, p.1)).unwrap_or(all))
    }
    /// The edges of the selection near the pointer.
    fn edge(&self, p: Point) -> Option<(i32, i32)> {
        let s = self.sel?;
        let near = 7.0 * self.ui;
        let side = |v: f32, a: i32, b: i32| {
            if (v - a as f32).abs() <= near {
                -1
            } else if (v - b as f32).abs() <= near {
                1
            } else {
                0
            }
        };
        let within = p.0 >= s.x as f32 - near && p.0 <= s.right() as f32 + near && p.1 >= s.y as f32 - near && p.1 <= s.bottom() as f32 + near;
        let e = (side(p.0, s.x, s.right()), side(p.1, s.y, s.bottom()));
        (within && e != (0, 0)).then_some(e)
    }
    pub fn cursor(&self) -> CursorIcon {
        let Some(p) = self.pointer else { return CursorIcon::Default };
        if self.button().is_some() {
            return CursorIcon::Pointer;
        }
        if self.on_panel() {
            return CursorIcon::Default;
        }
        if !self.page {
            if self.sel.is_none() {
                return CursorIcon::Crosshair;
            }
            if (self.tool.is_none() || self.fresh)
                && let Some(e) = self.edge(p)
            {
                return match e {
                    (0, _) => CursorIcon::NsResize,
                    (_, 0) => CursorIcon::EwResize,
                    (a, b) if a == b => CursorIcon::NwseResize,
                    _ => CursorIcon::NeswResize,
                };
            }
        }
        let at = self.at(p);
        match self.tool {
            _ if !self.area().contains(at.0, at.1) => CursorIcon::Default,
            Some(Tool::Text) => CursorIcon::Text,
            Some(_) => CursorIcon::Crosshair,
            None if self.page => CursorIcon::Default,
            None => CursorIcon::Move,
        }
    }

    fn down(&mut self, fonts: &mut Fonts) -> Option<Out> {
        let p = self.pointer?;
        if let Some(b) = self.button() {
            return self.press(b);
        }
        if self.on_panel() || (self.page && p.1 < self.top() as f32) {
            return None;
        }
        if !self.page && self.sel.is_none() {
            self.drag = Drag::Select(p);
            return None;
        }
        let at = self.at(p);
        let writing = self.edit.is_some();
        self.commit();
        let slack = 5.0 * self.ui / self.fix();
        let inside = self.area().contains(at.0, at.1);
        // What does not draw goes to the region.
        let region = self.fresh && (!inside || self.edge(p).is_some());
        match self.tool.filter(|_| !region) {
            // A click beside a text being written only finishes it.
            Some(Tool::Text) if writing => {}
            Some(tool) if inside => {
                let mark = Mark {
                    kind: match tool {
                        Tool::Rect => Kind::Rect,
                        Tool::Ellipse => Kind::Ellipse,
                        Tool::Arrow => Kind::Arrow,
                        Tool::Pen => Kind::Pen(vec![at]),
                        Tool::Text => Kind::Text(String::new()),
                        Tool::Mosaic => Kind::Mosaic,
                    },
                    a: at,
                    b: at,
                    color: COLORS[self.color],
                    size: self.size_for(tool),
                };
                if tool == Tool::Text {
                    let old = self.marks.at(at, slack, fonts).filter(|i| matches!(self.marks.list[*i].kind, Kind::Text(_)));
                    match old {
                        Some(i) => self.write(Some(i), self.marks.list[i].clone()),
                        None => {
                            let up = mark.size * 0.7;
                            self.write(None, Mark { a: (at.0, at.1 - up), ..mark })
                        }
                    }
                } else {
                    self.drag = Drag::Draw(mark);
                }
            }
            Some(_) => {}
            None => {
                self.chosen = if inside { self.marks.at(at, slack, fonts) } else { None };
                if let Some(i) = self.chosen {
                    self.drag = Drag::Shift(i, at, self.marks.list.clone());
                } else if let Some(s) = self.sel {
                    if let Some((x, y)) = self.edge(p) {
                        self.drag = Drag::Size(x, y, s);
                    } else if inside {
                        self.drag = Drag::Move(p, s);
                    } else if self.marks.list.is_empty() {
                        // A new region.
                        self.sel = None;
                        self.drag = Drag::Select(p);
                    }
                }
            }
        }
        None
    }

    fn moved(&mut self, p: Point) {
        let at = self.at(p);
        let all = self.base.rect();
        match &mut self.drag {
            Drag::None => {}
            Drag::Select(from) => {
                let d = 4.0 * self.ui;
                if self.sel.is_some() || (p.0 - from.0).abs() > d || (p.1 - from.1).abs() > d {
                    let (x, y) = (from.0.min(p.0).round() as i32, from.1.min(p.1).round() as i32);
                    let (r, b) = (from.0.max(p.0).round() as i32, from.1.max(p.1).round() as i32);
                    self.sel = Some(Rect::new(x, y, r - x, b - y).clip(&all));
                }
            }
            Drag::Move(from, was) => {
                let x = (was.x + (p.0 - from.0).round() as i32).clamp(0, all.w - was.w);
                let y = (was.y + (p.1 - from.1).round() as i32).clamp(0, all.h - was.h);
                self.sel = Some(Rect::new(x, y, was.w, was.h));
            }
            Drag::Size(ex, ey, was) => {
                let (px, py) = (p.0.round() as i32, p.1.round() as i32);
                let (mut l, mut r, mut t, mut b) = (was.x, was.right(), was.y, was.bottom());
                match ex {
                    -1 => l = px,
                    1 => r = px,
                    _ => {}
                }
                match ey {
                    -1 => t = py,
                    1 => b = py,
                    _ => {}
                }
                let s = Rect::new(l.min(r), t.min(b), (r - l).abs(), (b - t).abs()).clip(&all);
                if s.w >= 2 && s.h >= 2 {
                    self.sel = Some(s);
                }
            }
            Drag::Draw(m) => {
                let r = if self.page { all } else { self.sel.unwrap_or(all) };
                let at = (at.0.clamp(r.x as f32, r.right() as f32), at.1.clamp(r.y as f32, r.bottom() as f32));
                m.b = at;
                if let Kind::Pen(points) = &mut m.kind
                    && points.last().is_none_or(|l| (l.0 - at.0).hypot(l.1 - at.1) >= 2.0)
                {
                    points.push(at);
                }
            }
            Drag::Shift(i, from, _) => {
                self.marks.list[*i].shift(at.0 - from.0, at.1 - from.1);
                *from = at;
            }
        }
    }

    fn up(&mut self) -> Option<Out> {
        match std::mem::replace(&mut self.drag, Drag::None) {
            Drag::None => {}
            Drag::Select(_) => {
                if self.sel.is_none_or(|s| s.w < 2 || s.h < 2) {
                    self.sel = None;
                    self.sel = self.hovered();
                }
                return self.chosen_region();
            }
            Drag::Move(..) | Drag::Size(..) => {}
            Drag::Draw(m) => {
                if !m.is_empty() {
                    self.fresh = false;
                    self.marks.change(|l| l.push(m));
                }
            }
            Drag::Shift(_, _, before) => self.marks.keep(before),
        }
        None
    }
    fn chosen_region(&mut self) -> Option<Out> {
        if self.long {
            return self.sel.map(Out::Long);
        }
        self.take_up();
        None
    }

    fn double(&mut self, fonts: &mut Fonts) -> Option<Out> {
        let p = self.pointer?;
        if let Some(b) = self.button() {
            // The second of two quick clicks counts as well, except for
            // what ends the editing.
            return if matches!(b, Button::Undo | Button::Redo) { self.press(b) } else { None };
        }
        let at = self.at(p);
        if (self.tool.is_some() && !self.fresh) || self.on_panel() || !self.area().contains(at.0, at.1) || self.sel.is_none() && !self.page {
            return self.down(fonts);
        }
        match self.marks.at(at, 5.0 * self.ui / self.fix(), fonts) {
            Some(i) => {
                if matches!(self.marks.list[i].kind, Kind::Text(_)) {
                    self.write(Some(i), self.marks.list[i].clone());
                }
                None
            }
            None if self.page => None,
            None => Some(Out::Copy),
        }
    }

    fn key(&mut self, k: Key) -> Option<Out> {
        if let Some(e) = &mut self.edit {
            // The input method has the keys while it composes.
            if !e.compose.is_empty() {
                return None;
            }
            let caret = e.caret;
            let before = e.text()[..caret].chars().next_back().map_or(0, char::len_utf8);
            let after = e.text()[caret..].chars().next().map_or(0, char::len_utf8);
            match k {
                Key::Escape => self.commit(),
                Key::Enter => {
                    e.text().insert(caret, '\n');
                    e.caret += 1;
                }
                Key::Backspace => {
                    e.text().drain(caret - before..caret);
                    e.caret -= before;
                }
                Key::Delete => {
                    e.text().drain(caret..caret + after);
                }
                Key::Left => e.caret -= before,
                Key::Right => e.caret += after,
                Key::Home => e.caret = e.text()[..caret].rfind('\n').map_or(0, |i| i + 1),
                Key::End => e.caret = e.text()[caret..].find('\n').map_or(e.text().len(), |i| caret + i),
            }
            return None;
        }
        match k {
            Key::Escape if (self.tool.is_some() && !self.fresh) || self.chosen.is_some() => {
                self.tool = None;
                self.chosen = None;
                None
            }
            // Escape does not throw a long screenshot away.
            Key::Escape if self.page => None,
            Key::Escape => Some(Out::Cancel),
            Key::Enter if self.ready() => Some(Out::Copy),
            Key::Delete | Key::Backspace => {
                if let Some(i) = self.chosen.take() {
                    self.marks.change(|l| {
                        l.remove(i);
                    });
                }
                None
            }
            _ => None,
        }
    }

    /// Where an input method should show its candidates, while writing.
    pub fn caret(&self, fonts: &mut Fonts) -> Option<Rect> {
        let e = self.edit.as_ref()?;
        let m = e.shown();
        let Kind::Text(t) = &m.kind else { return None };
        let size = m.size * self.view.scale;
        let c = fonts.caret(t, e.caret + e.compose.len(), size);
        let a = self.view.to(m.a);
        Some(Rect::new((a.0 + c.0) as i32, (a.1 + c.1) as i32 + self.top(), 1, (size * 1.35) as i32))
    }

    // Painting

    pub fn frame(&self) -> &Img {
        &self.frame
    }
    /// Brings the frame up to date and returns the parts that changed. A
    /// screen has many millions of pixels, so that while the pointer moves
    /// only those around the old and the new place are painted.
    pub fn update(&mut self, fonts: &mut Fonts) -> Vec<Rect> {
        self.dirty = false;
        let mut img = std::mem::take(&mut self.frame);
        let mut over = Vec::new();
        let mut stale;
        if self.page {
            img = Img::new(self.w, self.h, [24, 25, 28]);
            stale = vec![img.rect()];
            self.paint_page(&mut img, fonts);
        } else {
            let shown = self.sel.or_else(|| self.hovered());
            let ink = self.ink(fonts);
            stale = std::mem::take(&mut self.over);
            if img.px.is_empty() {
                img = self.dim.clone();
                stale = vec![img.rect()];
            }
            let (was, now) = (self.shown.unwrap_or_default(), shown.unwrap_or_default());
            stale.extend(was.minus(&now));
            stale.extend(now.minus(&was));
            for i in 0..ink.len().max(self.ink.len()) {
                let (a, b) = (self.ink.get(i), ink.get(i));
                if a != b {
                    stale.extend(a.map(|a| a.0));
                    stale.extend(b.map(|b| b.0));
                }
            }
            (self.shown, self.ink) = (shown, ink);
            let all = img.rect();
            stale = merge(stale.iter().map(|r| r.clip(&all)));
            for r in &stale {
                self.restore(&mut img, *r, fonts);
            }
            if let Some(s) = shown {
                self.paint_frame(&mut img, s, fonts, &mut over);
            }
            if self.sel.is_none() && matches!(self.drag, Drag::None) {
                let text = if self.long { "拖出或点选要滚动截取的区域 · Esc 取消" } else { "拖出区域，或点选窗口 · Esc 取消" };
                over.push(self.label(&mut img, &crate::language::say(text), self.w as i32 / 2, self.px(56.0), 15.0, fonts));
            }
        }
        self.paint_bar(&mut img, fonts, &mut over);
        if let Some(t) = &self.toast {
            let y = if self.page { self.h as i32 - self.px(48.0) } else { self.px(96.0) };
            over.push(self.label(&mut img, t, self.w as i32 / 2, y, 15.0, fonts));
        }
        let all = img.rect();
        stale.extend(over.iter().map(|r| r.clip(&all)));
        (self.frame, self.over) = (img, over);
        merge(stale.into_iter())
    }
    /// The objects on the picture and where they may have left a trace.
    fn ink(&self, fonts: &mut Fonts) -> Vec<Ink> {
        let mut list: Vec<(Mark, usize)> = Vec::new();
        for (i, m) in self.marks.list.iter().enumerate() {
            if self.edit.as_ref().is_none_or(|e| e.index != Some(i)) {
                list.push((m.clone(), 0));
            }
        }
        if let Drag::Draw(m) = &self.drag {
            list.push((m.clone(), 0));
        }
        if let Some(e) = &self.edit {
            list.push((e.shown(), 2 + e.caret + e.compose.len()));
        } else if let Some(m) = self.chosen.and_then(|i| self.marks.list.get(i)) {
            list.push((m.clone(), 1));
        }
        list.into_iter()
            .enumerate()
            .map(|(i, (m, k))| match self.ink.get(i) {
                Some(old) if old.1 == m && old.2 == k => old.clone(),
                _ => {
                    let (a, b) = m.bounds(fonts);
                    // Wide enough for the head of an arrow, the caret in an
                    // empty text and the outline.
                    let pad = m.size * 3.0 + 6.0 * self.ui + 8.0;
                    let r = Rect::new((a.0 - pad) as i32, (a.1 - pad) as i32, (b.0 - a.0 + 2.0 * pad) as i32 + 1, (b.1 - a.1 + 2.0 * pad) as i32 + 1);
                    Ink(r, m, k)
                }
            })
            .collect()
    }
    /// Paints the picture and the objects on it anew, without what lies over
    /// them.
    fn restore(&self, img: &mut Img, r: Rect, fonts: &mut Fonts) {
        copy(img, &self.dim, r);
        let part = r.clip(&self.shown.unwrap_or_default());
        if part.is_empty() {
            return;
        }
        if self.ink.iter().all(|i| i.0.clip(&part).is_empty()) {
            return copy(img, &self.base, part);
        }
        let mut p = self.base.crop(part);
        self.paint_marks(&mut p, View { origin: (part.x as f32, part.y as f32), scale: 1.0 }, fonts);
        blit(img, &p, part.x, part.y);
    }

    fn paint_marks(&self, img: &mut Img, view: View, fonts: &mut Fonts) {
        for (i, m) in self.marks.list.iter().enumerate() {
            if self.edit.as_ref().is_none_or(|e| e.index != Some(i)) {
                m.draw(img, &self.base, view, fonts);
            }
        }
        if let Drag::Draw(m) = &self.drag {
            m.draw(img, &self.base, view, fonts);
        }
        let t = (self.ui.round() as i32).max(1);
        let outline = |img: &mut Img, (a, b): (Point, Point), pad: f32| {
            let (a, b) = (view.to(a), view.to(b));
            let r = Rect::new((a.0 - pad) as i32, (a.1 - pad) as i32, (b.0 - a.0 + 2.0 * pad) as i32, (b.1 - a.1 + 2.0 * pad) as i32);
            paint::frame(img, r, t, ACCENT);
        };
        if let Some(e) = &self.edit {
            let m = e.shown();
            m.draw(img, &self.base, view, fonts);
            outline(img, m.bounds(fonts), 4.0 * self.ui);
            if let Kind::Text(text) = &m.kind {
                let size = m.size * view.scale;
                let c = fonts.caret(text, e.caret + e.compose.len(), size);
                let a = view.to(m.a);
                paint::block(img, Rect::new((a.0 + c.0) as i32, (a.1 + c.1) as i32, 2 * t, (size * 1.35) as i32), [m.color[0], m.color[1], m.color[2], 255]);
            }
        } else if let Some(m) = self.chosen.and_then(|i| self.marks.list.get(i)) {
            let line = if matches!(m.kind, Kind::Text(_) | Kind::Mosaic) { 0.0 } else { m.size * view.scale / 2.0 };
            outline(img, m.bounds(fonts), line + 4.0 * self.ui);
        }
    }

    fn paint_page(&mut self, img: &mut Img, fonts: &mut Fonts) {
        let top = self.top();
        let (w, h) = (self.w, (self.h as i32 - top).max(1) as usize);
        let o = self.view.origin;
        let far = self.view.from((w as f32, h as f32));
        let r = Rect::new(o.0 as i32, o.1 as i32, (far.0 - o.0).ceil() as i32 + 1, (far.1 - o.1).ceil() as i32 + 1).clip(&self.base.rect());
        if r.is_empty() {
            return;
        }
        let k = self.view.scale;
        let mut part = match self.seen.take() {
            Some((old, scale, img)) if (old, scale) == (r, k) => img,
            _ => self.base.crop(r).resize((r.w as f32 * k).round() as usize, (r.h as f32 * k).round() as usize),
        };
        self.seen = Some((r, k, part.clone()));
        self.paint_marks(&mut part, View { origin: (r.x as f32, r.y as f32), scale: k }, fonts);
        let at = self.view.to((r.x as f32, r.y as f32));
        blit(img, &part, at.0.round() as i32, at.1.round() as i32 + top);
        paint::block(img, Rect::new(0, 0, w as i32, top), [24, 25, 28, 255]);
        // Where in the long picture this is.
        let all = self.base.h as f32 * k;
        if all > h as f32 {
            let bar = ((h as f32 / all * h as f32) as i32).max(self.px(24.0));
            let y = (o.1.max(0.0) * k / (all - h as f32).max(1.0)).min(1.0) * (h as i32 - bar) as f32;
            paint::panel(img, Rect::new(w as i32 - self.px(8.0), top + y as i32, self.px(5.0), bar), 3.0 * self.ui, FAINT);
        }
    }

    fn paint_frame(&self, img: &mut Img, s: Rect, fonts: &mut Fonts, over: &mut Vec<Rect>) {
        let t = self.px(2.0).max(1);
        let around = Rect::new(s.x - t, s.y - t, s.w + 2 * t, s.h + 2 * t);
        paint::frame(img, around, t, ACCENT);
        over.extend(around.edges(2 * t));
        // A region that reaches the edge of the screen still shows one.
        if around.clip(&img.rect()) != around {
            paint::frame(img, s, t, ACCENT);
        }
        if self.sel.is_some() && (self.tool.is_none() || self.fresh) {
            for (x, y) in [(0, 0), (1, 0), (2, 0), (0, 1), (2, 1), (0, 2), (1, 2), (2, 2)] {
                let (cx, cy) = ((s.x + s.w * x / 2) as f32, (s.y + s.h * y / 2) as f32);
                paint::circle(img, cx, cy, 5.0 * self.ui, LIGHT);
                paint::circle(img, cx, cy, 3.5 * self.ui, ACCENT);
                let q = self.px(5.0) + 2;
                over.push(Rect::new(cx as i32 - q, cy as i32 - q, 2 * q + 1, 2 * q + 1));
            }
        }
        let text = format!("{} × {}", s.w, s.h);
        let (w, _) = fonts.measure(&text, 13.0 * self.ui);
        let y = if s.y >= self.px(34.0) { s.y - self.px(20.0) } else { s.y + self.px(20.0) };
        over.push(self.label(img, &text, s.x + w as i32 / 2 + self.px(10.0), y, 13.0, fonts));
    }

    /// A line of text on a dark ground, centred at `x`, `y`. Returns where.
    fn label(&self, img: &mut Img, text: &str, x: i32, y: i32, size: f32, fonts: &mut Fonts) -> Rect {
        let size = size * self.ui;
        let (w, h) = fonts.measure(text, size);
        let (px, py) = (self.px(10.0), self.px(4.0));
        let width = w as i32 + 2 * px;
        let left = (x - width / 2).clamp(0, (img.w as i32 - width).max(0));
        let r = Rect::new(left, y - h as i32 / 2 - py, width, h as i32 + 2 * py);
        paint::panel(img, r, 6.0 * self.ui, PANEL);
        fonts.draw(img, text, (r.x + px) as f32, (r.y + py) as f32, size, [240, 242, 245]);
        r
    }

    fn paint_bar(&self, img: &mut Img, fonts: &mut Fonts, over: &mut Vec<Rect>) {
        let (panels, buttons) = self.layout();
        for p in &panels {
            paint::panel(img, *p, 8.0 * self.ui, PANEL);
        }
        over.extend(&panels);
        let hover = self.button();
        for (r, b) in &buttons {
            let on = match b {
                Button::Pointer => self.tool.is_none(),
                Button::Tool(t) => self.tool == Some(*t),
                Button::Color(i) => self.color == *i,
                Button::Width(i) => self.width == *i,
                _ => false,
            };
            let usable = match b {
                Button::Undo => self.marks.can_undo(),
                Button::Redo => self.marks.can_redo(),
                _ => true,
            };
            let inner = Rect::new(r.x + 1, r.y + 1, r.w - 2, r.h - 2);
            if *b == Button::Copy {
                paint::panel(img, inner, 6.0 * self.ui, ACCENT);
            } else if on || (hover == Some(*b) && usable) {
                paint::panel(img, inner, 6.0 * self.ui, if on { [255, 255, 255, 46] } else { [255, 255, 255, 24] });
            }
            let (cx, cy) = (r.x as f32 + r.w as f32 / 2.0, r.y as f32 + r.h as f32 / 2.0);
            match b {
                Button::Color(i) => {
                    let c = COLORS[*i];
                    paint::circle(img, cx, cy, 8.5 * self.ui, if on { LIGHT } else { [150, 154, 160, 255] });
                    paint::circle(img, cx, cy, 7.0 * self.ui, [c[0], c[1], c[2], 255]);
                }
                Button::Width(i) => paint::circle(img, cx, cy, [2.5, 4.5, 7.0][*i] * self.ui, LIGHT),
                _ => {
                    let size = 21.0 * self.ui;
                    paint::icon(img, symbol(*b), cx - size / 2.0, cy - size / 2.0, size, if usable { LIGHT } else { FAINT });
                }
            }
        }
        if let Some(b) = hover
            && let Some((r, _)) = buttons.iter().find(|(_, k)| *k == b)
        {
            let low = panels.iter().map(Rect::bottom).max().unwrap_or(0) + self.px(18.0);
            let high = panels.iter().map(|p| p.y).min().unwrap_or(0) - self.px(18.0);
            let y = if low + self.px(16.0) < self.h as i32 { low } else { high };
            over.push(self.label(img, &crate::language::say(name(b)), r.x + r.w / 2, y, 13.0, fonts));
        }
    }
}

fn symbol(b: Button) -> Icon {
    match b {
        Button::Tool(Tool::Rect) => Icon::Rect,
        Button::Tool(Tool::Ellipse) => Icon::Ellipse,
        Button::Tool(Tool::Arrow) => Icon::Arrow,
        Button::Tool(Tool::Pen) => Icon::Pen,
        Button::Tool(Tool::Text) => Icon::Text,
        Button::Tool(Tool::Mosaic) => Icon::Mosaic,
        Button::Undo => Icon::Undo,
        Button::Redo => Icon::Redo,
        Button::Long => Icon::Long,
        Button::Cancel => Icon::Close,
        Button::Save => Icon::Save,
        Button::Copy => Icon::Copy,
        _ => Icon::Pointer,
    }
}
fn name(b: Button) -> &'static str {
    match b {
        Button::Pointer => "选择和移动",
        Button::Tool(Tool::Rect) => "矩形",
        Button::Tool(Tool::Ellipse) => "椭圆",
        Button::Tool(Tool::Arrow) => "箭头",
        Button::Tool(Tool::Pen) => "画笔",
        Button::Tool(Tool::Text) => "文字",
        Button::Tool(Tool::Mosaic) => "马赛克",
        Button::Undo => "撤销",
        Button::Redo => "重做",
        Button::Long => "长截图",
        Button::Cancel => "取消",
        Button::Save => "保存到文件",
        Button::Copy => "复制并完成",
        Button::Color(_) => "颜色",
        Button::Width(_) => "粗细和大小",
    }
}

/// Copies `part` onto `img` with its top left at `x`, `y`.
pub fn blit(img: &mut Img, part: &Img, x: i32, y: i32) {
    let r = Rect::new(x, y, part.w as i32, part.h as i32).clip(&img.rect());
    for yy in r.y..r.bottom() {
        let from = (r.x - x) as usize * 4;
        let row = &part.row((yy - y) as usize)[from..from + r.w as usize * 4];
        let i = (yy as usize * img.w + r.x as usize) * 4;
        img.px[i..i + row.len()].copy_from_slice(row);
    }
}

/// Copies the part `r` between images of the same size.
fn copy(to: &mut Img, from: &Img, r: Rect) {
    for y in r.y as usize..r.bottom() as usize {
        let i = (y * to.w + r.x as usize) * 4;
        let n = r.w as usize * 4;
        to.px[i..i + n].copy_from_slice(&from.px[i..i + n]);
    }
}
/// Joins rectangles where that means no more pixels to paint.
fn merge(list: impl Iterator<Item = Rect>) -> Vec<Rect> {
    let mut out: Vec<Rect> = Vec::new();
    let area = |r: &Rect| r.w as i64 * r.h as i64;
    for mut r in list.filter(|r| !r.is_empty()) {
        while let Some(i) = out.iter().position(|o| area(&o.join(&r)) <= area(o) + area(&r)) {
            r = out.swap_remove(i).join(&r);
        }
        out.push(r);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    struct User {
        e: Editor,
        fonts: Fonts,
    }
    impl User {
        fn screen(windows: Vec<Rect>, long: bool) -> Self {
            Self { e: Editor::screen(Img::new(1280, 800, [250, 250, 250]), 1.0, windows, long), fonts: Fonts::new() }
        }
        fn go(&mut self, i: Input) -> Option<Out> {
            let out = self.e.input(i, &mut self.fonts);
            self.paint();
            out
        }
        /// Every state can be painted, and painting only what changed gives
        /// the same picture as painting everything.
        fn paint(&mut self) {
            let before = self.e.frame.clone();
            let changed = self.e.update(&mut self.fonts);
            let quick = self.e.frame.clone();
            if before.w == quick.w && before.h == quick.h {
                for y in 0..quick.h {
                    if before.row(y) != quick.row(y) {
                        for x in (0..quick.w).filter(|x| before.at(*x, y) != quick.at(*x, y)) {
                            assert!(changed.iter().any(|r| r.contains(x as f32, y as f32)), "changed but not reported: {x},{y}");
                        }
                    }
                }
            }
            self.e.frame = Img::default();
            self.e.update(&mut self.fonts);
            // The edge of a curve that is painted in parts may come out a
            // little lighter or darker; a trace of something else is not
            // like that, and more.
            let mut n = 0;
            for y in 0..quick.h {
                if quick.row(y) != self.e.frame.row(y) {
                    for x in 0..quick.w {
                        let d = quick.at(x, y).iter().zip(self.e.frame.at(x, y)).map(|(p, q)| p.abs_diff(q)).max().unwrap_or(0);
                        assert!(d <= 64, "left over at {x},{y}: {:?} {:?}", quick.at(x, y), self.e.frame.at(x, y));
                        n += (d > 8) as usize;
                    }
                }
            }
            assert!(n < 100, "{n} pixels left over");
            self.e.frame = quick;
        }
        fn drag(&mut self, a: Point, b: Point) -> Option<Out> {
            self.go(Input::Move(a.0, a.1));
            self.go(Input::Down);
            self.go(Input::Move((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0));
            self.go(Input::Move(b.0, b.1));
            self.go(Input::Up)
        }
        fn click(&mut self, p: Point) -> Option<Out> {
            self.go(Input::Move(p.0, p.1));
            let out = self.go(Input::Down);
            out.or(self.go(Input::Up))
        }
        #[track_caller]
        fn press(&mut self, b: Button) -> Option<Out> {
            let p = self.e.find(b).expect("button shown");
            self.click(p)
        }
        fn shot(&mut self, name: &str) {
            if let Ok(dir) = std::env::var("SHOTS") {
                self.e.update(&mut self.fonts);
                let img = self.e.frame();
                image::save_buffer(format!("{dir}/{name}.png"), &img.px, img.w as u32, img.h as u32, image::ExtendedColorType::Rgba8).unwrap();
            }
        }
    }

    #[test]
    fn whatever_the_user_does_nothing_is_left_over() {
        for seed in 1..5u32 {
            let mut u = User::screen(vec![Rect::new(300, 200, 300, 200), Rect::new(-50, 100, 600, 500)], false);
            // A picture on which every shift shows.
            for (i, p) in u.e.base.px.chunks_exact_mut(4).enumerate() {
                p[0] = (i % 251) as u8;
                p[1] = (i / 1280 % 241) as u8;
            }
            u.e.dim = u.e.base.clone();
            let all = u.e.dim.rect();
            paint::block(&mut u.e.dim, all, SCRIM);
            u.paint();
            let mut s = seed;
            let mut n = |m: u32| {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                s % m
            };
            for _ in 0..60 {
                let (x, y) = (n(1280) as f32, n(800) as f32);
                match n(10) {
                    0..=3 => {
                        u.drag((x, y), (n(1280) as f32, n(800) as f32));
                    }
                    4..=6 => {
                        let b = u.e.layout().1;
                        if !b.is_empty() {
                            let b = b[n(b.len() as u32) as usize].1;
                            u.press(b);
                        }
                    }
                    7 => {
                        u.go(Input::Text("文字 ok".into()));
                    }
                    8 => {
                        u.go(Input::Key([Key::Delete, Key::Left, Key::Enter][n(3) as usize]));
                    }
                    _ => {
                        u.go(Input::Move(x, y));
                    }
                }
            }
        }
    }

    #[test]
    fn starts_with_the_preferred_tool() {
        for tool in TOOLS {
            let mut u = User::screen(vec![], false);
            u.e.prefer(Some(tool));
            u.go(Input::Move(10.0, 10.0));
            assert_eq!(u.e.tool, None, "only once a region is chosen");
            u.drag((200.0, 150.0), (800.0, 500.0));
            assert_eq!(u.e.tool, Some(tool));
            u.shot(&format!("prefer-{tool:?}"));
            // The edges and the outside still belong to the region.
            u.drag((800.0, 300.0), (900.0, 300.0));
            assert_eq!(u.e.sel, Some(Rect::new(200, 150, 700, 350)));
            u.drag((950.0, 600.0), (100.0, 100.0));
            assert_eq!((u.e.sel, u.e.tool), (Some(Rect::new(100, 100, 850, 500)), Some(tool)));
            assert!(u.e.marks.list.is_empty());
            // Inside, it draws.
            u.drag((300.0, 300.0), (400.0, 380.0));
            if tool == Tool::Text {
                u.go(Input::Text("a".into()));
                u.go(Input::Key(Key::Escape));
            }
            assert_eq!(u.e.marks.list.len(), 1);
            // Now the edges are for drawing too.
            if tool != Tool::Text {
                u.drag((948.0, 300.0), (850.0, 400.0));
                assert_eq!(u.e.marks.list.len(), 2);
            }
            assert_eq!(u.e.sel, Some(Rect::new(100, 100, 850, 500)));
            assert_eq!(u.go(Input::Key(Key::Escape)), None);
            assert_eq!(u.e.tool, None);
        }
    }
    #[test]
    fn starts_with_the_preferred_colour_and_width() {
        let mut u = User::screen(vec![], false);
        u.e.prefer(Some(Tool::Pen));
        u.e.style(Color::Blue, Width::Thick);
        u.drag((100.0, 100.0), (900.0, 600.0));
        u.drag((200.0, 200.0), (400.0, 300.0));
        // Another choice holds for what is drawn next.
        u.press(Button::Color(Color::Green as usize));
        u.press(Button::Width(Width::Thin as usize));
        u.drag((200.0, 400.0), (400.0, 500.0));
        let l = &u.e.marks.list;
        assert_eq!((l[0].color, l[1].color), ([30, 118, 230], [34, 168, 84]));
        assert_eq!(l[0].size, 4.0 * l[1].size);
    }
    #[test]
    fn a_preferred_tool_does_not_get_in_the_way() {
        let user = || {
            let mut u = User::screen(vec![Rect::new(300, 200, 300, 200)], false);
            u.e.prefer(Some(Tool::Rect));
            u
        };
        // Escape ends the screenshot at once, a double click copies it.
        let mut u = user();
        u.click((400.0, 300.0));
        assert_eq!((u.e.sel, u.e.tool), (Some(Rect::new(300, 200, 300, 200)), Some(Tool::Rect)));
        assert_eq!(u.go(Input::Key(Key::Escape)), Some(Out::Cancel));
        let mut u = user();
        u.click((400.0, 300.0));
        assert_eq!(u.go(Input::Double), Some(Out::Copy));
        // Another choice stays, also for a new region.
        let mut u = user();
        u.click((400.0, 300.0));
        u.press(Button::Pointer);
        u.drag((700.0, 500.0), (900.0, 700.0));
        assert_eq!((u.e.sel, u.e.tool), (Some(Rect::new(700, 500, 200, 200)), None));
        // The whole screen starts with it as well, a long screenshot not.
        let mut u = user();
        u.e.select(Rect::new(0, 0, 1280, 800));
        assert_eq!(u.e.tool, Some(Tool::Rect));
        let mut u = User::screen(vec![], true);
        u.e.prefer(Some(Tool::Rect));
        assert!(matches!(u.drag((200.0, 150.0), (800.0, 500.0)), Some(Out::Long(_))));
        assert_eq!(u.e.tool, None);
    }

    #[test]
    fn dragging_paints_a_small_part_of_the_screen() {
        let mut u = User::screen(vec![], false);
        u.drag((200.0, 150.0), (1000.0, 600.0));
        u.go(Input::Move(500.0, 400.0));
        u.go(Input::Down);
        u.go(Input::Move(505.0, 403.0));
        u.e.input(Input::Move(512.0, 407.0), &mut u.fonts);
        let n: i32 = u.e.update(&mut u.fonts).iter().map(|r| r.w * r.h).sum();
        assert!(n > 0 && n < 1280 * 800 / 10, "{n} pixels");
    }

    #[test]
    fn selects_a_region_and_adjusts_it() {
        let mut u = User::screen(vec![], false);
        u.shot("overlay-start");
        assert_eq!(u.drag((300.0, 200.0), (100.0, 100.0)), None);
        assert_eq!(u.e.sel, Some(Rect::new(100, 100, 200, 100)));
        // Inside moves it, an edge resizes it, both stay on the screen.
        u.drag((200.0, 150.0), (250.0, 170.0));
        assert_eq!(u.e.sel, Some(Rect::new(150, 120, 200, 100)));
        u.drag((350.0, 220.0), (400.0, 300.0));
        assert_eq!(u.e.sel, Some(Rect::new(150, 120, 250, 180)));
        u.drag((200.0, 200.0), (-900.0, 200.0));
        assert_eq!(u.e.sel, Some(Rect::new(0, 120, 250, 180)));
        // Beside it, a new region starts.
        u.drag((600.0, 400.0), (900.0, 700.0));
        assert_eq!(u.e.sel, Some(Rect::new(600, 400, 300, 300)));
        let out = u.e.export(&mut u.fonts);
        assert_eq!((out.w, out.h), (300, 300));
        assert_eq!(out.at(0, 0), [250; 3]);
        assert_eq!(u.press(Button::Copy), Some(Out::Copy));
        assert_eq!(u.go(Input::Key(Key::Escape)), Some(Out::Cancel));
    }

    #[test]
    fn a_click_takes_the_front_window_or_the_screen() {
        let windows = vec![Rect::new(300, 200, 300, 200), Rect::new(-50, 100, 600, 500)];
        let mut u = User::screen(windows.clone(), false);
        u.click((400.0, 300.0));
        assert_eq!(u.e.sel, Some(windows[0]));
        let mut u = User::screen(windows.clone(), false);
        u.click((100.0, 300.0));
        assert_eq!(u.e.sel, Some(Rect::new(0, 100, 550, 500)));
        let mut u = User::screen(windows, false);
        u.click((1000.0, 700.0));
        assert_eq!(u.e.sel, Some(Rect::new(0, 0, 1280, 800)));
        // The bar fits on a full screen, too.
        assert!(u.e.find(Button::Copy).is_some_and(|p| p.1 < 800.0 && p.0 < 1280.0));
        u.shot("overlay-full");
    }

    #[test]
    fn a_region_for_a_long_screenshot_starts_it() {
        let mut u = User::screen(vec![], true);
        assert_eq!(u.drag((100.0, 100.0), (500.0, 600.0)), Some(Out::Long(Rect::new(100, 100, 400, 500))));
        let mut u = User::screen(vec![], false);
        u.drag((100.0, 100.0), (900.0, 600.0));
        assert_eq!(u.press(Button::Long), Some(Out::Long(Rect::new(100, 100, 800, 500))));
        // It would lose what is drawn.
        u.press(Button::Tool(Tool::Rect));
        u.drag((200.0, 200.0), (300.0, 300.0));
        assert_eq!(u.press(Button::Long), None);
        assert!(u.e.toast.is_some());
    }

    #[test]
    fn draws_moves_and_removes() {
        let mut u = User::screen(vec![], false);
        u.drag((100.0, 100.0), (1000.0, 640.0));
        u.press(Button::Tool(Tool::Rect));
        u.drag((200.0, 200.0), (400.0, 300.0));
        u.press(Button::Tool(Tool::Ellipse));
        u.press(Button::Color(3));
        u.drag((450.0, 200.0), (600.0, 300.0));
        u.press(Button::Tool(Tool::Arrow));
        u.drag((650.0, 300.0), (800.0, 200.0));
        u.press(Button::Tool(Tool::Pen));
        u.press(Button::Width(2));
        u.drag((200.0, 400.0), (400.0, 450.0));
        u.press(Button::Tool(Tool::Mosaic));
        u.drag((450.0, 400.0), (600.0, 460.0));
        u.press(Button::Tool(Tool::Text));
        u.click((650.0, 420.0));
        u.go(Input::Compose("zhu".into()));
        // Keys belong to the input method while it composes.
        u.go(Input::Key(Key::Backspace));
        u.go(Input::Text("标注".into()));
        u.go(Input::Text("文字".into()));
        u.shot("overlay-text");
        // Enter breaks the line, Escape finishes the text only.
        u.go(Input::Key(Key::Enter));
        u.go(Input::Text("ab".into()));
        u.go(Input::Key(Key::Backspace));
        assert_eq!(u.go(Input::Key(Key::Escape)), None);
        assert_eq!(u.e.marks.list.len(), 6);
        assert_eq!(u.e.marks.list[5].kind, Kind::Text("标注文字\na".into()));
        assert_eq!(u.e.marks.list[1].color, COLORS[3]);
        u.shot("overlay-marks");

        // Move the rectangle, then remove it; both can be undone.
        u.press(Button::Pointer);
        u.drag((300.0, 200.0), (310.0, 230.0));
        assert_eq!(u.e.marks.list[0].a, (210.0, 230.0));
        assert_eq!(u.e.sel, Some(Rect::new(100, 100, 900, 540)), "the region stays");
        u.shot("overlay-chosen");
        u.press(Button::Color(4));
        assert_eq!(u.e.marks.list[0].color, COLORS[4]);
        u.go(Input::Key(Key::Delete));
        assert_eq!(u.e.marks.list.len(), 5);
        u.go(Input::Command('z', false));
        u.go(Input::Command('z', false));
        u.go(Input::Command('z', false));
        assert_eq!((u.e.marks.list.len(), u.e.marks.list[0].a, u.e.marks.list[0].color), (6, (200.0, 200.0), COLORS[0]));
        u.press(Button::Redo);
        assert_eq!(u.e.marks.list[0].a, (210.0, 230.0));

        // Double click on a text changes it; on the picture it copies.
        u.click((660.0, 420.0));
        assert_eq!(u.go(Input::Double), None);
        u.go(Input::Key(Key::Home));
        u.go(Input::Text("改".into()));
        u.go(Input::Key(Key::Escape));
        u.go(Input::Key(Key::Escape));
        assert_eq!(u.e.marks.list[5].kind, Kind::Text("标注文字\n改a".into()));
        u.go(Input::Move(900.0, 550.0));
        assert_eq!(u.go(Input::Double), Some(Out::Copy));
        let out = u.e.export(&mut u.fonts);
        assert_eq!((out.w, out.h), (900, 540));
        assert_ne!(out.at(210, 130), [250; 3], "the rectangle is in the export");
    }

    #[test]
    fn a_text_left_empty_is_nothing() {
        let mut u = User::screen(vec![], false);
        u.drag((100.0, 100.0), (1000.0, 640.0));
        u.press(Button::Tool(Tool::Text));
        u.click((300.0, 300.0));
        u.click((500.0, 500.0));
        assert!(u.e.marks.list.is_empty() && !u.e.marks.can_undo());
    }

    #[test]
    fn a_long_picture_scrolls_and_keeps_marks_in_place() {
        let mut base = Img::new(1600, 9000, [255; 3]);
        for y in (0..9000).step_by(100) {
            paint::block(&mut base, Rect::new(100, y, 1400, 30), [90, 100, 120, 255]);
        }
        let mut u = User { e: Editor::page(base, 1.0, 1000, 700), fonts: Fonts::new() };
        assert!((u.e.view.scale - 968.0 / 1600.0).abs() < 0.001);
        u.go(Input::Move(500.0, 400.0));
        u.go(Input::Wheel(0.0, -2000.0, false));
        let y = u.e.at((500.0, 400.0)).1;
        assert!(y > 3300.0);
        u.press(Button::Tool(Tool::Rect));
        u.drag((300.0, 300.0), (500.0, 400.0));
        let m = u.e.marks.list[0].clone();
        assert!((m.b.1 - y).abs() < 1.0);
        u.shot("page");
        let out = u.e.export(&mut u.fonts);
        assert_eq!((out.w, out.h), (1600, 9000));
        assert_eq!(out.at(m.a.0 as usize + 40, m.a.1 as usize), COLORS[0]);
        // To the very end, not beyond; zooming keeps the point below the pointer.
        u.go(Input::Wheel(0.0, -99999.0, false));
        assert!(u.e.at((0.0, 700.0)).1 <= 9000.0 + 30.0);
        u.go(Input::Move(400.0, 300.0));
        u.go(Input::Wheel(0.0, 900.0, false));
        let before = u.e.at((400.0, 300.0));
        u.go(Input::Wheel(0.0, 60.0, true));
        let after = u.e.at((400.0, 300.0));
        assert!((before.1 - after.1).abs() < 3.0, "{before:?} {after:?}");
        // Escape does not lose it.
        u.go(Input::Key(Key::Escape));
        assert_eq!(u.go(Input::Key(Key::Escape)), None);
        assert_eq!(u.press(Button::Cancel), Some(Out::Cancel));
        // Narrow windows still show every button.
        u.go(Input::Resize(560, 500));
        assert!(u.e.find(Button::Pointer).is_some_and(|p| p.0 > 0.0));
        assert!(u.e.find(Button::Copy).is_some_and(|p| p.0 < 560.0));
        u.shot("page-narrow");
    }
}
