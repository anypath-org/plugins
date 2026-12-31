//! For tests on Linux: a few made-up apps; what is opened goes to a file.
use super::{App, Screen};
use crate::config::Settings;
use crate::img::Pic;
use crate::link;
use std::io::Write;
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
pub fn clicks(_: impl Fn() + 'static) {}
pub fn thread() {}
pub fn allow() {}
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

pub fn apps() -> Vec<App> {
    [("微信", "WeChat"), ("计算器", "Calculator"), ("Visual Studio Code", "Code"), ("Broken", "Broken"), ("网易云音乐", "NeteaseMusic")]
        .map(|(name, other)| App { id: other.into(), name: name.into(), other: other.into(), target: format!("/fake/{other}") })
        .into()
}
pub fn icon(target: &str, size: usize) -> Option<Pic> {
    let c = target.bytes().last()?;
    target.starts_with('/').then(|| Pic { size, px: [c, 90, 160, 255].repeat(size * size) })
}
pub fn open(target: &str) -> Result<(), String> {
    if target.ends_with("Broken") {
        return Err("未能打开，可能已被删除或移动".into());
    }
    let secret = std::env::vars().any(|(k, _)| k.starts_with("ANYPATH") || k.to_lowercase().ends_with("_proxy"));
    let file = data().ok_or("")?.join("opened.log");
    let mut f = std::fs::File::options().append(true).create(true).open(file).map_err(|e| e.to_string())?;
    writeln!(f, "{target}{}", if secret { " secret" } else { "" }).map_err(|e| e.to_string())
}

pub fn english() -> bool {
    false
}
pub fn data() -> Option<PathBuf> {
    super::above()
}
pub fn install(dir: &Path, s: &mut Settings) -> Result<(), String> {
    super::settle(dir, "quicklaunch", || link::end(dir))?;
    let icon = dir.join(format!("{}.icon", super::title(s)));
    if !s.plain && s.icon.is_none() {
        std::fs::write(&icon, "").map_err(|e| e.to_string())?;
        s.icon = Some(icon.to_string_lossy().into());
    }
    Ok(())
}
pub fn remove(dir: &Path, s: &mut Settings) -> Result<(), String> {
    let _ = std::fs::remove_file(dir.join("dock"));
    s.icon.take().map_or(Ok(()), |i| std::fs::remove_file(i).map_err(|e| e.to_string()))
}
pub fn launch(dir: &Path, _: &Settings, word: &str) -> Result<(), String> {
    super::start(&dir.join("bin/quicklaunch"), word, super::kept(&["HOME", "PATH", "DISPLAY", "XAUTHORITY", "QUICKLAUNCH_IDLE"]))
}
pub fn docked(s: &Settings) -> Option<bool> {
    let i = Path::new(s.icon.as_deref()?);
    Some(i.with_file_name("dock").exists())
}
pub fn dock(s: &Settings) -> Result<(), String> {
    let i = Path::new(s.icon.as_deref().ok_or("没有图标")?);
    std::fs::write(i.with_file_name("dock"), "").map_err(|e| e.to_string())
}
