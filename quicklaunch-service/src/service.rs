//! What the device program starts: the plugin's page on this machine under
//! /local/, its hotkey, and the program and icon at their fixed places.
//! Every request carries the token the device program gave this run.
use crate::apps::{How, Installed, Sizes, measure};
use crate::config::{Item, SETTINGS, Settings, check, load, save};
use crate::{art, link, sys};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tiny_http::{Header, Method, Request, Response, Server};

struct Service {
    dir: PathBuf,
    settings: Mutex<Settings>,
    /// Why the program could not be put in its place.
    error: Mutex<Option<String>>,
    sizes: Mutex<Sizes>,
}

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |s, (x, y)| s | (x ^ y)) == 0
}

/// The signals to stop, taken by a thread of their own.
#[cfg(unix)]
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
/// Ends with the device program, in which case the window ends too. On
/// Windows this program is simply killed, which the window notices.
#[cfg(unix)]
fn watch(dir: &Path, set: libc::sigset_t) {
    let quit = |dir: &Path| {
        link::ask(dir, "quit");
        std::process::exit(0)
    };
    let one = dir.to_path_buf();
    std::thread::spawn(move || {
        let mut signal = 0;
        unsafe { libc::sigwait(&set, &mut signal) };
        quit(&one)
    });
    let (two, parent) = (dir.to_path_buf(), unsafe { libc::getppid() });
    std::thread::spawn(move || {
        while unsafe { libc::getppid() } == parent {
            std::thread::sleep(Duration::from_secs(3));
        }
        quit(&two)
    });
}

pub fn run(dir: &Path, token: String) {
    #[cfg(unix)]
    watch(dir, signals());
    let listen = std::env::var("ANYPATH_LISTEN").unwrap_or_else(|_| "127.0.0.1:0".into());
    let server = Server::http(&listen).unwrap_or_else(|e| crate::fail(&e.to_string()));
    println!("{}", server.server_addr());
    let _ = std::io::stdout().flush();
    // The one before may be ending still.
    let _held = link::take(dir, link::SERVICE, Duration::from_secs(5));
    let settings = if dir.join(SETTINGS).exists() { load(dir, SETTINGS) } else { Settings { english: sys::english(), ..Default::default() } };
    let service = Arc::new(Service { dir: dir.into(), settings: Mutex::new(settings), error: Mutex::default(), sizes: Mutex::default() });
    let first = service.clone();
    std::thread::spawn(move || {
        sys::thread();
        let mut s = first.settings();
        first.install(&mut s);
        first.ready(&s);
    });
    sys::thread();
    for mut r in server.incoming_requests() {
        let header = |name: &'static str| r.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string());
        let (status, body) = if !header("X-AnyPath-Token").is_some_and(|g| same(&g, &token)) {
            (401, json!({ "error": "凭据无效" }))
        } else {
            if let Some(l) = header("Accept-Language").filter(|l| l.starts_with("en") || l.starts_with("zh")) {
                service.hear(l.starts_with("en"));
            }
            if r.url().starts_with("/local/apps") {
                // Reading them all takes a while, which must not hold up the
                // hotkey.
                let s = service.clone();
                std::thread::spawn(move || {
                    sys::thread();
                    let (status, body) = s.manage(&mut r).map_or_else(|(status, e)| (status, json!({ "error": e })), |v| (200, v));
                    reply(r, status, &body);
                });
                continue;
            }
            match service.answer(&mut r) {
                Ok(()) => (200, service.state()),
                Err((status, e)) => (status, json!({ "error": e })),
            }
        };
        reply(r, status, &body);
    }
}
fn reply(r: Request, status: u16, body: &Value) {
    let kind = Header::from_bytes("Content-Type", "application/json").expect("a valid header");
    let _ = r.respond(Response::from_string(body.to_string()).with_status_code(status).with_header(kind));
}
fn read(r: &mut Request) -> Result<Value, (u16, String)> {
    let bad = |_| (400, "请求无效".to_string());
    let mut text = String::new();
    Read::take(r.as_reader(), 1 << 16).read_to_string(&mut text).map_err(bad)?;
    if text.is_empty() { Ok(Value::Null) } else { serde_json::from_str(&text).map_err(|_| (400, "请求无效".to_string())) }
}

