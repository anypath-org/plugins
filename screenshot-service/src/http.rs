//! /local/: the plugin's view on this machine and its hotkeys. Every
//! request carries the token the device program gave this run.
use crate::app::{Ask, Proxy, Reply};
use crate::store::Change;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::sync::mpsc;
use std::time::Duration;
use tiny_http::{Header, Method, Request, Response, Server};

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |s, (x, y)| s | (x ^ y)) == 0
}

pub fn serve(server: Server, token: String, app: Proxy) {
    for mut r in server.incoming_requests() {
        let given = r.headers().iter().find(|h| h.field.equiv("X-AnyPath-Token")).map(|h| h.value.as_str().to_string());
        let (status, body) = if !given.is_some_and(|g| same(&g, &token)) {
            (401, json!({ "error": "凭据无效" }))
        } else {
            if let Some(h) = r.headers().iter().find(|h| h.field.equiv("Accept-Language")) {
                crate::language::hear(h.value.as_str());
            }
            match parse(&mut r) {
                Err(status) => (status, json!({ "error": if status == 404 { "没有这个接口" } else { "请求无效" } })),
                Ok(ask) => {
                    let (tx, rx) = mpsc::channel();
                    let sent = app.ask(ask, tx);
                    match sent.then(|| rx.recv_timeout(Duration::from_secs(20)).ok()).flatten() {
                        Some(Reply::Ok(v)) => (200, v),
                        Some(Reply::Err(e)) => (409, json!({ "error": e })),
                        #[cfg(feature = "drive")]
                        Some(Reply::Png(b)) => {
                            let _ = r.respond(Response::from_data(b));
                            continue;
                        }
                        None => (503, json!({ "error": "截图程序没有响应" })),
                    }
                }
            }
        };
        let kind = Header::from_bytes("Content-Type", "application/json").expect("a valid header");
        let _ = r.respond(Response::from_string(body.to_string()).with_status_code(status).with_header(kind));
    }
}

/// A setting to change; none when it is not given.
fn setting<T: DeserializeOwned>(v: &Value) -> Result<Option<T>, u16> {
    if v.is_null() { Ok(None) } else { serde_json::from_value(v.clone()).map(Some).map_err(|_| 400) }
}

fn parse(r: &mut Request) -> Result<Ask, u16> {
    let path = r.url().to_string();
    let method = r.method().clone();
    let mut text = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(r.as_reader(), 1 << 20), &mut text).map_err(|_| 400u16)?;
    let body: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).map_err(|_| 400u16)? };
    let word = |k: &str| body[k].as_str().map(str::to_string);
    Ok(match (method, path.as_str()) {
        (Method::Get, "/local/state") => Ask::State,
        (Method::Post, "/local/hotkey") => {
            Ask::Action(word("action").ok_or(400u16)?)
        }
        (Method::Put, "/local/settings") => {
            let tool = match &body["tool"] {
                v if v == "pointer" => Some(None),
                v => setting(v)?.map(Some),
            };
            Ask::Settings(Change {
                dir: word("dir"),
                format: setting(&body["format"])?,
                tool,
                color: setting(&body["color"])?,
                width: setting(&body["width"])?,
            })
        }
        (Method::Post, "/local/open") => Ask::Open(word("id").ok_or(400u16)?, body["folder"] == true),
        (Method::Post, "/local/permission") => Ask::Permission,
        #[cfg(feature = "drive")]
        (Method::Post, "/local/drive") => Ask::Drive(body),
        _ => return Err(404),
    })
}
