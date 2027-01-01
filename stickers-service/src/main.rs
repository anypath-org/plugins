//! The program of the official native plugin 表情包
//! (org.anypath.business.stickers): keeps the user's pictures on this
//! machine, and finds and copies them from a small window. Needs and
//! trade-offs: openspec/changes/stickers-plugin in the main repository.
//!
//! The AnyPath device program starts it with ANYPATH_DATA, ANYPATH_LISTEN
//! and ANYPATH_TOKEN. It serves /local/ to the plugin's page on this machine
//! and takes the plugin's hotkey there; it publishes nothing to others.
//! `stickers licenses` prints the licenses of the software it contains.
#![cfg_attr(windows, windows_subsystem = "windows")]
mod clipboard;
mod http;
mod img;
mod language;
mod library;
mod paint;
mod pictures;
mod search;
mod surface;
mod sys;
mod text;
mod view;
mod window;
mod work;

use std::io::Write;
use std::path::Path;

pub fn fail(text: &str) -> ! {
    eprintln!("{text}");
    std::process::exit(1)
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("licenses") {
        let _ = std::io::stdout().write_all(include_bytes!("../licenses.txt"));
        return;
    }
    let data = std::env::var("ANYPATH_DATA").unwrap_or_default();
    let token = std::env::var("ANYPATH_TOKEN").unwrap_or_default();
    if !Path::new(&data).is_absolute() || token.is_empty() {
        fail("请通过 AnyPath 运行");
    }
    #[cfg(unix)]
    watch();
    let library = library::Library::open(Path::new(&data)).unwrap_or_else(|e| fail(&e));
    let listen = std::env::var("ANYPATH_LISTEN").unwrap_or_else(|_| "127.0.0.1:0".into());
    let server = tiny_http::Server::http(&listen).unwrap_or_else(|e| fail(&e.to_string()));
    println!("{}", server.server_addr());
    let _ = std::io::stdout().flush();
    window::run(library, server, token);
}

/// Ends with the device program. On Windows that ends its programs itself.
#[cfg(unix)]
fn watch() {
    let parent = unsafe { libc::getppid() };
    std::thread::spawn(move || {
        while unsafe { libc::getppid() } == parent {
            std::thread::sleep(std::time::Duration::from_secs(3));
        }
        std::process::exit(0)
    });
}