impl Service {
    /// Waits for the program to be put in its place at the start.
    fn settings(&self) -> MutexGuard<'_, Settings> {
        self.settings.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn install(&self, s: &mut Settings) {
        // The window finds its data by this file.
        let r = save(&self.dir, SETTINGS, s).and_then(|()| sys::install(&self.dir, s)).and_then(|()| save(&self.dir, SETTINGS, s));
        if let Err(e) = &r {
            eprintln!("{e}");
        }
        *self.error.lock().unwrap_or_else(|e| e.into_inner()) = r.err();
    }
    /// Has a window waiting in memory, so that it opens at once.
    fn ready(&self, s: &Settings) {
        if !link::alive(&self.dir, link::WINDOW)
            && let Err(e) = sys::launch(&self.dir, s, "quiet")
        {
            eprintln!("{e}");
        }
    }
    /// Keeps a change and has the window take it up.
    fn keep(&self, s: &mut Settings, next: Settings) -> Result<(), String> {
        save(&self.dir, SETTINGS, &next)?;
        *s = next;
        link::ask(&self.dir, "settings");
        Ok(())
    }
    /// The window follows the language of the interface.
    fn hear(&self, english: bool) {
        let mut s = self.settings();
        if s.english != english {
            let next = Settings { english, ..s.clone() };
            if let Err(e) = self.keep(&mut s, next) {
                eprintln!("{e}");
            }
        }
    }
    fn window(&self, what: &str) -> Result<(), String> {
        let s = self.settings();
        if link::ask(&self.dir, what) { Ok(()) } else { sys::launch(&self.dir, &s, "show") }
    }

    fn state(&self) -> Value {
        let s = self.settings();
        let error = self.error.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let icon = s.icon.as_ref().filter(|i| Path::new(i).exists());
        // It keeps the name it was given, whatever language came later.
        let arts: Vec<_> = art::ALL.iter().map(|a| json!({ "id": a.id, "picture": format!("data:image/svg+xml;base64,{}", STANDARD.encode(a.svg)) })).collect();
        let name = icon.and_then(|i| Path::new(i).file_stem()).map(|n| n.to_string_lossy());
        json!({ "error": error, "icon": icon, "name": name, "docked": icon.and(sys::docked(&s)), "items": s.items, "art": art::of(&s).id, "arts": arts })
    }

    fn item(&self, body: Value) -> Result<(), String> {
        let mut item = check(serde_json::from_value::<Item>(body).map_err(|_| "请求无效")?)?;
        let mut s = self.settings();
        let mut next = s.clone();
        if let Some(o) = next.items.iter().find(|o| o.id != item.id && !item.alias.is_empty() && o.alias.to_lowercase() == item.alias.to_lowercase()) {
            return Err(format!("短名已用于「{}」", o.name));
        }
        if item.id.is_empty() {
            if next.items.len() >= 200 {
                return Err("最多 200 个条目".into());
            }
            let last = next.items.iter().filter_map(|o| o.id.parse::<u64>().ok()).max().unwrap_or(0);
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
            item.id = now.max(last + 1).to_string();
            next.items.push(item);
        } else {
            let old = next.items.iter_mut().find(|o| o.id == item.id).ok_or("条目已被删除")?;
            *old = item;
        }
        self.keep(&mut s, next)
    }

    fn icon(&self, on: bool) -> Result<(), String> {
        let mut s = self.settings();
        let mut next = Settings { plain: !on, ..s.clone() };
        if !on {
            sys::remove(&self.dir, &mut next)?;
        }
        // Without an icon the program still has to be somewhere.
        let r = sys::install(&self.dir, &mut next);
        self.keep(&mut s, next)?;
        self.ready(&s);
        r
    }

    fn art(&self, id: &str) -> Result<(), String> {
        let mut s = self.settings();
        if art::of(&s).id == id {
            return Ok(());
        }
        let mut next = Settings { art: id.into(), ..s.clone() };
        // The window shows its picture too, and takes it up when it starts.
        link::end(&self.dir);
        let r = sys::install(&self.dir, &mut next).and_then(|()| self.keep(&mut s, next));
        self.ready(&s);
        r
    }

