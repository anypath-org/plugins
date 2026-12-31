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
