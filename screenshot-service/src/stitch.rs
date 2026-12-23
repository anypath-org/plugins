//! Joins screenshots of a region the user scrolls into one long image
//! (openspec screenshot-plugin, long screenshots). Knows nothing of screens
//! or windows. When the position of a frame cannot be told for certain it
//! is dropped, never guessed.
use crate::img::Img;

/// Rows are compared by the mean brightness of this many columns.
const BINS: usize = 64;
type Row = [u8; BINS];
/// Two rows whose columns differ less than this on average are the same.
const SAME: u32 = 2;
/// Tallest result, so that memory and the clipboard keep up.
pub const LIMIT: usize = 30_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// Nothing moved.
    Same,
    /// This many new rows were added.
    Added(usize),
    /// Moved over content that is there already.
    Known,
    /// No certain overlap: the user should scroll back a little.
    Lost,
    /// The height limit is reached.
    Full,
}

pub struct Stitcher {
    w: usize,
    h: usize,
    limit: usize,
    /// Rows [0, end) of the scrolled content, the header of the first frame
    /// included, without the footer.
    body: Vec<u8>,
    end: usize,
    /// The bottom rows of the lowest frame: the footer and content that is
    /// not in the body yet.
    tail: Vec<u8>,
    foot: Option<Foot>,
    last: Img,
    rows: Vec<Row>,
    /// Content row at the top edge of the last frame.
    pos: i64,
    full: bool,
}

/// How many rows at the bottom may not be content.
#[derive(Clone, Copy)]
struct Foot {
    /// The fewest rows seen standing still.
    still: usize,
    /// The most rows seen not moving along with the content.
    apart: usize,
}
impl Foot {
    fn rows(&self) -> usize {
        self.still.max(self.apart)
    }
}

fn features(img: &Img) -> Vec<Row> {
    (0..img.h)
        .map(|y| {
            let row = img.row(y);
            let mut out = [0u8; BINS];
            for (b, v) in out.iter_mut().enumerate() {
                let (x0, x1) = (b * img.w / BINS, ((b + 1) * img.w / BINS).max(b * img.w / BINS + 1).min(img.w));
                let sum: u32 = row[x0 * 4..x1 * 4]
                    .chunks_exact(4)
                    .map(|p| (p[0] as u32 * 77 + p[1] as u32 * 151 + p[2] as u32 * 28) >> 8)
                    .sum();
                *v = (sum / (x1 - x0).max(1) as u32) as u8;
            }
            out
        })
        .collect()
}

/// Brightness difference of two rows over the columns in `mask`.
#[inline]
fn diff(a: &Row, b: &Row, mask: &Row) -> u32 {
    let mut s = 0u32;
    for i in 0..BINS {
        s += (a[i].abs_diff(b[i]) & mask[i]) as u32;
    }
    s
}

struct Fit {
    matched: u32,
    total: u32,
    cost: u32,
}
impl Fit {
    fn holds(&self) -> bool {
        self.total >= 6 && self.matched * 100 >= self.total * 75
    }
    fn score(&self) -> i64 {
        3 * self.matched as i64 - 2 * self.total as i64
    }
}

impl Stitcher {
    pub fn new(first: Img) -> Self {
        Self::with_limit(first, LIMIT)
    }
    pub fn with_limit(first: Img, limit: usize) -> Self {
        Self {
            w: first.w,
            h: first.h,
            limit,
            body: first.px.clone(),
            end: first.h,
            tail: Vec::new(),
            foot: None,
            rows: features(&first),
            last: first,
            pos: 0,
            full: false,
        }
    }

    pub fn height(&self) -> usize {
        self.end + self.tail.len() / (self.w * 4)
    }

