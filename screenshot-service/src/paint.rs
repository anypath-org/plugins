//! Vector drawing on an [`Img`].
use crate::img::{Img, Rect};
use tiny_skia::{FillRule, LineCap, LineJoin, Paint, PathBuilder, PixmapMut, Stroke, Transform};

pub type Color = [u8; 4];

fn paint(c: Color) -> Paint<'static> {
    let mut p = Paint::default();
    p.set_color_rgba8(c[0], c[1], c[2], c[3]);
    p.anti_alias = true;
    p
}
fn map(img: &mut Img) -> Option<PixmapMut<'_>> {
    PixmapMut::from_bytes(&mut img.px, img.w as u32, img.h as u32)
}

pub fn stroke(img: &mut Img, path: &tiny_skia::Path, width: f32, c: Color) {
    let s = Stroke { width, line_cap: LineCap::Round, line_join: LineJoin::Round, ..Default::default() };
    if let Some(mut m) = map(img) {
        m.stroke_path(path, &paint(c), &s, Transform::identity(), None);
    }
}
pub fn fill(img: &mut Img, path: &tiny_skia::Path, c: Color) {
    if let Some(mut m) = map(img) {
        m.fill_path(path, &paint(c), FillRule::Winding, Transform::identity(), None);
    }
}

/// Fills whole pixels, blending with what is there.
pub fn block(img: &mut Img, r: Rect, c: Color) {
    let r = r.clip(&img.rect());
    let a = c[3] as u32;
    for y in r.y..r.bottom() {
        let i = (y as usize * img.w + r.x as usize) * 4;
        for p in img.px[i..i + r.w as usize * 4].chunks_exact_mut(4) {
            for k in 0..3 {
                p[k] = ((c[k] as u32 * a + p[k] as u32 * (255 - a) + 127) / 255) as u8;
            }
        }
    }
}
/// A frame just inside of `r`.
pub fn frame(img: &mut Img, r: Rect, t: i32, c: Color) {
    block(img, Rect::new(r.x, r.y, r.w, t), c);
    block(img, Rect::new(r.x, r.bottom() - t, r.w, t), c);
    block(img, Rect::new(r.x, r.y + t, t, r.h - 2 * t), c);
    block(img, Rect::new(r.right() - t, r.y + t, t, r.h - 2 * t), c);
}
pub fn round(r: Rect, radius: f32) -> Option<tiny_skia::Path> {
    let (x, y, w, h) = (r.x as f32, r.y as f32, r.w as f32, r.h as f32);
    let q = radius.min(w / 2.0).min(h / 2.0);
    let k = q * 0.4477;
    let mut p = PathBuilder::new();
    p.move_to(x + q, y);
    p.line_to(x + w - q, y);
    p.cubic_to(x + w - k, y, x + w, y + k, x + w, y + q);
    p.line_to(x + w, y + h - q);
    p.cubic_to(x + w, y + h - k, x + w - k, y + h, x + w - q, y + h);
    p.line_to(x + q, y + h);
    p.cubic_to(x + k, y + h, x, y + h - k, x, y + h - q);
    p.line_to(x, y + q);
    p.cubic_to(x, y + k, x + k, y, x + q, y);
    p.close();
    p.finish()
}
pub fn panel(img: &mut Img, r: Rect, radius: f32, c: Color) {
    if let Some(p) = round(r, radius) {
        fill(img, &p, c);
    }
}
pub fn circle(img: &mut Img, x: f32, y: f32, r: f32, c: Color) {
    if let Some(p) = PathBuilder::from_circle(x, y, r) {
        fill(img, &p, c);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Icon {
    Pointer,
    Rect,
    Ellipse,
    Arrow,
    Pen,
    Text,
    Mosaic,
    Undo,
    Redo,
    Long,
    Close,
    Save,
    Copy,
}
/// Lines on a grid of 24 by 24: M, L and C with coordinates, Z closes.
fn lines(icon: Icon) -> &'static str {
    match icon {
        Icon::Pointer => "M 5 3 L 19 11 L 12.5 12.8 L 9.5 19 Z",
        Icon::Rect => "M 4 6 L 20 6 L 20 18 L 4 18 Z",
        Icon::Ellipse => "M 12 5 C 17 5 21 8 21 12 C 21 16 17 19 12 19 C 7 19 3 16 3 12 C 3 8 7 5 12 5 Z",
        Icon::Arrow => "M 5 19 L 19 5 M 10 5 L 19 5 L 19 14",
        Icon::Pen => "M 4 20 L 5 15.5 L 16 4.5 L 19.5 8 L 8.5 19 Z M 13.5 7 L 17 10.5",
        Icon::Text => "M 5 7 L 5 5 L 19 5 L 19 7 M 12 5 L 12 19 M 9 19 L 15 19",
        Icon::Mosaic => "M 3.5 3.5 L 20.5 3.5 L 20.5 20.5 L 3.5 20.5 Z",
        Icon::Undo => "M 8 5 L 4 9 L 8 13 M 4 9 L 14 9 C 18 9 20 11.5 20 14 C 20 17 18 19 14 19 L 10 19",
        Icon::Redo => "M 16 5 L 20 9 L 16 13 M 20 9 L 10 9 C 6 9 4 11.5 4 14 C 4 17 6 19 10 19 L 14 19",
        Icon::Long => "M 4 7 L 4 4 L 7 4 M 17 4 L 20 4 L 20 7 M 20 17 L 20 20 L 17 20 M 7 20 L 4 20 L 4 17 M 12 7 L 12 17 M 9 9.7 L 12 7 L 15 9.7 M 9 14.3 L 12 17 L 15 14.3",
        Icon::Close => "M 6 6 L 18 18 M 18 6 L 6 18",
        Icon::Save => "M 12 4 L 12 15 M 7 10.5 L 12 15 L 17 10.5 M 5 19.5 L 19 19.5",
        Icon::Copy => "M 4.5 12.5 L 10 18 L 20 6.5",
    }
}
pub fn icon(img: &mut Img, icon: Icon, x: f32, y: f32, size: f32, c: Color) {
    let k = size / 24.0;
    let mut p = PathBuilder::new();
    let mut words = lines(icon).split(' ');
    let n = |words: &mut std::str::Split<'_, char>| words.next().and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
    while let Some(word) = words.next() {
        match word {
            "M" => p.move_to(x + n(&mut words) * k, y + n(&mut words) * k),
            "L" => p.line_to(x + n(&mut words) * k, y + n(&mut words) * k),
            "C" => {
                let v: Vec<f32> = (0..6).map(|_| n(&mut words) * k).collect();
                p.cubic_to(x + v[0], y + v[1], x + v[2], y + v[3], x + v[4], y + v[5]);
            }
            _ => p.close(),
        }
    }
    if let Some(path) = p.finish() {
        stroke(img, &path, (1.7 * k).max(1.0), c);
    }
    if icon == Icon::Mosaic {
        // A chessboard in the frame.
        for i in (0..16).filter(|i| (i % 4 + i / 4) % 2 == 0) {
            let (left, top) = (x + (4 + i % 4 * 4) as f32 * k, y + (4 + i / 4 * 4) as f32 * k);
            if let Some(r) = tiny_skia::Rect::from_xywh(left, top, 4.0 * k, 4.0 * k) {
                fill(img, &PathBuilder::from_rect(r), c);
            }
        }
    }
}
