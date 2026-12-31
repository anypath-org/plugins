//! A stand-in for macOS: list.plist in the data directory is the system's
//! list, and access is given by asking.
use super::Look;
use crate::core::{OWN, Port};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static FILE: OnceLock<PathBuf> = OnceLock::new();
const APPS: [(&str, &str); 4] = [("com.example.chat", "Chat"), ("com.example.music", "音乐盒"), ("com.example.vpn", "VPN"), ("com.example.idle", "Idle")];

pub struct Prefs;
impl Prefs {
    pub fn open(data: &Path) -> Self {
        let _ = FILE.set(data.join("list.plist"));
        Self
    }
}
impl Port for Prefs {
    fn read(&self) -> Option<Vec<u8>> {
        std::fs::read(FILE.get()?).ok()
    }
    fn write(&self, bytes: &[u8]) {
        if let Some(f) = FILE.get() {
            let _ = std::fs::write(f, bytes);
        }
    }
}
pub fn grant() -> bool {
    let mut apps: Vec<(&str, bool)> = APPS.iter().map(|(id, _)| (*id, *id != "com.example.vpn")).collect();
    apps.extend([(OWN, true), ("com.example.gone", true)]);
    Prefs.write(&crate::list::sample(&apps));
    true
}
pub fn language(_: &str) {}
pub fn arrow(_: bool) {}
pub fn pointed() -> bool {
    false
}
pub fn menus() -> Vec<i64> {
    vec![]
}
pub fn running() -> Vec<String> {
    APPS[..3].iter().map(|a| a.0.into()).collect()
}
pub fn look(id: &str) -> Option<Look> {
    APPS.iter().find(|a| a.0 == id).map(|a| Look { name: a.1.into(), icon: String::new() })
}
pub fn run() -> ! {
    loop {
        std::thread::park();
    }
}
