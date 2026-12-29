//! What the user draws on a picture: objects in the coordinates of the
//! picture, kept apart from its pixels until it is exported, so they can be
//! moved, removed and undone.
use crate::img::{Img, Rect};
use crate::paint;
use crate::text::Fonts;
use tiny_skia::PathBuilder;

pub type Point = (f32, f32);

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Rect,
    Ellipse,
    Arrow,
    Pen(Vec<Point>),
    Text(String),
    Mosaic,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Mark {
    pub kind: Kind,
    /// Two corners, or the ends of an arrow; the top left of a text.
    pub a: Point,
    pub b: Point,
    pub color: [u8; 3],
    /// Width of a line, height of letters or size of a mosaic tile.
    pub size: f32,
}

/// How a picture is shown: `origin` is the point of the picture at the top
/// left, `scale` the size of one of its pixels.
#[derive(Clone, Copy, Debug)]
pub struct View {
    pub origin: Point,
    pub scale: f32,
}
impl View {
    pub fn to(&self, p: Point) -> Point {
        ((p.0 - self.origin.0) * self.scale, (p.1 - self.origin.1) * self.scale)
    }
    pub fn from(&self, p: Point) -> Point {
        (p.0 / self.scale + self.origin.0, p.1 / self.scale + self.origin.1)
    }
}

/// Distance of a point from a line between two others.
fn distance(p: Point, a: Point, b: Point) -> f32 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let l = dx * dx + dy * dy;
    let t = if l == 0.0 { 0.0 } else { (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / l).clamp(0.0, 1.0) };
    (p.0 - a.0 - t * dx).hypot(p.1 - a.1 - t * dy)
}

/// Whether the picture just outside of `r` is dark. This is all a mosaic
/// takes from the picture, to fit in; the area itself is never read.
fn dark_around(base: &Img, r: Rect) -> bool {
    let outer = Rect::new(r.x - 1, r.y - 1, r.w + 2, r.h + 2).clip(&base.rect());
    let (mut sum, mut n) = (0u64, 0u64);
    for y in outer.y..outer.bottom() {
        let inside = (r.y..r.bottom()).contains(&y);
        let step = if inside { (r.w + 1).max(1) as usize } else { 1 };
        for x in (outer.x..outer.right()).step_by(step) {
            if !r.contains(x as f32, y as f32) {
                sum += base.row(y as usize)[x as usize * 4..][..3].iter().map(|v| *v as u64).sum::<u64>();
                n += 3;
            }
        }
    }
    n > 0 && sum / n < 110
}
/// The grey of a tile, mixed from its place alone.
fn shade(x: i32, y: i32, dark: bool) -> [u8; 4] {
    let mut h = (x as u32).wrapping_mul(0x9e37_79b1) ^ (y as u32).wrapping_mul(0x85eb_ca77);
    h = (h ^ (h >> 15)).wrapping_mul(0x2c1b_3c6d);
    h = (h ^ (h >> 12)).wrapping_mul(0x297a_2d39);
    let v = if dark { 45 } else { 145 } + ((h ^ (h >> 15)) % 90) as u8;
    [v, v, v, 255]
}

