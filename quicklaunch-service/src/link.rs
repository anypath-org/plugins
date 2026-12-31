//! How the service, and a second start of the program, talk to the window
//! process: one line of JSON each way over loopback. The port and a secret
//! are in a file only this user can read. Locks on files tell which of the
//! two processes is alive.
use serde_json::{Value, json};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const SERVICE: &str = "service.lock";
pub const WINDOW: &str = "window.lock";
const FILE: &str = "window.json";

fn lock(dir: &Path, name: &str) -> Option<File> {
    File::options().create(true).truncate(false).write(true).read(true).open(dir.join(name)).ok()
}
/// Held until the file is dropped, or the process ends in any way.
pub fn take(dir: &Path, name: &str, wait: Duration) -> Option<File> {
    let (f, end) = (lock(dir, name)?, Instant::now() + wait);
    loop {
        if f.try_lock().is_ok() {
            return Some(f);
        }
        if Instant::now() >= end {
            return None;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}
pub fn alive(dir: &Path, name: &str) -> bool {
    // Shared, so that two who look at the same time do not see each other.
    lock(dir, name).is_some_and(|f| matches!(f.try_lock_shared(), Err(std::fs::TryLockError::WouldBlock)))
}

fn private(path: &Path, text: &str) -> std::io::Result<()> {
    let part = path.with_extension("part");
    let _ = std::fs::remove_file(&part);
    let mut o = File::options();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(&part)?.write_all(text.as_bytes())?;
    std::fs::rename(part, path)
}

/// Takes requests; each connection has one.
pub fn listen(dir: &Path, answer: impl Fn(Value) -> Value + Send + Sync + 'static) -> Result<(), String> {
    let text = |e: std::io::Error| e.to_string();
    let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(text)?;
    let mut secret = [0u8; 16];
    getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
    let secret: String = secret.iter().map(|b| format!("{b:02x}")).collect();
    let port = l.local_addr().map_err(text)?.port();
    private(&dir.join(FILE), &json!({ "port": port, "secret": secret }).to_string()).map_err(text)?;
    let answer = std::sync::Arc::new(answer);
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let (answer, secret) = (answer.clone(), secret.clone());
            std::thread::spawn(move || {
                let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
                let Some(v) = read(&s) else { return };
                let same = v["secret"].as_str().is_some_and(|g| g.len() == secret.len() && g.bytes().zip(secret.bytes()).fold(0, |a, (x, y)| a | (x ^ y)) == 0);
                if same {
                    let _ = (&s).write_all(format!("{}\n", answer(v)).as_bytes());
                }
            });
        }
    });
    Ok(())
}
fn read(s: &TcpStream) -> Option<Value> {
    let mut line = String::new();
    BufReader::new(s.take(1 << 16)).read_line(&mut line).ok()?;
    serde_json::from_str(&line).ok()
}

/// None when there is no window process, or it does not answer.
pub fn send(dir: &Path, mut v: Value) -> Option<Value> {
    let at: Value = serde_json::from_slice(&std::fs::read(dir.join(FILE)).ok()?).ok()?;
    let to = SocketAddr::from((Ipv4Addr::LOCALHOST, at["port"].as_u64()?.try_into().ok()?));
    v["secret"] = at["secret"].clone();
    let mut s = TcpStream::connect_timeout(&to, Duration::from_millis(500)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
    s.write_all(format!("{v}\n").as_bytes()).ok()?;
    read(&s)
}
pub fn ask(dir: &Path, what: &str) -> bool {
    alive(dir, WINDOW) && send(dir, json!({ "do": what })).is_some()
}

/// Asks the window process to end and waits for it.
pub fn end(dir: &Path) {
    if ask(dir, "quit") {
        let end = Instant::now() + Duration::from_secs(3);
        while alive(dir, WINDOW) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(30));
        }
    }
}

/// The home of the user, where opened programs start.
pub fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_only_with_the_secret() {
        let dir = std::env::temp_dir().join(format!("quicklaunch-link-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!alive(&dir, WINDOW) && !ask(&dir, "x"));
        let held = take(&dir, WINDOW, Duration::ZERO).unwrap();
        assert!(alive(&dir, WINDOW) && take(&dir, WINDOW, Duration::ZERO).is_none());
        listen(&dir, |v| json!({ "got": v["do"] })).unwrap();
        assert_eq!(send(&dir, json!({ "do": "show" })).unwrap()["got"], "show");
        let file = dir.join(FILE);
        let mut at: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        at["secret"] = "0".repeat(32).into();
        std::fs::write(&file, at.to_string()).unwrap();
        assert!(send(&dir, json!({ "do": "show" })).is_none());
        drop(held);
        assert!(!alive(&dir, WINDOW));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