    pub fn push(&mut self, frame: Img) -> Step {
        if self.full {
            return Step::Full;
        }
        if (frame.w, frame.h) != (self.w, self.h) {
            return Step::Lost;
        }
        let h = self.h;
        let rows = features(&frame);
        // Columns that stand still (a sidebar, margins) say nothing about
        // the movement. A scroll bar alone is no movement either.
        let mut mask = [0u8; BINS];
        for b in 0..BINS {
            let changed = (0..h).filter(|&y| rows[y][b].abs_diff(self.rows[y][b]) > 2).count();
            if changed > (h / 100).max(1) {
                mask[b] = 255;
            }
        }
        let columns = mask.iter().filter(|m| **m != 0).count() as u32;
        if columns < 3 {
            return Step::Same;
        }
        let tolerance = SAME * columns;
        let still = |y: &usize| diff(&rows[*y], &self.rows[*y], &mask) <= tolerance / 2;
        let head = (0..h).take_while(still).count();
        let foot = (0..h).rev().take_while(still).count();
        if head + foot >= h {
            return Step::Same;
        }
        let Some(d) = self.displacement(&rows, &mask, tolerance, head, h - foot) else {
            return Step::Lost;
        };
        if !self.confirm(&frame, &mask, d, head, h - foot) {
            return Step::Lost;
        }
        // Rows at the bottom that did not move along: a footer, also one
        // that changes a little, such as a translucent bar.
        let apart = if d > 0 { self.apart(&rows, &mask, tolerance, d as usize) } else { 0 };
        let was = self.foot;
        let now = match was {
            None => Foot { still: foot, apart },
            Some(f) => Foot { still: f.still.min(foot), apart: f.apart.max(apart) },
        };
        let bottom = h - now.rows();
        let pos = self.pos + d;
        let end = if was.is_none() { bottom } else { self.end };
        // The first row still missing must be visible below the header.
        let from = end as i64 - pos;
        let target = pos + bottom as i64;
        if target > end as i64 && from < head.min(bottom) as i64 {
            return Step::Lost;
        }
        let stride = self.w * 4;
        if was.is_none() {
            self.tail = self.body.split_off(bottom * stride);
            self.end = bottom;
        }
        self.foot = Some(now);
        self.pos = pos;
        let mut step = Step::Known;
        if target > self.end as i64 {
            let room = self.limit.saturating_sub(self.end + now.rows());
            let add = ((target - self.end as i64) as usize).min(room);
            let from = from as usize;
            self.body.extend_from_slice(&frame.px[from * stride..(from + add) * stride]);
            self.end += add;
            self.tail = frame.px[bottom * stride..].to_vec();
            step = Step::Added(add);
            if self.end + now.rows() >= self.limit {
                self.full = true;
                step = Step::Full;
            }
        }
        self.rows = rows;
        self.last = frame;
        step
    }

    /// How far the content moved up between the last frame and `rows`, if
    /// exactly one distance explains it. Only rows [top, bottom) count.
    fn displacement(&self, rows: &[Row], mask: &Row, tolerance: u32, top: usize, bottom: usize) -> Option<i64> {
        let n = bottom - top;
        let least = (n / 8).max(16);
        if n <= least {
            return None;
        }
        // Only rows that differ from the one above tell positions apart.
        let marks = |rows: &[Row]| -> Vec<bool> {
            (0..rows.len()).map(|y| y > 0 && diff(&rows[y], &rows[y - 1], mask) > tolerance / 2).collect()
        };
        let (now, before) = (marks(rows), marks(&self.rows));
        let stride = 1 + n / 1200;
        let fit = |d: i64, stride: usize| {
            let from = (top as i64).max(top as i64 - d) as usize;
            let to = (bottom as i64).min(bottom as i64 - d) as usize;
            let mut f = Fit { matched: 0, total: 0, cost: 0 };
            for y in (from..to).step_by(stride) {
                let p = (y as i64 + d) as usize;
                if !now[y] && !before[p] {
                    continue;
                }
                let c = diff(&rows[y], &self.rows[p], mask);
                f.total += 1;
                f.cost += c.min(tolerance * 8);
                f.matched += (c <= tolerance) as u32;
            }
            f
        };
        let most = (n - least) as i64;
        let fits: Vec<(i64, Fit)> = (-most..=most).filter(|d| *d != 0).map(|d| (d, fit(d, stride))).filter(|(_, f)| f.holds()).collect();
        let (mut d, best) = fits.iter().max_by_key(|(_, f)| (f.score(), std::cmp::Reverse(f.cost))).map(|(d, f)| (*d, f))?;
        // Distances next to the best one belong to it: a soft picture fits
        // when it is off by a pixel or two.
        let near = |other: i64| {
            let (a, b) = (d.min(other), d.max(other));
            fits.iter().filter(|(x, _)| *x >= a && *x <= b).count() as i64 >= b - a
        };
        if fits.iter().any(|(o, f)| f.total * 4 > best.total && !near(*o)) {
            return None;
        }
        // The exact distance: the least difference close by.
        d = (d - 3..=d + 3)
            .filter(|x| *x != 0 && x.abs() <= most)
            .min_by_key(|x| {
                let f = fit(*x, 1);
                (f.cost as u64 * 1000 / f.total.max(1) as u64, x.abs_diff(d))
            })
            .unwrap_or(d);
        Some(d)
    }

