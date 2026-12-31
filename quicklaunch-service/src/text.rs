//! Text through the fonts of the system.
use crate::img::Img;
use std::collections::HashMap;
use cosmic_text::{Attrs, Buffer, Color, Family, FontSystem, Metrics, Shaping, SwashCache};

const LINE: f32 = 1.35;

pub struct Fonts {
    system: FontSystem,
    cache: SwashCache,
    family: String,
    fits: HashMap<(String, u32, u32), (String, f32)>,
}

impl Default for Fonts {
    fn default() -> Self {
        Self::new()
    }
}

impl Fonts {
    /// Reads the list of installed fonts, which takes a moment.
    pub fn new() -> Self {
        let mut db = cosmic_text::fontdb::Database::new();
        db.load_system_fonts();
        // The first of these that is installed; fallback finds the rest.
        let family = ["Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Noto Sans CJK SC"]
            .into_iter()
            .find(|name| {
                let families = [Family::Name(name)];
                db.query(&cosmic_text::fontdb::Query { families: &families, ..Default::default() }).is_some()
            })
            .unwrap_or("sans-serif")
            .to_string();
        // Han characters in their Chinese shapes.
        Self { system: FontSystem::new_with_locale_and_db("zh-CN".into(), db), cache: SwashCache::new(), family, fits: HashMap::new() }
    }

    fn layout(&mut self, text: &str, size: f32) -> Buffer {
        let mut b = Buffer::new_empty(Metrics::new(size, (size * LINE).round().max(1.0)));
        b.set_size(None, None);
        let family = self.family.clone();
        b.set_text(text, &Attrs::new().family(Family::Name(&family)), Shaping::Advanced, None);
        b.shape_until_scroll(&mut self.system, false);
        b
    }

    pub fn width(&mut self, text: &str, size: f32) -> f32 {
        self.layout(text, size).layout_runs().map(|r| r.line_w).fold(0.0, f32::max)
    }

    /// The text cut to `room` pixels, with an ellipsis when it is longer.
    pub fn fit(&mut self, text: &str, size: f32, room: f32) -> (String, f32) {
        let key = (text.to_string(), size as u32, room as u32);
        if let Some(f) = self.fits.get(&key) {
            return f.clone();
        }
        let mut out = (text.to_string(), self.width(text, size));
        if out.1 > room {
            let chars: Vec<char> = text.chars().collect();
            let (mut low, mut high) = (0, chars.len());
            while low < high {
                let mid = (low + high).div_ceil(2);
                let s = chars[..mid].iter().collect::<String>().trim_end().to_string() + "…";
                let w = self.width(&s, size);
                if w <= room {
                    low = mid;
                    out = (s, w);
                } else {
                    high = mid - 1;
                }
            }
            if low == 0 {
                out = ("…".into(), self.width("…", size));
            }
        }
        self.fits.insert(key, out.clone());
        out
    }

    pub fn draw(&mut self, img: &mut Img, text: &str, x: f32, y: f32, size: f32, color: [u8; 3]) {
        let mut buffer = self.layout(text, size);
        let (left, top) = (x.round() as i32, y.round() as i32);
        let (w, h) = (img.w as i32, img.h as i32);
        let ink = Color::rgb(color[0], color[1], color[2]);
        buffer.draw(&mut self.system, &mut self.cache, ink, |gx, gy, gw, gh, c| {
            let a = c.a() as u32;
            if a == 0 {
                return;
            }
            for py in (top + gy).max(0)..(top + gy + gh as i32).min(h) {
                for px in (left + gx).max(0)..(left + gx + gw as i32).min(w) {
                    let i = (py * w + px) as usize * 4;
                    for (k, v) in [c.r(), c.g(), c.b()].into_iter().enumerate() {
                        img.px[i + k] = ((v as u32 * a + img.px[i + k] as u32 * (255 - a) + 127) / 255) as u8;
                    }
                }
            }
        });
    }
}
