//! Puts pictures into the window.
use crate::img::Img;
use std::num::NonZeroU32;
use std::rc::Rc;
use winit::window::Window;

pub struct Surface(softbuffer::Surface<Rc<Window>, Rc<Window>>);

impl Surface {
    pub fn new(window: &Rc<Window>) -> Result<Self, String> {
        softbuffer::Context::new(window.clone()).and_then(|c| softbuffer::Surface::new(&c, window.clone())).map(Self).map_err(|e| e.to_string())
    }

    pub fn show(&mut self, window: &Window, img: &Img) {
        let size = window.inner_size();
        // Right after a change of size the picture still has the old one.
        if (img.w, img.h) != (size.width as usize, size.height as usize) {
            return;
        }
        let (Some(w), Some(h)) = (NonZeroU32::new(size.width), NonZeroU32::new(size.height)) else { return };
        if self.0.resize(w, h).is_err() {
            return;
        }
        let Ok(mut buffer) = self.0.buffer_mut() else { return };
        window.pre_present_notify();
        img.words(img.rect(), &mut buffer);
        let _ = buffer.present();
    }
}
