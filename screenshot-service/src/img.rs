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
    pub fn row(&self, y: usize) -> &[u8] {
        &self.px[y * self.w * 4..(y + 1) * self.w * 4]
    }
    #[cfg(test)]
    pub fn at(&self, x: usize, y: usize) -> [u8; 3] {
        let i = (y * self.w + x) * 4;
        [self.px[i], self.px[i + 1], self.px[i + 2]]
    }
    pub fn crop(&self, r: Rect) -> Img {
        let r = r.clip(&self.rect());
        let mut px = Vec::with_capacity((r.w * r.h * 4) as usize);
        for y in r.y..r.bottom() {
            px.extend_from_slice(&self.row(y as usize)[r.x as usize * 4..r.right() as usize * 4]);
        }
        Img { w: r.w as usize, h: r.h as usize, px }
    }
    /// Scales by averaging the covered pixels when shrinking, and by the
    /// nearest pixel when enlarging.
    pub fn resize(&self, w: usize, h: usize) -> Img {
        if (w, h) == (self.w, self.h) || self.w == 0 || self.h == 0 {
            return self.clone();
        }
        let (w, h) = (w.max(1), h.max(1));
        let mut px = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            let y0 = y * self.h / h;
            let y1 = ((y + 1) * self.h / h).clamp(y0 + 1, self.h);
            for x in 0..w {
                let x0 = x * self.w / w;
                let x1 = ((x + 1) * self.w / w).clamp(x0 + 1, self.w);
                let (mut s, mut n) = ([0u32; 3], 0u32);
                // Four samples a side are enough for a thumbnail.
                for sy in (y0..y1).step_by(((y1 - y0) / 4).max(1)) {
                    for sx in (x0..x1).step_by(((x1 - x0) / 4).max(1)) {
                        let i = (sy * self.w + sx) * 4;
                        for c in 0..3 {
                            s[c] += self.px[i + c] as u32;
                        }
                        n += 1;
                    }
                }
                px.extend_from_slice(&[(s[0] / n) as u8, (s[1] / n) as u8, (s[2] / n) as u8, 255]);
            }
        }
        Img { w, h, px }
    }
}
