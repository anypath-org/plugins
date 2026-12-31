//! /local/: the plugin's view on this machine and its hotkey. Every
//! request carries the token the device program gave this run.
use crate::{service, sys};
use serde_json::{Value, json};
use tiny_http::{Header, Method, Request, Response, Server};

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |s, (x, y)| s | (x ^ y)) == 0
}

pub fn serve(server: Server, token: String) {
    for mut r in server.incoming_requests() {
        let header = |name: &'static str| r.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string());
        let (status, body) = if !header("X-AnyPath-Token").is_some_and(|g| same(&g, &token)) {
            (401, json!({ "error": "凭据无效" }))
        } else {
            if let Some(l) = header("Accept-Language") {
                sys::language(&l);
            }
            match answer(&mut r) {
                Ok(()) => (200, service().state()),
                Err((status, e)) => (status, json!({ "error": e })),
            }
        };
        let kind = Header::from_bytes("Content-Type", "application/json").expect("a valid header");
        let _ = r.respond(Response::from_string(body.to_string()).with_status_code(status).with_header(kind));
    }
}

fn answer(r: &mut Request) -> Result<(), (u16, String)> {
    let bad = || (400, "请求无效".to_string());
    let mut text = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(r.as_reader(), 1 << 16), &mut text).map_err(|_| bad())?;
    let body: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).map_err(|_| bad())? };
    match (r.method(), r.url()) {
        (Method::Get, "/local/state") => Ok(()),
        (Method::Post, "/local/hotkey") if body["action"] == "toggle" => service().toggle().map_err(|e| (409, e)),
        (Method::Post, "/local/fold") => service().fold(body["folded"].as_bool().ok_or_else(bad)?).map_err(|e| (409, e)),
        (Method::Put, "/local/settings") => service().change(&body).map_err(|e| (409, e)),
        (Method::Post, "/local/permission") => {
            service().permit();
            Ok(())
        }
        _ => Err((404, "没有这个接口".into())),
    }
}
