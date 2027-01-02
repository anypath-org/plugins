//! The program of the official native plugin 启动器
//! (org.anypath.business.quicklaunch): a small window that finds and opens
//! apps, with an icon of its own. Needs and trade-offs:
//! openspec/changes/quicklaunch-plugin in the main repository.
//!
//! The AnyPath device program starts it with ANYPATH_DATA, ANYPATH_LISTEN
//! and ANYPATH_TOKEN; it then serves the plugin's page and hotkey and keeps
//! the icon in place. Started in any other way, from a copy of itself at a
//! fixed place, it is the window.
//! `quicklaunch licenses` prints the licenses of the software it contains.
#![cfg_attr(windows, windows_subsystem = "windows")]
mod apps;
mod art;
mod calc;
mod config;
mod img;
mod language;
mod link;
mod paint;
mod search;
mod service;
mod surface;
mod sys;
mod text;
mod view;
mod window;

use std::io::Write;
use std::path::Path;
use std::time::{Duration, Instant};

pub fn fail(text: &str) -> ! {
    eprintln!("{text}");
    std::process::exit(1)
}

fn main() {
    let word = std::env::args().nth(1).unwrap_or_default();
    if word == "licenses" {
        let _ = std::io::stdout().write_all(include_bytes!("../licenses.txt"));
        return;
    }
    if let Ok(token) = std::env::var("ANYPATH_TOKEN") {
        let data = std::env::var("ANYPATH_DATA").unwrap_or_default();
        if !Path::new(&data).is_absolute() || token.is_empty() {
            fail("请通过 AnyPath 运行");
        }
        return service::run(Path::new(&data), token);
    }
    let Some(dir) = sys::data() else { fail("请通过 AnyPath 运行") };
    // quiet: get ready but stay hidden. show: from the hotkey or the page.
    // Otherwise the user clicked the icon.
    let ask = match word.as_str() {
        "quiet" => "ready",
        "show" => "show",
        _ => "click",
    };
    let end = Instant::now() + Duration::from_secs(4);
    let _held = loop {
        if let Some(l) = link::take(&dir, link::WINDOW, Duration::ZERO) {
            break l;
        }
        // The one that runs may show itself in front in our place.
        sys::allow();
        if link::ask(&dir, ask) || Instant::now() > end {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    window::run(&dir, word != "quiet");
}
