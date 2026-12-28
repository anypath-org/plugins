//! The program of the official native plugin 截图
//! (org.anypath.business.screenshot): takes screenshots, long ones too, and
//! draws on them. Needs and trade-offs: openspec/changes/screenshot-plugin in
//! the main repository.
//!
//! The AnyPath device program starts it with ANYPATH_DATA, ANYPATH_LISTEN
//! and ANYPATH_TOKEN. It serves /local/ to the plugin's view on this machine
//! and takes the plugin's hotkeys there; it publishes nothing to others.
//! `screenshot licenses` prints the licenses of the software it contains.
#![cfg_attr(windows, windows_subsystem = "windows")]
mod annotate;
mod app;
mod card;
mod editor;
mod http;
mod img;
mod language;
mod paint;
mod stitch;
mod store;
mod surface;
mod sys;
mod text;

use std::io::Write;
use std::path::Path;

/// An action to go on with after starting anew.
const RESUME: &str = "ANYPATH_RESUME";

fn fail(text: &str) -> ! {
    eprintln!("{text}");
    std::process::exit(1)
}

fn main() {
    #[cfg(target_os = "macos")]
    if std::env::args().nth(1).as_deref() == Some(sys::CHECK) {
        std::process::exit(!sys::preflight() as i32);
    }
    if std::env::args().nth(1).as_deref() == Some("licenses") {
        let _ = std::io::stdout().write_all(include_bytes!("../licenses.txt"));
        return;
    }
    language::hear(&std::env::var(language::VARIABLE).unwrap_or_default());
    let data = std::env::var("ANYPATH_DATA").unwrap_or_default();
    let token = std::env::var("ANYPATH_TOKEN").unwrap_or_default();
    if !Path::new(&data).is_absolute() || token.is_empty() {
        fail("请通过 AnyPath 运行");
    }
    let listen = std::env::var("ANYPATH_LISTEN").unwrap_or_else(|_| "127.0.0.1:0".into());
    let server = tiny_http::Server::http(&listen).unwrap_or_else(|e| fail(&e.to_string()));
    let address = server.server_addr().to_string();
    let _ = ADDRESS.set(address.clone());
    println!("{address}");
    let _ = std::io::stdout().flush();
    let resume = std::env::var(RESUME).ok();
    app::run(Path::new(&data), resume, move |proxy| http::serve(server, token, proxy));
}

static ADDRESS: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Starts this program anew in the same process: macOS tells a permission
/// only to a program started after it was given. AnyPath keeps the address
/// it was told, so the new one listens there again.
#[cfg(target_os = "macos")]
pub fn restart() {
    use std::os::unix::process::CommandExt;
    let (Ok(exe), Some(address)) = (std::env::current_exe(), ADDRESS.get()) else { return };
    let mut c = std::process::Command::new(exe);
    c.env("ANYPATH_LISTEN", address).env(language::VARIABLE, language::code());
    match app::asked() {
        Some(action) => c.env(RESUME, action),
        None => c.env_remove(RESUME),
    };
    eprintln!("{}", c.exec());
}