impl Mark {
    /// The area it covers, without the width of its line.
    pub fn bounds(&self, fonts: &mut Fonts) -> (Point, Point) {
        match &self.kind {
            Kind::Pen(points) => points.iter().fold((self.a, self.a), |(a, b), p| ((a.0.min(p.0), a.1.min(p.1)), (b.0.max(p.0), b.1.max(p.1)))),
            Kind::Text(t) => {
                let (w, h) = fonts.measure(t, self.size);
                (self.a, (self.a.0 + w, self.a.1 + h))
            }
            _ => ((self.a.0.min(self.b.0), self.a.1.min(self.b.1)), (self.a.0.max(self.b.0), self.a.1.max(self.b.1))),
        }
    }
    pub fn shift(&mut self, dx: f32, dy: f32) {
        for p in [&mut self.a, &mut self.b] {
            p.0 += dx;
            p.1 += dy;
        }
        if let Kind::Pen(points) = &mut self.kind {
            for p in points {
                p.0 += dx;
                p.1 += dy;
            }
        }
    }
    /// Whether a click at `p` means this object; `slack` helps with thin
    /// lines.
    pub fn hit(&self, p: Point, slack: f32, fonts: &mut Fonts) -> bool {
        let reach = self.size / 2.0 + slack;
        let (a, b) = self.bounds(fonts);
        let inside = p.0 >= a.0 - slack && p.1 >= a.1 - slack && p.0 <= b.0 + slack && p.1 <= b.1 + slack;
        match &self.kind {
            Kind::Text(_) | Kind::Mosaic => inside,
            Kind::Arrow => distance(p, self.a, self.b) <= reach + self.size,
            Kind::Pen(points) => points.windows(2).any(|w| distance(p, w[0], w[1]) <= reach) || distance(p, self.a, self.a) <= reach,
            Kind::Rect => [(a, (b.0, a.1)), ((b.0, a.1), b), (b, (a.0, b.1)), ((a.0, b.1), a)].iter().any(|(s, e)| distance(p, *s, *e) <= reach),
            Kind::Ellipse => {
                let (rx, ry) = (((b.0 - a.0) / 2.0).max(1.0), ((b.1 - a.1) / 2.0).max(1.0));
                let (x, y) = ((p.0 - a.0 - rx) / rx, (p.1 - a.1 - ry) / ry);
                (x.hypot(y) - 1.0).abs() * rx.min(ry) <= reach
            }
        }
    }
    /// Too small to be meant.
    pub fn is_empty(&self) -> bool {
        match &self.kind {
            Kind::Pen(points) => points.len() < 2,
            Kind::Text(t) => t.trim().is_empty(),
            Kind::Arrow => (self.b.0 - self.a.0).hypot(self.b.1 - self.a.1) < 3.0,
            _ => (self.b.0 - self.a.0).abs() < 3.0 || (self.b.1 - self.a.1).abs() < 3.0,
        }
    }

    /// Draws it on `to`, which shows `base` as `view` says.
    pub fn draw(&self, to: &mut Img, base: &Img, view: View, fonts: &mut Fonts) {
        let ink = [self.color[0], self.color[1], self.color[2], 255];
        let (a, b) = (view.to(self.a), view.to(self.b));
        let width = (self.size * view.scale).max(1.0);
        match &self.kind {
            Kind::Rect | Kind::Ellipse => {
                let r = tiny_skia::Rect::from_ltrb(a.0.min(b.0), a.1.min(b.1), a.0.max(b.0), a.1.max(b.1));
                // Without a size yet, just after the press, there is nothing.
                let r = r.filter(|r| r.width() > 0.0 && r.height() > 0.0);
                let path = r.and_then(|r| if self.kind == Kind::Rect { Some(PathBuilder::from_rect(r)) } else { PathBuilder::from_oval(r) });
                if let Some(p) = path {
                    paint::stroke(to, &p, width, ink);
                }
            }
            Kind::Arrow => {
                let length = (b.0 - a.0).hypot(b.1 - a.1);
                if length < 1.0 {
                    return;
                }
                let (ux, uy) = ((b.0 - a.0) / length, (b.1 - a.1) / length);
                let head = (width * 4.0 + 6.0 * view.scale).min(length);
                let half = head * 0.55;
                let neck = (b.0 - ux * head * 0.8, b.1 - uy * head * 0.8);
                let mut p = PathBuilder::new();
                p.move_to(a.0, a.1);
                p.line_to(neck.0, neck.1);
                if let Some(p) = p.finish() {
                    paint::stroke(to, &p, width, ink);
                }
                let back = (b.0 - ux * head, b.1 - uy * head);
                let mut p = PathBuilder::new();
                p.move_to(b.0, b.1);
                p.line_to(back.0 - uy * half, back.1 + ux * half);
                p.line_to(neck.0, neck.1);
                p.line_to(back.0 + uy * half, back.1 - ux * half);
                p.close();
                if let Some(p) = p.finish() {
                    paint::fill(to, &p, ink);
                }
            }
            Kind::Pen(points) => {
                let mut p = PathBuilder::new();
                let Some(first) = points.first() else { return };
                let first = view.to(*first);
                p.move_to(first.0, first.1);
                // Smooth through the middle of each pair of points.
                for w in points.windows(2) {
                    let (s, e) = (view.to(w[0]), view.to(w[1]));
                    p.quad_to(s.0, s.1, (s.0 + e.0) / 2.0, (s.1 + e.1) / 2.0);
                }
                if let Some(end) = points.last() {
                    let end = view.to(*end);
                    p.line_to(end.0, end.1);
                }
                if let Some(p) = p.finish() {
                    paint::stroke(to, &p, width, ink);
                }
            }
            Kind::Text(t) => fonts.draw(to, t, a.0, a.1, self.size * view.scale, self.color),
            Kind::Mosaic => self.mosaic(to, base, view),
        }
    }

