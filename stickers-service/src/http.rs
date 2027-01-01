//! /local/: the plugin's page on this machine and its hotkey. Every request
//! carries the token the device program gave this run.
use crate::language;
use crate::library::{Item, named, words};
use crate::view::How;
use crate::window::{Ask, Proxy};
use crate::work::Shared;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use tiny_http::{Header, Method, Request, Response, Server};

/// A picture of 10 MB in base64, with some room.
const BODY: u64 = 15 << 20;

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |s, (x, y)| s | (x ^ y)) == 0
}

pub struct Service {
    pub shared: Arc<Shared>,
    pub proxy: Proxy,
    pub token: String,
}

type Answer = Result<Value, (u16, String)>;

pub fn serve(server: Server, s: Service) {
    let (server, s) = (Arc::new(server), Arc::new(s));
    // One that waits for a large picture must not hold up the hotkey.
    for _ in 0..4 {
        let (server, s) = (server.clone(), s.clone());
        std::thread::spawn(move || {
            while let Ok(r) = server.recv() {
                s.respond(r);
            }
        });
    }
}

fn mime(i: &Item) -> &'static str {
    match i.ext.as_str() {
        "gif" => "image/gif",
        "jpg" => "image/jpeg",
        _ => "image/png",
    }
}

impl Service {
    fn respond(&self, mut r: Request) {
        let header = |name: &'static str| r.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string());
        let (status, body) = if !header("X-AnyPath-Token").is_some_and(|g| same(&g, &self.token)) {
            (401, json!({ "error": "凭据无效" }))
        } else {
            if let Some(l) = header("Accept-Language").as_deref().and_then(|l| ["en", "zh"].into_iter().find(|k| l.starts_with(k))) {
                language::hear(l);
            }
            #[cfg(feature = "drive")]
            if r.url() == "/local/drive" {
                let mut text = String::new();
                let _ = r.as_reader().read_to_string(&mut text);
                let v = self.proxy.ask(Ask::Drive(serde_json::from_str(&text).unwrap_or_default())).unwrap_or_default();
                let _ = r.respond(Response::from_string(v.to_string()));
                return;
            }
            match self.answer(&mut r) {
                Ok(v) => (200, v),
                Err((status, e)) => (status, json!({ "error": e })),
            }
        };
        let kind = Header::from_bytes("Content-Type", "application/json").expect("a valid header");
        let _ = r.respond(Response::from_string(body.to_string()).with_status_code(status).with_header(kind));
    }

    fn state(&self) -> Value {
        let (version, count, unread) = {
            let l = self.shared.library();
            (l.version, l.items.len(), l.items.iter().filter(|i| i.text.is_none()).count())
        };
        json!({ "version": version, "count": count, "unread": unread, "import": *self.shared.progress() })
    }

    fn answer(&self, r: &mut Request) -> Answer {
        let bad = || (400, "请求无效".to_string());
        let mut text = String::new();
        r.as_reader().take(BODY).read_to_string(&mut text).map_err(|_| bad())?;
        let body: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).map_err(|_| bad())? };
        let word = |k: &str| body[k].as_str().ok_or_else(bad);
        let ids = || -> Result<Vec<String>, (u16, String)> { serde_json::from_value(body["ids"].clone()).map_err(|_| bad()) };
        let failed = |e: String| (409, e);
        let s = &self.shared;
        let done = match (r.method(), r.url()) {
            (Method::Get, "/local/state") => return Ok(self.state()),
            (Method::Post, "/local/hotkey") if body["action"] == "toggle" => self.proxy.ask(Ask::Toggle).map(drop),
            (Method::Post, "/local/open") => self.proxy.ask(Ask::Show).map(drop),
            (Method::Get, "/local/items") => {
                let l = s.library();
                let items: Vec<Value> = l.items.iter().map(|i| json!({ "id": i.id, "name": i.name, "tags": i.tags, "title": i.title(), "w": i.w, "h": i.h, "animated": i.animated, "bytes": i.bytes })).collect();
                return Ok(json!({ "version": l.version, "items": items }));
            }
            (Method::Post, "/local/find") => {
                let l = s.library();
                return Ok(json!({ "ids": l.find(word("text")?).iter().map(|i| &i.id).collect::<Vec<_>>() }));
            }
            (Method::Post, "/local/thumbs") => {
                let mut out = serde_json::Map::new();
                for id in ids()?.into_iter().take(60) {
                    let path = {
                        let l = s.library();
                        l.get(&id).map(|i| l.thumb(&i.id))
                    };
                    if let Some(b) = path.and_then(|p| std::fs::read(p).ok()) {
                        out.insert(id, format!("data:image/png;base64,{}", STANDARD.encode(b)).into());
                    }
                }
                return Ok(out.into());
            }
            (Method::Post, "/local/picture") => {
                let (i, b) = s.library().read(word("id")?).map_err(failed)?;
                return Ok(json!({ "data": format!("data:{};base64,{}", mime(&i), STANDARD.encode(b)), "text": i.text }));
            }
            (Method::Post, "/local/add") => {
                let bytes = STANDARD.decode(word("data")?).map_err(|_| bad())?;
                let name = named(body["name"].as_str().unwrap_or(""));
                let made = crate::library::ready(bytes).map_err(failed)?;
                let mut l = s.library();
                let new = l.add(made, &name, Vec::new()).and_then(|n| l.flush().map(|()| n)).map_err(failed)?;
                drop(l);
                s.changed();
                return Ok(json!({ "added": new }));
            }
            (Method::Post, "/local/paste") => {
                let found = self.proxy.grab().ok_or_else(|| failed("插件程序没有响应".into()))?;
                if found.pictures.is_empty() {
                    return Err(failed("剪贴板里没有图片".into()));
                }
                let frozen = found.frozen;
                let t = s.take(found.pictures, Vec::new());
                if t.added + t.same == 0 {
                    return Err(failed(t.error.unwrap_or_default()));
                }
                return Ok(json!({ "added": t.added, "same": t.same, "failed": t.failed, "frozen": frozen }));
            }
            (Method::Post, "/local/import") => s.import(Path::new(word("dir")?)),
            (Method::Post, "/local/copy") => self.proxy.ask(Ask::Copy(word("id")?.into(), How::Best)).map(drop),
            (Method::Put, "/local/item") => s.library().rename(word("id")?, word("name")?, words(word("tags")?)),
            (Method::Post, "/local/tag") => s.library().tag(&ids()?, &words(word("add")?), &[]),
            (Method::Post, "/local/remove") => s.library().remove(&ids()?).map(drop),
            _ => return Err((404, "没有这个接口".into())),
        };
        done.map_err(failed)?;
        s.changed();
        Ok(self.state())
    }
}
