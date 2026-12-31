//! X11, only to develop and test the interface; not released.
use super::{Mon, Role, from_bgra};
use crate::img::{Img, Rect};
use std::path::{Path, PathBuf};
use winit::dpi::{PhysicalPosition, PhysicalSize, Position, Size};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::x11::WindowAttributesExtX11;
use winit::window::{Window, WindowAttributes};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt, ImageFormat, MapState};

pub const NAME: &str = "linux";
pub fn event_loop<T: 'static>(_: &mut EventLoopBuilder<T>) {}
pub fn focus(w: &Window) {
    w.focus_window();
}
pub fn hold_escape(_: bool) {}
pub fn monitor(m: &MonitorHandle) -> Mon {
    let (p, s) = (m.position(), m.size());
    Mon { x: p.x as f64, y: p.y as f64, w: s.width as usize, h: s.height as usize, scale: m.scale_factor() }
}
pub fn place(m: &Mon, r: Rect) -> (Position, Size) {
    (
        PhysicalPosition::new(m.x as i32 + r.x, m.y as i32 + r.y).into(),
        PhysicalSize::new(r.w.max(1) as u32, r.h.max(1) as u32).into(),
    )
}
pub fn capture(m: &Mon, r: Rect) -> Result<Img, String> {
    let f = || -> Result<Img, Box<dyn std::error::Error>> {
        let (c, n) = x11rb::connect(None)?;
        let root = c.setup().roots[n].root;
        let (x, y) = (m.x as i32 + r.x, m.y as i32 + r.y);
        let i = c.get_image(ImageFormat::Z_PIXMAP, root, x as i16, y as i16, r.w as u16, r.h as u16, !0)?.reply()?;
        Ok(from_bgra(&i.data, r.w as usize * 4, r.w as usize, r.h as usize))
    };
    f().map_err(|e| e.to_string())
}
pub fn windows(m: &Mon) -> Vec<Rect> {
    let f = || -> Result<Vec<Rect>, Box<dyn std::error::Error>> {
        let (c, n) = x11rb::connect(None)?;
        let mut out = Vec::new();
        for w in c.query_tree(c.setup().roots[n].root)?.reply()?.children.into_iter().rev() {
            if c.get_window_attributes(w)?.reply()?.map_state == MapState::VIEWABLE {
                let g = c.get_geometry(w)?.reply()?;
                out.push(Rect::new(g.x as i32 - m.x as i32, g.y as i32 - m.y as i32, g.width as i32, g.height as i32));
            }
        }
        Ok(out)
    };
    f().unwrap_or_default()
}
pub fn pointer() -> (f64, f64) {
    (0.0, 0.0)
}
pub fn attributes(a: WindowAttributes, _: Role) -> WindowAttributes {
    a.with_override_redirect(true)
}
pub fn show(w: &Window, _: Role, paint: impl FnOnce()) {
    w.set_visible(true);
    paint();
}
pub fn show_page(w: &Window) {
    w.set_visible(true);
}
pub struct Front;
pub fn front() -> Front {
    Front
}
impl Front {
    pub fn restore(&self) {}
}
pub fn settle() {
    std::thread::sleep(std::time::Duration::from_millis(100));
}
/// Tests take the permission away with this file.
pub fn permitted() -> bool {
    !std::env::var_os("ANYPATH_DATA").is_some_and(|d| Path::new(&d).join("fake-denied").exists())
}
pub fn ask_permission() {}
pub fn open_permission() {
    log("permission");
}
fn log(line: &str) {
    if let Some(d) = std::env::var_os("ANYPATH_DATA") {
        let _ = std::fs::write(Path::new(&d).join("fake.log"), line);
    }
}
pub fn open(path: &Path) -> Result<(), String> {
    log(&format!("open {}", path.display()));
    Ok(())
}
pub fn reveal(path: &Path) -> Result<(), String> {
    log(&format!("reveal {}", path.display()));
    Ok(())
}
pub fn pictures() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Pictures")
}