    /// Covers the area with a pattern of tiles that has nothing to do with
    /// what is under it: from mean colours a text can be found again by
    /// pixelating guesses and comparing.
    fn mosaic(&self, to: &mut Img, base: &Img, view: View) {
        let tile = (self.size.round() as i32).max(8);
        let (x0, y0) = (self.a.0.min(self.b.0).floor() as i32, self.a.1.min(self.b.1).floor() as i32);
        let (x1, y1) = (self.a.0.max(self.b.0).ceil() as i32, self.a.1.max(self.b.1).ceil() as i32);
        let area = Rect::new(x0, y0, x1 - x0, y1 - y0).clip(&base.rect());
        let dark = dark_around(base, area);
        let seen = view.from((to.w as f32, to.h as f32));
        for y in (area.y..area.bottom()).step_by(tile as usize) {
            if ((y + tile) as f32) < view.origin.1 || y as f32 > seen.1 {
                continue;
            }
            for x in (area.x..area.right()).step_by(tile as usize) {
                if ((x + tile) as f32) < view.origin.0 || x as f32 > seen.0 {
                    continue;
                }
                let r = Rect::new(x, y, tile, tile).clip(&area);
                let (a, b) = (view.to((r.x as f32, r.y as f32)), view.to((r.right() as f32, r.bottom() as f32)));
                // Outwards, so that no edge shows through at any scale.
                let (left, top) = (a.0.floor() as i32, a.1.floor() as i32);
                let cover = Rect::new(left, top, b.0.ceil() as i32 - left, b.1.ceil() as i32 - top);
                paint::block(to, cover, shade((x - area.x) / tile, (y - area.y) / tile, dark));
            }
        }
    }
}

