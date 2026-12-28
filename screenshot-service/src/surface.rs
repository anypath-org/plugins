//! Puts pictures into windows.
use crate::img::{Img, Rect};
use std::num::NonZeroU32;
use std::rc::Rc;
use winit::window::Window;

type Soft = softbuffer::Surface<Rc<Window>, Rc<Window>>;

pub enum Surface {
    Plain(Soft),
    #[cfg(target_os = "macos")]
    Tiles(crate::sys::Tiles),
}

impl Surface {
    /// `screen` is a window as large as a display that never changes its size.
    pub fn new(window: &Rc<Window>, screen: bool) -> Result<Self, String> {
        #[cfg(target_os = "macos")]
        if screen && let Some(t) = crate::sys::Tiles::new(window) {
            return Ok(Self::Tiles(t));
        }
        let _ = screen;
        softbuffer::Context::new(window.clone())
            .and_then(|c| Soft::new(&c, window.clone()))
            .map(Self::Plain)
            .map_err(|e| format!("未能打开截图窗口：{e}"))
    }

    /// Shows `img`, of which `changed` is new since the last time.
    pub fn show(&mut self, window: &Window, img: &Img, changed: &[Rect]) {
        let s = match self {
            #[cfg(target_os = "macos")]
            Self::Tiles(t) => return t.show(img, changed),
            Self::Plain(s) => s,
        };
        let size = window.inner_size();
        let (Some(w), Some(h)) = (NonZeroU32::new(size.width), NonZeroU32::new(size.height)) else { return };
        if s.resize(w, h).is_err() {
            return;
        }
        let Ok(mut buffer) = s.buffer_mut() else { return };
        window.pre_present_notify();
        // Right after a change of size the picture still has the old one.
        if (img.w, img.h) != (size.width as usize, size.height as usize) {
            let n = img.w.min(size.width as usize);
            for y in 0..img.h.min(size.height as usize) {
                let row = Img { w: n, h: 1, px: img.row(y)[..n * 4].to_vec() };
                row.words(row.rect(), &mut buffer[y * size.width as usize..][..n]);
            }
            let _ = buffer.present();
        } else if buffer.age() == 1 && !changed.is_empty() {
            let mut damage = Vec::new();
            for r in changed {
                img.words(*r, &mut buffer);
                if let (Some(width), Some(height)) = (NonZeroU32::new(r.w as u32), NonZeroU32::new(r.h as u32)) {
                    damage.push(softbuffer::Rect { x: r.x as u32, y: r.y as u32, width, height });
                }
            }
            let _ = buffer.present_with_damage(&damage);
        } else {
            // The first time, or the system lost what the window showed.
            img.words(img.rect(), &mut buffer);
            let _ = buffer.present();
        }
    }
}
