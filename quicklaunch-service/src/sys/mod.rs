//! What differs between systems.
use crate::apps::Removal;
use crate::config::Settings;
#[cfg(not(target_os = "macos"))]
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(any(target_os = "macos", test))]
mod dock;
#[cfg(not(any(windows, target_os = "macos")))]
mod fake;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;
#[cfg(not(any(windows, target_os = "macos")))]
pub use fake::*;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(windows)]
pub use windows::*;

/// Something installed that can be opened.
pub struct App {
    pub id: String,
    pub name: String,
    /// The name of its file, which may be in another language.
    pub other: String,
    pub target: String,
    /// What goes when it is uninstalled.
    pub removal: Option<Removal>,
}

/// A display in the units that windows are placed in.
pub struct Screen {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// Pixels for each point of the design, and these units for each.
    pub scale: f64,
    pub unit: f64,
}

/// The name of the icon.
pub fn title(s: &Settings) -> &'static str {
    if s.english { "Launcher" } else { "启动器" } // 原文
}

/// Copies this program to `bin/` of the data directory, where the icon
/// finds it after every update. `stop` ends the window that runs from there.
#[cfg(not(target_os = "macos"))]
fn settle(dir: &Path, name: &str, stop: impl Fn()) -> Result<PathBuf, String> {
    let text = |e: std::io::Error| format!("无法安装启动器：{e}");
    let (bin, me) = (dir.join("bin"), std::env::current_exe().map_err(text)?);
    let to = bin.join(name);
    let new = std::fs::read(me).map_err(text)?;
    if std::fs::read(&to).is_ok_and(|old| old == new) {
        return Ok(to);
    }
    stop();
    std::fs::create_dir_all(&bin).map_err(text)?;
    let part = bin.join("new");
    std::fs::write(&part, new).map_err(text)?;
    #[cfg(unix)]
    std::fs::set_permissions(&part, std::os::unix::fs::PermissionsExt::from_mode(0o755)).map_err(text)?;
    // A program that still runs can be renamed but not replaced.
    for i in 0..10 {
        let _ = std::fs::remove_file(bin.join(format!("old{i}")));
    }
    if to.exists()
        && let Some(i) = (0..10).find(|i| !bin.join(format!("old{i}")).exists())
    {
        std::fs::rename(&to, bin.join(format!("old{i}"))).map_err(text)?;
    }
    std::fs::rename(part, &to).map_err(text)?;
    Ok(to)
}
/// The data directory, seen from the program in its `bin/`.
#[cfg(not(target_os = "macos"))]
fn above() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.parent()?.to_path_buf();
    dir.join(crate::config::SETTINGS).exists().then_some(dir)
}

/// Starts the window without anything from this program's surroundings: it
/// holds secrets of the plugin and a proxy, which opened apps would inherit.
#[cfg(not(target_os = "macos"))]
fn start(program: &Path, word: &str, clean: Vec<(String, String)>) -> Result<(), String> {
    use std::process::Stdio;
    let mut child = Command::new(program)
        .arg(word)
        .env_clear()
        .envs(clean)
        .current_dir(crate::link::home())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法打开启动器：{e}"))?;
    // Takes note of its end, so that no dead entry stays.
    std::thread::spawn(move || child.wait());
    Ok(())
}
#[cfg(unix)]
fn kept(names: &[&str]) -> Vec<(String, String)> {
    names.iter().filter_map(|n| Some((n.to_string(), std::env::var(n).ok()?))).collect()
}
#[cfg(target_os = "macos")]
fn quiet(program: &str, args: &[&std::ffi::OsStr], clean: &[&str]) -> std::io::Result<std::process::Output> {
    Command::new(program).args(args).env_clear().envs(kept(clean)).output()
}
