//! Small floating windows: progress of a long screenshot and notices.
use crate::img::{Img, Rect};
use crate::language::say;
use crate::paint;
use crate::text::Fonts;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    Finish,
    Cancel,
    Close,
    Permission,
    Reveal,
}

pub struct Card {
    ui: f32,
    pub w: usize,
    pub h: usize,
    /// Room for the preview; none in a notice.
    room: usize,
    pub preview: Option<Img>,
    pub text: String,
    pub warn: bool,
    buttons: Vec<(Act, String)>,
    pointer: Option<(f32, f32)>,
}

const PANEL: [u8; 3] = [32, 34, 38];
const LINE: [u8; 4] = [90, 94, 100, 255];

impl Card {
    /// `text` has its final number of lines.
    pub fn new(ui: f32, w: f32, room: f32, text: &str, buttons: Vec<(Act, &'static str)>, fonts: &mut Fonts) -> Self {
        let px = |v: f32| (v * ui).round() as usize;
        let text = say(text);
        let buttons = buttons.into_iter().map(|(a, t)| (a, say(t))).collect();
        let lines = fonts.measure(&text, 13.0 * ui).1 as usize;
        let mut h = px(12.0) + lines + px(12.0) + px(32.0) + px(12.0);
        if room > 0.0 {
            h += px(room) + px(10.0);
        }
        Self { ui, w: px(w), h, room: px(room), preview: None, text, warn: false, buttons, pointer: None }
    }
    fn px(&self, v: f32) -> i32 {
        (v * self.ui).round() as i32
    }
    /// Size of the preview.
    pub fn inner(&self) -> (usize, usize) {
        (self.w - 2 * self.px(12.0) as usize, self.room)
    }
    fn places(&self) -> Vec<(Rect, Act, &str)> {
        let (pad, gap, h) = (self.px(12.0), self.px(8.0), self.px(32.0));
        let n = self.buttons.len() as i32;
        let w = (self.w as i32 - 2 * pad - (n - 1) * gap) / n.max(1);
        let y = self.h as i32 - pad - h;
        self.buttons.iter().enumerate().map(|(i, (a, t))| (Rect::new(pad + i as i32 * (w + gap), y, w, h), *a, t.as_str())).collect()
    }
    /// True when the picture changes.
    pub fn point(&mut self, p: Option<(f32, f32)>) -> bool {
        let before = self.act();
        self.pointer = p;
        before != self.act()
    }
    pub fn act(&self) -> Option<Act> {
        let p = self.pointer?;
        self.places().into_iter().find(|(r, ..)| r.contains(p.0, p.1)).map(|(_, a, _)| a)
    }
    pub fn render(&self, fonts: &mut Fonts) -> Img {
        let mut img = Img::new(self.w, self.h, PANEL);
        let all = img.rect();
        paint::frame(&mut img, all, self.px(1.0).max(1), LINE);
        let pad = self.px(12.0);
        let mut y = pad;
        if self.room > 0 {
            let (w, h) = self.inner();
            let well = Rect::new(pad, y, w as i32, h as i32);
            paint::block(&mut img, well, [18, 19, 22, 255]);
            if let Some(p) = &self.preview {
                crate::editor::blit(&mut img, p, pad, y + (h as i32 - p.h as i32).max(0));
            }
            y += h as i32 + self.px(10.0);
        }
        let color = if self.warn { [255, 196, 77] } else { [240, 242, 245] };
        fonts.draw(&mut img, &self.text, pad as f32, y as f32, 13.0 * self.ui, color);
        let last = self.buttons.len().saturating_sub(1);
        let hover = self.act();
        for (i, (r, a, t)) in self.places().into_iter().enumerate() {
            let mut c = if i == last { [0, 148, 123] } else { [58, 61, 67] };
            if hover == Some(a) {
                c = c.map(|v: u8| v.saturating_add(18));
            }
            paint::panel(&mut img, r, 6.0 * self.ui, [c[0], c[1], c[2], 255]);
            let (w, h) = fonts.measure(t, 13.0 * self.ui);
            fonts.draw(&mut img, t, r.x as f32 + (r.w as f32 - w) / 2.0, r.y as f32 + (r.h as f32 - h) / 2.0, 13.0 * self.ui, [255; 3]);
        }
        img
    }
}

/// Where a card of `w` by `h` goes: beside the region, or in its corner when
/// there is no room around it.
pub fn beside(screen: Rect, region: Rect, w: i32, h: i32, gap: i32) -> (i32, i32) {
    let y = region.y.clamp(gap.min(screen.h - h).max(0), (screen.h - h - gap).max(0));
    let x = region.x.clamp(0, (screen.w - w).max(0));
    if region.right() + gap + w <= screen.w {
        (region.right() + gap, y)
    } else if region.x - gap - w >= 0 {
        (region.x - gap - w, y)
    } else if region.bottom() + gap + h <= screen.h {
        (x, region.bottom() + gap)
    } else if region.y - gap - h >= 0 {
        (x, region.y - gap - h)
    } else {
        (screen.w - w - gap, (screen.h - h - gap).max(0))
    }
}

/// Four thin strips around the region, all outside of it.
pub fn strips(screen: Rect, r: Rect, t: i32) -> Vec<Rect> {
    [
        Rect::new(r.x - t, r.y - t, r.w + 2 * t, t),
        Rect::new(r.x - t, r.bottom(), r.w + 2 * t, t),
        Rect::new(r.x - t, r.y, t, r.h),
        Rect::new(r.right(), r.y, t, r.h),
    ]
    .iter()
    .map(|s| s.clip(&screen))
    .filter(|s| !s.is_empty())
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCREEN: Rect = Rect { x: 0, y: 0, w: 1000, h: 800 };

    #[test]
    fn a_card_stays_off_the_region_when_it_can() {
        for (region, expect_off) in [
            (Rect::new(100, 100, 400, 500), true),
            (Rect::new(500, 0, 500, 800), true),
            (Rect::new(0, 0, 1000, 400), true),
            (Rect::new(0, 400, 1000, 400), true),
            (Rect::new(0, 0, 1000, 800), false),
        ] {
            let (x, y) = beside(SCREEN, region, 200, 360, 12);
            let card = Rect::new(x, y, 200, 360);
            assert_eq!(card.clip(&SCREEN), card, "{region:?}");
            assert_eq!(card.clip(&region).is_empty(), expect_off, "{region:?}");
        }
    }

    #[test]
    fn strips_never_cover_the_region() {
        for r in [Rect::new(10, 10, 100, 100), Rect::new(0, 0, 1000, 800), Rect::new(0, 50, 300, 750)] {
            for s in strips(SCREEN, r, 2) {
                assert!(s.clip(&r).is_empty() && s.clip(&SCREEN) == s, "{s:?}");
            }
        }
        assert_eq!(strips(SCREEN, Rect::new(10, 10, 100, 100), 2).len(), 4);
        assert!(strips(SCREEN, SCREEN, 2).is_empty());
    }
}