    fn sizes(&self) -> MutexGuard<'_, Sizes> {
        self.sizes.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// The installed apps, by name, and whether more sizes come later.
    fn installed(self: &Arc<Self>) -> (Vec<Installed>, bool) {
        let mut list = sys::installed();
        list.sort_by_cached_key(|i| i.name.to_lowercase());
        let mut sizes = self.sizes();
        let missing = sizes.fill(&mut list);
        let more = !missing.is_empty();
        if more && !sizes.measuring {
            sizes.measuring = true;
            let me = self.clone();
            std::thread::spawn(move || {
                for (id, version, folder) in missing {
                    let size = measure(&folder).filter(|n| *n > 0);
                    me.sizes().learn(id, version, size);
                }
                me.sizes().measuring = false;
            });
        }
        (list, more)
    }
    fn manage(self: &Arc<Self>, r: &mut Request) -> Result<Value, (u16, String)> {
        let body = read(r)?;
        match (r.method(), r.url()) {
            (Method::Get, "/local/apps") => {
                let (list, more) = self.installed();
                let removals = if link::alive(&self.dir, link::WINDOW) { link::send(&self.dir, json!({ "do": "removals" })) } else { None };
                Ok(json!({ "apps": list, "measuring": more, "removals": removals.unwrap_or(json!({})) }))
            }
            (Method::Post, "/local/apps/icons") => {
                let ids: Vec<String> = serde_json::from_value(body["ids"].clone()).map_err(|_| (400, "请求无效".to_string()))?;
                let list = sys::installed();
                let mut out = serde_json::Map::new();
                for i in list.iter().filter(|i| ids.contains(&i.id)).take(40) {
                    let png = sys::icon(&i.icon, 64).and_then(|p| {
                        let mut m = tiny_skia::Pixmap::new(64, 64)?;
                        m.data_mut().copy_from_slice(&p.px);
                        m.encode_png().ok()
                    });
                    if let Some(b) = png {
                        out.insert(i.id.clone(), format!("data:image/png;base64,{}", STANDARD.encode(b)).into());
                    }
                }
                Ok(out.into())
            }
            (Method::Post, "/local/apps/remove") => {
                // Only what is in the list now, by its name there.
                let i = sys::installed().into_iter().find(|i| body["id"] == i.id.as_str()).ok_or((409, "这个应用已经不在了".to_string()))?;
                let how = i.how.ok_or((409, "这个应用不能卸载".to_string()))?;
                self.ready(&self.settings());
                let ask = json!({ "do": "remove", "id": i.id, "name": i.name, "how": if how == How::Program { "program" } else { "" } });
                // The window process may just be starting.
                let end = std::time::Instant::now() + Duration::from_secs(10);
                while link::send(&self.dir, ask.clone()).is_none() {
                    if std::time::Instant::now() > end {
                        return Err((409, "无法打开启动器".into()));
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Ok(Value::Null)
            }
            _ => Err((404, "没有这个接口".into())),
        }
    }

    fn answer(&self, r: &mut Request) -> Result<(), (u16, String)> {
        let bad = || (400, "请求无效".to_string());
        let body = read(r)?;
        match (r.method(), r.url()) {
            (Method::Get, "/local/state") => Ok(()),
            (Method::Post, "/local/hotkey") if body["action"] == "toggle" => self.window("toggle"),
            (Method::Post, "/local/open") => self.window("show"),
            (Method::Post, "/local/dock") => sys::dock(&self.settings()),
            (Method::Put, "/local/icon") => self.icon(body["on"].as_bool().ok_or_else(bad)?),
            (Method::Put, "/local/art") => self.art(art::ALL.iter().find(|a| body["id"] == a.id).ok_or_else(bad)?.id),
            (Method::Put, "/local/items") => self.item(body),
            (Method::Post, "/local/items/remove") => {
                let mut s = self.settings();
                let mut next = s.clone();
                next.items.retain(|i| body["id"] != i.id.as_str());
                self.keep(&mut s, next)
            }
            _ => return Err((404, "没有这个接口".into())),
        }
        .map_err(|e| (409, e))
    }
}
