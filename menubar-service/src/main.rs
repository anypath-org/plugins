//! The program of the official native plugin 菜单栏
//! (org.anypath.business.menubar): puts menu bar icons away with the
//! switches of System Settings › Menu Bar. Needs and trade-offs:
//! openspec/changes/menubar-plugin in the main repository.
//!
//! The AnyPath device program starts it with ANYPATH_DATA, ANYPATH_LISTEN
//! and ANYPATH_TOKEN and stops it with SIGINT; it then gives every icon back.
//! `menubar licenses` prints the licenses of the software it contains.
mod core;
mod http;
mod list;
mod sys;

use crate::core::{Core, DELAYS, Rule, Settings};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

pub struct Service {
    core: Mutex<Core<sys::Prefs>>,
    /// Counts the changes; a timer started before the last one does nothing.
    turn: AtomicU64,
    /// Names and icons of apps, which take a moment to look up.
    looks: Mutex<HashMap<String, Option<sys::Look>>>,
}
static SERVICE: OnceLock<Service> = OnceLock::new();
pub fn service() -> &'static Service {
    SERVICE.get().expect("set at the start")
}

impl Service {
    fn core(&self) -> MutexGuard<'_, Core<sys::Prefs>> {
        self.core.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Shows the state on the arrow and folds again after a while.
    fn settle(&'static self, core: &Core<sys::Prefs>) {
        let turn = self.turn.fetch_add(1, Ordering::SeqCst) + 1;
        sys::arrow(core.folded);
        let seconds = core.settings.seconds;
        if core.folded || seconds == 0 {
            return;
        }
        std::thread::spawn(move || {
            // Some programs keep an unseen window on the level of menus.
            let before = sys::menus();
            std::thread::sleep(Duration::from_secs(seconds.into()));
            loop {
                if self.turn.load(Ordering::SeqCst) != turn {
                    return;
                }
                if !sys::pointed() && sys::menus().iter().all(|m| before.contains(m)) {
                    break;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            let mut core = self.core();
            if self.turn.load(Ordering::SeqCst) == turn {
                self.report(core.fold(true));
                self.settle(&core);
            }
        });
    }
    fn report(&self, r: Result<(), String>) {
        if let Err(e) = r {
            eprintln!("{e}");
        }
    }

    pub fn toggle(&'static self) -> Result<(), String> {
        let folded = !self.core().folded;
        self.fold(folded)
    }
    pub fn fold(&'static self, folded: bool) -> Result<(), String> {
        let mut core = self.core();
        let r = core.fold(folded);
        self.settle(&core);
        r
    }

    pub fn change(&'static self, body: &Value) -> Result<(), String> {
        let mut core = self.core();
        let mut next: Settings = core.settings.clone();
        if let Some(id) = body["id"].as_str() {
            match body["rule"].as_str() {
                Some("show") => next.rules.remove(id),
                Some("fold") => next.rules.insert(id.into(), Rule::Fold),
                Some("hide") => next.rules.insert(id.into(), Rule::Hide),
                _ => return Err("请求无效".into()),
            };
        }
        if let Some(n) = body["seconds"].as_u64() {
            next.seconds = *DELAYS.iter().find(|d| u64::from(**d) == n).ok_or("请求无效")?;
        }
        let r = core.change(next);
        self.settle(&core);
        r
    }

    /// Asks for access in the background: the system's questions wait for
    /// the user, the page for an answer.
    pub fn permit(&'static self) {
        std::thread::spawn(|| {
            if sys::grant() {
                let mut core = self.core();
                let r = core.apply();
                self.report(r);
                self.settle(&core);
            }
        });
    }

    pub fn state(&self) -> Value {
        let core = self.core();
        let head = json!({ "permitted": core.permitted(), "folded": core.folded, "seconds": core.settings.seconds, "apps": [] });
        let apps = if core.permitted() { core.apps() } else { Ok(vec![]) };
        drop(core);
        let apps = match apps {
            Ok(a) => a,
            Err(e) => {
                let mut head = head;
                head["error"] = e.into();
                return head;
            }
        };
        let running = sys::running();
        let mut looks = self.looks.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<(bool, String, Value)> = Vec::new();
        for a in apps {
            // Apps that are gone stay in the system's list.
            let Some(look) = looks.entry(a.id.clone()).or_insert_with(|| sys::look(&a.id)) else { continue };
            let run = running.contains(&a.id);
            let rule = a.rule.map_or("show", |r| if r == Rule::Fold { "fold" } else { "hide" });
            out.push((!run, look.name.to_lowercase(), json!({ "id": a.id, "name": look.name, "icon": look.icon, "running": run, "rule": rule, "off": a.off })));
        }
        // An app installed later is looked up again.
        looks.retain(|_, l| l.is_some());
        out.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
        let mut head = head;
        head["apps"] = out.into_iter().map(|a| a.2).collect();
        head
    }

    /// Gives every icon back and ends the program.
    fn quit(&self) -> ! {
        let r = self.core().restore();
        self.report(r);
        std::process::exit(0)
    }
}

fn fail(text: &str) -> ! {
    eprintln!("{text}");
    std::process::exit(1)
}

/// The signals to stop, taken by a thread of their own.
fn signals() -> libc::sigset_t {
    unsafe {
        let mut set = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for s in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
            libc::sigaddset(&mut set, s);
        }
        // Before any other thread starts, which inherit it.
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    }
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
    let parent = unsafe { libc::getppid() };
    let set = signals();
    let listen = std::env::var("ANYPATH_LISTEN").unwrap_or_else(|_| "127.0.0.1:0".into());
    let server = tiny_http::Server::http(&listen).unwrap_or_else(|e| fail(&e.to_string()));
    let data = Path::new(&data);
    let core = Core::open(sys::Prefs::open(data), data);
    let _ = SERVICE.set(Service { core: Mutex::new(core), turn: AtomicU64::new(0), looks: Mutex::default() });
    println!("{}", server.server_addr());
    let _ = std::io::stdout().flush();
    std::thread::spawn(move || {
        let mut signal = 0;
        unsafe { libc::sigwait(&set, &mut signal) };
        service().quit()
    });
    // The device program may end without stopping this one.
    std::thread::spawn(move || {
        while unsafe { libc::getppid() } == parent {
            std::thread::sleep(Duration::from_secs(3));
        }
        service().quit()
    });
    std::thread::spawn(move || http::serve(server, token));
    std::thread::spawn(|| {
        let mut core = service().core();
        if core.permitted() {
            let r = core.apply();
            service().report(r);
        }
        service().settle(&core);
    });
    sys::run()
}