/// The objects on a picture, with undo.
#[derive(Default)]
pub struct Marks {
    pub list: Vec<Mark>,
    undo: Vec<Vec<Mark>>,
    redo: Vec<Vec<Mark>>,
}
impl Marks {
    /// Changes the list as one step that can be undone.
    pub fn change(&mut self, f: impl FnOnce(&mut Vec<Mark>)) {
        let before = self.list.clone();
        f(&mut self.list);
        self.keep(before);
    }
    /// Records a change made since `before`, such as a drag.
    pub fn keep(&mut self, before: Vec<Mark>) {
        if before != self.list {
            self.undo.push(before);
            self.redo.clear();
        }
    }
    pub fn undo(&mut self) -> bool {
        let Some(l) = self.undo.pop() else { return false };
        self.redo.push(std::mem::replace(&mut self.list, l));
        true
    }
    pub fn redo(&mut self) -> bool {
        let Some(l) = self.redo.pop() else { return false };
        self.undo.push(std::mem::replace(&mut self.list, l));
        true
    }
    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }
    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }
    /// The topmost object at a point.
    pub fn at(&self, p: Point, slack: f32, fonts: &mut Fonts) -> Option<usize> {
        (0..self.list.len()).rev().find(|i| self.list[*i].hit(p, slack, fonts))
    }
    /// The part `r` of the picture with the objects on it.
    pub fn export(&self, base: &Img, r: Rect, fonts: &mut Fonts) -> Img {
        let r = r.clip(&base.rect());
        let mut out = base.crop(r);
        let view = View { origin: (r.x as f32, r.y as f32), scale: 1.0 };
        for m in &self.list {
            m.draw(&mut out, base, view, fonts);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(w: usize, h: usize) -> Img {
        let mut img = Img::new(w, h, [0; 3]);
        let mut s = 7u32;
        for p in img.px.chunks_exact_mut(4) {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            p[0] = (s >> 24) as u8;
            p[1] = (s >> 16) as u8;
            p[2] = (s >> 8) as u8;
        }
        img
    }
    fn mark(kind: Kind, a: Point, b: Point) -> Mark {
        Mark { kind, a, b, color: [255, 0, 0], size: 4.0 }
    }

    #[test]
    fn mosaic_leaves_no_pixel() {
        let base = noise(200, 200);
        let mut m = Marks::default();
        m.change(|l| l.push(Mark { size: 16.0, ..mark(Kind::Mosaic, (150.0, 120.0), (51.0, 40.0)) }));
        let mut fonts = Fonts::new();
        let out = m.export(&base, base.rect(), &mut fonts);
        for y in 0..200 {
            for x in 0..200 {
                let inside = (51..150).contains(&x) && (40..120).contains(&y);
                if !inside {
                    assert_eq!(out.at(x, y), base.at(x, y), "outside {x},{y}");
                }
            }
        }
        // Every tile is one colour, whatever was there.
        for (x, y) in [(51, 40), (67, 56), (131, 104)] {
            assert!((0..16).all(|i| out.at(x + i, y) == out.at(x, y) && out.at(x, y + i) == out.at(x, y)));
        }
        // It also hides an object below it.
        let mut below = Marks::default();
        below.change(|l| l.push(mark(Kind::Arrow, (60.0, 50.0), (140.0, 110.0))));
        below.change(|l| l.push(m.list[0].clone()));
        assert_eq!(below.export(&base, Rect::new(51, 40, 99, 80), &mut fonts), out.crop(Rect::new(51, 40, 99, 80)));
    }

    #[test]
    fn a_mosaic_tells_nothing_of_what_it_covers() {
        let mut fonts = Fonts::new();
        let area = Rect::new(51, 40, 99, 80);
        for around in [[250; 3], [20; 3]] {
            for size in [8.0, 16.0, 28.0] {
                let mut m = Marks::default();
                m.change(|l| l.push(Mark { size, ..mark(Kind::Mosaic, (51.0, 40.0), (150.0, 120.0)) }));
                let mut outs = Vec::new();
                for inside in [[0; 3], [255; 3], [200, 10, 90]] {
                    let mut base = Img::new(200, 200, around);
                    paint::block(&mut base, area, [inside[0], inside[1], inside[2], 255]);
                    outs.push(m.export(&base, base.rect(), &mut fonts));
                }
                // The very same picture, whatever was there.
                assert!(outs.windows(2).all(|o| o[0] == o[1]));
                // It still looks like a mosaic and fits in.
                let tiles: Vec<u8> = (0..99 / size as usize).map(|i| outs[0].at(51 + i * size as usize, 40)[0]).collect();
                assert!(tiles.iter().any(|t| *t != tiles[0]), "{tiles:?}");
                assert!(tiles.iter().all(|t| (*t < 140) == (around[0] < 100)), "{tiles:?}");
            }
        }
        // Up to the edges of the picture there is nothing around it.
        let mut m = Marks::default();
        m.change(|l| l.push(Mark { size: 16.0, ..mark(Kind::Mosaic, (-5.0, -5.0), (300.0, 300.0)) }));
        let (a, b) = (Img::new(200, 200, [0; 3]), noise(200, 200));
        assert_eq!(m.export(&a, a.rect(), &mut fonts), m.export(&b, b.rect(), &mut fonts));
    }

    #[test]
    fn a_part_of_a_picture_equals_the_whole() {
        let base = noise(400, 3000);
        let mut m = Marks::default();
        for y in [100.0, 1500.0, 2900.0] {
            m.change(|l| {
                l.push(mark(Kind::Rect, (50.0, y), (200.0, y + 60.0)));
                l.push(mark(Kind::Arrow, (220.0, y), (300.0, y + 50.0)));
                l.push(Mark { size: 12.0, ..mark(Kind::Mosaic, (300.0, y - 20.0), (380.0, y + 40.0)) });
            });
        }
        let mut fonts = Fonts::new();
        let whole = m.export(&base, base.rect(), &mut fonts);
        let part = Rect::new(20, 1450, 370, 200);
        assert_eq!(m.export(&base, part, &mut fonts), whole.crop(part));
        // The object is where it was drawn on the long picture.
        assert_eq!(whole.at(100, 1500), [255, 0, 0]);
        assert_eq!(whole.at(100, 1530), base.at(100, 1530));
    }

    #[test]
    fn undo_and_redo() {
        let mut m = Marks::default();
        m.change(|l| l.push(mark(Kind::Rect, (0.0, 0.0), (10.0, 10.0))));
        m.change(|l| l[0].shift(5.0, 5.0));
        m.change(|l| l.clear());
        assert!(m.undo() && m.list[0].a == (5.0, 5.0));
        assert!(m.undo() && m.list[0].a == (0.0, 0.0));
        assert!(m.redo() && m.list[0].a == (5.0, 5.0));
        m.change(|l| l[0].shift(1.0, 0.0));
        assert!(!m.redo());
        assert!(m.undo() && m.undo() && m.undo() && !m.undo() && m.list.is_empty());
        // Nothing changed, nothing to undo.
        let mut m = Marks::default();
        m.change(|_| {});
        assert!(!m.can_undo());
    }

    #[test]
    fn hits_lines_not_the_middle() {
        let mut fonts = Fonts::new();
        let mut m = Marks::default();
        m.change(|l| l.push(mark(Kind::Rect, (0.0, 0.0), (100.0, 100.0))));
        m.change(|l| l.push(mark(Kind::Ellipse, (200.0, 0.0), (300.0, 100.0))));
        m.change(|l| l.push(mark(Kind::Pen(vec![(0.0, 200.0), (50.0, 200.0)]), (0.0, 200.0), (0.0, 0.0))));
        assert_eq!(m.at((50.0, 1.0), 3.0, &mut fonts), Some(0));
        assert_eq!(m.at((50.0, 50.0), 3.0, &mut fonts), None);
        assert_eq!(m.at((250.0, 99.0), 3.0, &mut fonts), Some(1));
        assert_eq!(m.at((250.0, 50.0), 3.0, &mut fonts), None);
        assert_eq!(m.at((25.0, 203.0), 3.0, &mut fonts), Some(2));
    }

    #[test]
    fn chinese_text_is_drawn_and_measured() {
        let mut fonts = Fonts::new();
        let base = Img::new(300, 120, [255; 3]);
        let mut m = Marks::default();
        m.change(|l| l.push(Mark { size: 24.0, ..mark(Kind::Text("标注 ok\n第二行".into()), (10.0, 10.0), (0.0, 0.0)) }));
        let out = m.export(&base, base.rect(), &mut fonts);
        assert!(out.px.chunks_exact(4).filter(|p| p[0] > 200 && p[1] < 100).count() > 200);
        let one = fonts.measure("标注", 24.0);
        let two = fonts.measure("标注\n标", 24.0);
        assert!((one.0 - 48.0).abs() < 4.0, "{one:?}");
        assert!(two.1 > one.1 * 1.9 && two.0 == one.0);
        assert_eq!(fonts.caret("标注\n标", 0, 24.0), (0.0, 0.0));
        let c = fonts.caret("标注\n标", "标注\n标".len(), 24.0);
        assert!(c.0 > 20.0 && c.1 > 20.0);
    }
}