    /// Checks the pixels themselves: at most a fifth may differ, which
    /// leaves room for a highlight under the pointer or a translucent bar.
    fn confirm(&self, frame: &Img, mask: &Row, d: i64, top: usize, bottom: usize) -> bool {
        let from = (top as i64).max(top as i64 - d) as usize;
        let to = (bottom as i64).min(bottom as i64 - d) as usize;
        let (mut bad, mut all) = (0usize, 0usize);
        for y in from..to {
            let (a, b) = (frame.row(y), self.last.row((y as i64 + d) as usize));
            for (bin, m) in mask.iter().enumerate() {
                if *m == 0 {
                    continue;
                }
                for x in (bin * self.w / BINS..(bin + 1) * self.w / BINS).step_by(2) {
                    let i = x * 4;
                    all += 1;
                    bad += (0..3).any(|c| a[i + c].abs_diff(b[i + c]) > 32) as usize;
                }
            }
        }
        all > 0 && bad * 5 <= all
    }

    /// Rows at the bottom of the last frame that are missing where the
    /// content went: the footer covered other content.
    fn apart(&self, rows: &[Row], mask: &Row, tolerance: u32, d: usize) -> usize {
        let h = self.h;
        let (mut foot, mut good) = (0, 0);
        for i in 0..(h / 3).min(h - d) {
            let (p, y) = (h - 1 - i, h - 1 - i - d);
            let plain = p == 0 || y == 0 || (diff(&self.rows[p], &self.rows[p - 1], mask) <= tolerance / 2 && diff(&rows[y], &rows[y - 1], mask) <= tolerance / 2);
            if diff(&self.rows[p], &rows[y], mask) > tolerance {
                foot = i + 1;
                good = 0;
            } else if !plain {
                good += 1;
                // Real content from here on.
                if good >= 12 {
                    break;
                }
            }
        }
        foot
    }

    /// The end of the image so far, for the preview: `w` pixels wide and at
    /// most `h` high.
    pub fn preview(&self, w: usize, h: usize) -> Img {
        let rows = (h * self.w / w.max(1)).clamp(1, self.height());
        let stride = self.w * 4;
        let tail = (self.tail.len() / stride).min(rows);
        let body = rows - tail;
        let mut px = self.body[(self.end - body) * stride..].to_vec();
        px.extend_from_slice(&self.tail[self.tail.len() - tail * stride..]);
        let part = Img { w: self.w, h: rows, px };
        part.resize(w, (rows * w / self.w).clamp(1, h.max(1)))
    }

