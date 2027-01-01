//! For tests on Linux: a few made-up apps; what is opened goes to a file.
use super::{App, Screen};
use crate::apps::{Done, How, Installed, Removal};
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
        .map(|(name, other)| App { id: other.into(), name: name.into(), other: other.into(), target: format!("/fake/{other}"), removal: None })
        .into_iter()
        .filter(|a| !gone(&a.id))
        .map(|a| App { removal: installed().iter().find(|i| i.id == a.id).and_then(Removal::of), ..a })
        .collect()
}
/// The service has the directory from outside, the window from its place.
fn place() -> PathBuf {
    std::env::var("ANYPATH_DATA").ok().map(PathBuf::from).or_else(data).unwrap_or_default()
}
fn gone(id: &str) -> bool {
    std::fs::read_to_string(place().join("removed")).is_ok_and(|t| t.lines().any(|l| l == id))
}
pub fn installed() -> Vec<Installed> {
    let app = |id: &str, name: &str, version: &str, size: Option<u64>, how: Option<How>| Installed {
        id: id.into(),
        name: name.into(),
        version: version.into(),
        publisher: if id == "WeChat" { "腾讯".into() } else { String::new() }, // 原文
        date: Some(1_780_000_000_000 + size.unwrap_or(0)),
        used: None,
        size,
        how,
        icon: format!("/fake/{id}"),
        folder: size.is_none().then(|| place().join("bin")),
    };
    [
        app("WeChat", "微信", "4.1", Some(900 << 20), Some(How::Trash)), // 原文
        app("Code", "Microsoft Visual Studio Code", "1.120", Some(400 << 20), Some(How::Program)),
        app("Pages", "Pages", "15.1", Some(300 << 20), Some(How::Finder)),
        app("Broken", "Broken", "", None, Some(How::Store)),
        app("AnyPath", "AnyPath", "1.0.13", Some(50 << 20), None),
    ]
    .into_iter()
    .filter(|i| !gone(&i.id))
    .collect()
}
pub fn uninstall(id: &str) -> Result<Done, String> {
    std::thread::sleep(std::time::Duration::from_millis(200));
    match id {
        "Broken" => Err(format!("未能卸载：{}", "拒绝访问")), // 原文
        "Code" | "Pages" => Ok(Done::Started),
        _ => std::fs::File::options().append(true).create(true).open(place().join("removed")).and_then(|mut f| writeln!(f, "{id}")).map(|()| Done::Removed).map_err(|e| e.to_string()),
    }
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
