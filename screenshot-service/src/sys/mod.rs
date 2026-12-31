//! What differs between systems: reading the screen, finding windows, the
//! place of our own windows, permissions and opening files.
use crate::img::{Img, Rect};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

/// A display. `x` and `y` are in the units of the system: pixels on Windows,
/// points on macOS.
#[derive(Clone, Copy, Debug)]
pub struct Mon {
    pub x: f64,
    pub y: f64,
    pub w: usize,
    pub h: usize,
    pub scale: f64,
}
impl Mon {
    pub fn rect(&self) -> Rect {
        Rect::new(0, 0, self.w as i32, self.h as i32)
    }
}

/// What to do when Escape is pressed while `hold_escape` is on.
static ESCAPED: std::sync::OnceLock<Box<dyn Fn() + Send + Sync>> = std::sync::OnceLock::new();
pub fn on_escape(run: impl Fn() + Send + Sync + 'static) {
    let _ = ESCAPED.set(Box::new(run));
}
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn escaped() {
    if let Some(run) = ESCAPED.get() {
        run();
    }
}

/// What a window of ours is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    /// Covers a display and takes the keyboard.
    Overlay,
    /// Floats beside the work of the user without taking the keyboard, and
    /// stays out of screenshots.
    Float,
}

/// Rows of BGRA with padding, as systems hand them out.
#[allow(dead_code)]
fn from_bgra(data: &[u8], stride: usize, w: usize, h: usize) -> Img {
    let mut px = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        for p in data[y * stride..y * stride + w * 4].chunks_exact(4) {
            px.extend_from_slice(&[p[2], p[1], p[0], 255]);
        }
    }
    Img { w, h, px }
}