    pub fn finish(mut self) -> Img {
        let h = self.height();
        self.body.append(&mut self.tail);
        Img { w: self.w, h, px: self.body }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Rng(u64);
    impl Rng {
        fn next(&mut self, n: usize) -> usize {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((self.0 >> 33) as usize) % n
        }
    }
    fn fill(img: &mut Img, x: usize, y: usize, w: usize, h: usize, c: [u8; 3]) {
        for yy in y..(y + h).min(img.h) {
            for xx in x..(x + w).min(img.w) {
                let i = (yy * img.w + xx) * 4;
                img.px[i..i + 3].copy_from_slice(&c);
            }
        }
    }
    /// Lines of words with letters, blank gaps between paragraphs.
    fn page(w: usize, h: usize, seed: u64) -> Img {
        let mut img = Img::new(w, h, [255, 255, 255]);
        let mut r = Rng(seed);
        let mut y = 10;
        while y + 16 < h {
            let mut x = 20;
            let stop = w - 20 - r.next(w / 2);
            while x < stop {
                for _ in 0..2 + r.next(8) {
                    let (top, tall) = (r.next(5), 5 + r.next(7));
                    fill(&mut img, x, y + top, 2 + r.next(4), tall, [40, 40, 50]);
                    x += 8;
                }
                x += 8;
            }
            y += if r.next(6) == 0 { 60 } else { 22 };
        }
        img
    }
    fn paste(to: &mut Img, from: &Img, x: usize, y: usize) {
        for yy in 0..from.h {
            let i = ((y + yy) * to.w + x) * 4;
            to.px[i..i + from.w * 4].copy_from_slice(from.row(yy));
        }
    }
    /// What a window shows: a header, the page from `at`, a footer.
    fn frame(page: &Img, at: usize, h: usize, head: usize, foot: usize) -> Img {
        let mut img = Img::new(page.w, h, [255; 3]);
        paste(&mut img, &page.crop(crate::img::Rect::new(0, at as i32, page.w as i32, (h - head - foot) as i32)), 0, head);
        fill(&mut img, 0, 0, page.w, head, [30, 90, 160]);
        fill(&mut img, 40, head / 3, 120, head / 3, [255; 3]);
        fill(&mut img, 0, h - foot, page.w, foot, [230, 230, 235]);
        fill(&mut img, 60, h - foot + foot / 3, 200, foot / 3, [20; 3]);
        img
    }
    fn expected(page: &Img, to: usize, h: usize, head: usize, foot: usize) -> Img {
        let mut img = Img::new(page.w, to + h, [255; 3]);
        paste(&mut img, &frame(page, 0, h, head, foot).crop(crate::img::Rect::new(0, 0, page.w as i32, head as i32)), 0, 0);
        paste(&mut img, &page.crop(crate::img::Rect::new(0, 0, page.w as i32, (to + h - head - foot) as i32)), 0, head);
        let f = frame(page, 0, h, head, foot).crop(crate::img::Rect::new(0, (h - foot) as i32, page.w as i32, foot as i32));
        paste(&mut img, &f, 0, to + h - foot);
        img
    }
    fn run(page: &Img, stops: &[usize], h: usize, head: usize, foot: usize) -> (Img, Vec<Step>) {
        let mut s = Stitcher::new(frame(page, stops[0], h, head, foot));
        let steps = stops[1..].iter().map(|at| s.push(frame(page, *at, h, head, foot))).collect();
        (s.finish(), steps)
    }
    #[track_caller]
    fn same(a: &Img, b: &Img) {
        assert_eq!((a.w, a.h), (b.w, b.h));
        if let Some(y) = (0..a.h).find(|y| a.row(*y) != b.row(*y)) {
            panic!("row {y} differs");
        }
    }

    #[test]
    fn scrolls_down() {
        let p = page(640, 4000, 1);
        let stops = [0, 7, 90, 90, 333, 700, 1100, 1101, 1500, 1900, 2300];
        let (img, steps) = run(&p, &stops, 600, 0, 0);
        assert!(!steps.contains(&Step::Lost), "{steps:?}");
        assert_eq!(steps[2], Step::Same);
        same(&img, &expected(&p, 2300, 600, 0, 0));
    }

    #[test]
    fn many_pages_and_sizes() {
        for seed in 2..30 {
            let mut r = Rng(seed * 77);
            let (w, h) = (300 + r.next(900), 300 + r.next(600));
            let (head, foot) = ([0, 48, 64][r.next(3)], [0, 40, 56][r.next(3)]);
            let p = page(w, 5000, seed);
            let mut stops = vec![0];
            while *stops.last().unwrap() < 3000 {
                stops.push(stops.last().unwrap() + 1 + r.next((h - head - foot) / 2));
            }
            let (img, steps) = run(&p, &stops, h, head, foot);
            assert!(!steps.contains(&Step::Lost), "seed {seed}: {steps:?}");
            same(&img, &expected(&p, *stops.last().unwrap(), h, head, foot));
        }
    }

    #[test]
    fn fixed_bars_appear_once() {
        let p = page(640, 4000, 40);
        let (img, _) = run(&p, &[0, 200, 420, 650, 900], 600, 60, 50);
        same(&img, &expected(&p, 900, 600, 60, 50));
    }

    #[test]
    fn a_fixed_sidebar_and_a_scroll_bar_do_not_matter() {
        let p = page(640, 4000, 41);
        let side = page(160, 600, 99);
        let shot = |at: usize| {
            let mut f = frame(&p, at, 600, 0, 0);
            paste(&mut f, &side, 0, 0);
            fill(&mut f, 634, at / 8, 6, 60, [120; 3]);
            f
        };
        let mut s = Stitcher::new(shot(0));
        for at in [100, 300, 480, 700] {
            assert!(matches!(s.push(shot(at)), Step::Added(_)));
        }
        let img = s.finish();
        assert_eq!(img.h, 1300);
        let part = crate::img::Rect::new(160, 0, 460, 1300);
        same(&img.crop(part), &p.crop(part));
    }

    #[test]
    fn too_fast_is_lost_and_recovers() {
        let p = page(640, 5000, 42);
        let (img, steps) = run(&p, &[0, 200, 1500, 1700, 500, 800], 600, 40, 0);
        assert_eq!(steps[1], Step::Lost);
        assert_eq!(steps[2], Step::Lost);
        assert!(matches!(steps[3], Step::Added(_)), "{steps:?}");
        same(&img, &expected(&p, 800, 600, 40, 0));
    }

    #[test]
    fn scrolling_back_adds_nothing() {
        let p = page(640, 4000, 43);
        let (img, steps) = run(&p, &[0, 300, 600, 400, 150, 500, 760], 600, 50, 50);
        assert_eq!(&steps[2..5], &[Step::Known; 3]);
        same(&img, &expected(&p, 760, 600, 50, 50));
    }

    #[test]
    fn repeated_rows_are_not_guessed() {
        let mut p = Img::new(640, 4000, [255; 3]);
        for y in (0..4000).step_by(40) {
            fill(&mut p, 30, y + 10, 400, 12, [60; 3]);
        }
        let mut s = Stitcher::new(frame(&p, 0, 600, 0, 0));
        assert_eq!(s.push(frame(&p, 10, 600, 0, 0)), Step::Lost);
        assert_eq!(s.finish().h, 600);
    }

    #[test]
    fn nothing_to_hold_on_to() {
        let white = Img::new(640, 600, [255; 3]);
        let mut s = Stitcher::new(white.clone());
        assert_eq!(s.push(white), Step::Same);
        let p = page(640, 1000, 44);
        assert_eq!(s.push(frame(&p, 0, 600, 0, 0)), Step::Lost);
        assert_eq!(s.finish().h, 600);
    }

    #[test]
    fn a_highlight_under_the_pointer_is_tolerated() {
        let p = page(640, 4000, 45);
        let shot = |at: usize| {
            let mut f = frame(&p, at, 600, 0, 0);
            for i in (300 * 640 * 4..330 * 640 * 4).step_by(4) {
                f.px[i] = f.px[i].saturating_sub(50);
            }
            f
        };
        let mut s = Stitcher::new(shot(0));
        for at in [120, 260, 500] {
            assert!(matches!(s.push(shot(at)), Step::Added(_)));
        }
        assert_eq!(s.finish().h, 1100);
    }

    #[test]
    fn a_translucent_footer_is_kept_out() {
        let p = page(640, 4000, 46);
        let shot = |at: usize| {
            let mut f = frame(&p, at, 600, 0, 0);
            for i in (550 * 640 * 4..600 * 640 * 4).step_by(4) {
                for c in 0..3 {
                    f.px[i + c] = (f.px[i + c] as u32 * 30 / 100 + 60) as u8;
                }
            }
            f
        };
        let mut s = Stitcher::new(shot(0));
        for at in [130, 300, 470] {
            assert!(matches!(s.push(shot(at)), Step::Added(_)));
        }
        let img = s.finish();
        assert_eq!(img.h, 1070);
        let clean = crate::img::Rect::new(0, 0, 640, 1020);
        same(&img.crop(clean), &p.crop(clean));
    }

    #[test]
    fn stops_at_the_limit() {
        let p = page(640, 4000, 47);
        let mut s = Stitcher::with_limit(frame(&p, 0, 600, 0, 50), 1000);
        let steps: Vec<Step> = [200, 400, 600, 800].iter().map(|at| s.push(frame(&p, *at, 600, 0, 50))).collect();
        assert_eq!(steps[1..], [Step::Full, Step::Full, Step::Full]);
        same(&s.finish(), &expected(&p, 400, 600, 0, 50));
    }

    #[test]
    fn preview_shows_the_end() {
        let p = page(640, 4000, 48);
        let mut s = Stitcher::new(frame(&p, 0, 600, 0, 0));
        assert_eq!((s.preview(160, 400).w, s.preview(160, 400).h), (160, 150));
        s.push(frame(&p, 300, 600, 0, 0));
        s.push(frame(&p, 600, 600, 0, 0));
        let v = s.preview(160, 200);
        assert_eq!((v.w, v.h), (160, 200));
        same(&v, &p.crop(crate::img::Rect::new(0, 400, 640, 800)).resize(160, 200));
    }

    /// A frame has to be handled well within the time to the next one.
    #[test]
    fn keeps_up_with_a_large_region() {
        let p = page(2400, 5000, 49);
        let mut s = Stitcher::new(frame(&p, 0, 1800, 0, 0));
        let f = frame(&p, 700, 1800, 0, 0);
        let start = std::time::Instant::now();
        assert!(matches!(s.push(f), Step::Added(700)));
        assert!(start.elapsed().as_millis() < 1500, "{:?}", start.elapsed());
        eprintln!("large frame: {:?}", start.elapsed());
    }
}
