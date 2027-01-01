//! For tests on Linux, with the clipboard of X11 and made-up text.
use super::Screen;
use std::path::{Path, PathBuf};
use winit::dpi::{PhysicalPosition, Position};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::window::{Window, WindowAttributes};

pub fn event_loop<T: 'static>(_: &mut EventLoopBuilder<T>) {}
pub fn attributes(a: WindowAttributes) -> WindowAttributes {
    a.with_decorations(false)
}
pub fn prepare(_: &Window) {}
pub fn show(w: &Window, paint: impl FnOnce()) {
    w.set_visible(true);
    paint();
}
pub fn hide(w: &Window) {
    w.set_visible(false);
}
pub fn focused(_: &Window) -> bool {
    true
}
pub fn pointer() -> (f64, f64) {
    (0.0, 0.0)
}
pub fn screen(m: &MonitorHandle) -> Screen {
    let (p, s) = (m.position(), m.size());
    Screen { x: p.x.into(), y: p.y.into(), w: s.width.into(), h: s.height.into(), scale: m.scale_factor(), unit: m.scale_factor() }
}
pub fn position(x: f64, y: f64) -> Position {
    PhysicalPosition::new(x, y).into()
}

thread_local!(static CLIPBOARD: std::cell::RefCell<Option<arboard::Clipboard>> = const { std::cell::RefCell::new(None) });
/// The clipboard of X11 lasts as long as the one who filled it.
fn clipboard<T>(f: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>) -> Result<T, String> {
    CLIPBOARD.with_borrow_mut(|c| {
        if c.is_none() {
            *c = arboard::Clipboard::new().ok();
        }
        f(c.as_mut().ok_or("剪贴板不可用")?).map_err(|e| format!("剪贴板不可用：{e}"))
    })
}
pub fn copy_file(path: &Path) -> Result<(), String> {
    clipboard(|c| c.set().file_list(&[path]))
}
pub fn animation() -> Option<Vec<u8>> {
    None
}
pub fn files() -> Vec<PathBuf> {
    clipboard(|c| c.get().file_list()).unwrap_or_default()
}
pub fn recognise(_: &[u8]) -> Result<String, String> {
    Ok(super::tidy(&std::env::var("STICKERS_TEXT").unwrap_or_default()))
}
