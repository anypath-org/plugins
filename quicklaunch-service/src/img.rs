//! An opaque image in RGBA, the one format everything here works in.

#[derive(Clone, Default, PartialEq, Eq)]
pub struct Img {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u8>,
}

impl std::fmt::Debug for Img {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Img({}x{})", self.w, self.h)
    }
}

/// A rectangle in whole pixels; `x` and `y` may lie outside of the image.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self { x, y, w, h }
    }
    pub fn right(&self) -> i32 {
        self.x + self.w
    }
    pub fn bottom(&self) -> i32 {
        self.y + self.h
    }
    pub fn contains(&self, x: f32, y: f32) -> bool {
        x >= self.x as f32 && y >= self.y as f32 && x < self.right() as f32 && y < self.bottom() as f32
    }
    /// The common part; empty rectangles have no width or height.
    pub fn clip(&self, to: &Rect) -> Rect {
        let (x, y) = (self.x.max(to.x), self.y.max(to.y));
        Rect::new(
            x,
            y,
            (self.right().min(to.right()) - x).max(0),
            (self.bottom().min(to.bottom()) - y).max(0),
        )
    }
    pub fn is_empty(&self) -> bool {
        self.w <= 0 || self.h <= 0
    }
}

impl Img {
    pub fn new(w: usize, h: usize, color: [u8; 3]) -> Self {
        let mut px = Vec::with_capacity(w * h * 4);
        for _ in 0..w * h {
            px.extend_from_slice(&[color[0], color[1], color[2], 255]);
        }
        Self { w, h, px }
    }
    pub fn rect(&self) -> Rect {
        Rect::new(0, 0, self.w as i32, self.h as i32)
    }
    /// Writes the part `r` to `out`, a picture of the same size in the format
    /// of windows.
    pub fn words(&self, r: Rect, out: &mut [u32]) {
        for y in r.y as usize..r.bottom() as usize {
            let (a, b) = (y * self.w + r.x as usize, y * self.w + r.right() as usize);
            for (to, p) in out[a..b].iter_mut().zip(self.px[a * 4..b * 4].chunks_exact(4)) {
                *to = (p[0] as u32) << 16 | (p[1] as u32) << 8 | p[2] as u32;
            }
        }
    }
}

/// A square icon with transparency; the colors are multiplied by it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pic {
    pub size: usize,
    pub px: Vec<u8>,
}

impl Pic {
    /// From what Windows returns.
    #[cfg(any(windows, test))]
    pub fn read(size: usize, mut px: Vec<u8>) -> Pic {
        // Without any transparency it is one from before there was any.
        if px.chunks_exact(4).all(|p| p[3] == 0) {
            px.chunks_exact_mut(4).for_each(|p| p[3] = 255);
        }
        // Icons come with their full colors, some other pictures already
        // multiplied; those never have a color above the transparency.
        if px.chunks_exact(4).any(|p| p[..3].iter().any(|c| *c > p[3])) {
            for p in px.chunks_exact_mut(4) {
                let a = p[3] as u32;
                p[..3].iter_mut().for_each(|c| *c = ((*c as u32 * a + 127) / 255) as u8);
            }
        }
        Pic { size, px }
    }
    pub fn scaled(&self, size: usize) -> Pic {
        if size == self.size || self.size == 0 {
            return self.clone();
        }
        let mut px = Vec::with_capacity(size * size * 4);
        let span = |i: usize| {
            let a = i * self.size / size;
            a..((i + 1) * self.size).div_ceil(size).clamp(a + 1, self.size)
        };
        for y in 0..size {
            for x in 0..size {
                let (mut s, mut n) = ([0u32; 4], 0);
                for sy in span(y) {
                    for sx in span(x) {
                        let i = (sy * self.size + sx) * 4;
                        for (to, v) in s.iter_mut().zip(&self.px[i..i + 4]) {
                            *to += *v as u32;
                        }
                        n += 1;
                    }
                }
                px.extend(s.map(|v| (v / n) as u8));
            }
        }
        Pic { size, px }
    }
}

impl Img {
    pub fn stamp(&mut self, pic: &Pic, x: i32, y: i32, clip: Rect) {
        let area = Rect::new(x, y, pic.size as i32, pic.size as i32).clip(&clip).clip(&self.rect());
        for py in area.y..area.bottom() {
            for px in area.x..area.right() {
                let from = ((py - y) as usize * pic.size + (px - x) as usize) * 4;
                let to = (py as usize * self.w + px as usize) * 4;
                let p = &pic.px[from..from + 4];
                for (d, s) in self.px[to..to + 3].iter_mut().zip(p) {
                    *d = (*s as u32 + *d as u32 * (255 - p[3] as u32) / 255).min(255) as u8;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The edge of a round icon is half transparent. It has to come out
    /// between the icon and what is behind it, not brighter than both.
    #[test]
    fn soft_edges() {
        // The first of four pixels; the others are fully transparent.
        let edge = |px: [u8; 4]| {
            let mut img = Img::new(2, 2, [30, 36, 43]);
            let mut all = vec![0; 16];
            all[..4].copy_from_slice(&px);
            img.stamp(&Pic::read(2, all), 0, 0, img.rect());
            [img.px[0], img.px[1], img.px[2]]
        };
        assert_eq!(edge([234, 66, 52, 128]), [131, 50, 47]);
        // One that is multiplied already stays as it is.
        assert_eq!(edge([117, 33, 26, 128]), [131, 50, 47]);
        assert_eq!(edge([234, 66, 52, 255]), [234, 66, 52]);
        // Without any transparency it is one from before there was any.
        assert_eq!(edge([234, 66, 52, 0]), [234, 66, 52]);
    }
}
