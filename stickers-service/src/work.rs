//! What the page and the window share, and what goes on beside them:
//! taking pictures in and reading what is written in them.
use crate::clipboard::Source;
use crate::library::{self, Library, ready};
use crate::{pictures, sys};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// How far taking in a folder is, and how it ended.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Progress {
    pub running: bool,
    /// Another number for each folder.
    pub number: u32,
    pub total: usize,
    pub done: usize,
    pub added: usize,
    pub same: usize,
    pub failed: usize,
    /// Why it stopped early.
    pub error: Option<String>,
}

pub struct Shared {
    library: Mutex<Library>,
    progress: Mutex<Progress>,
    /// Called after every change.
    changed: Box<dyn Fn() + Send + Sync>,
    reader: Mutex<Option<std::thread::Thread>>,
}

/// What became of pictures taken in.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Taken {
    pub added: usize,
    pub same: usize,
    pub failed: usize,
    pub error: Option<String>,
    pub frozen: bool,
}

impl Shared {
    pub fn new(library: Library, changed: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { library: Mutex::new(library), progress: Mutex::default(), changed: Box::new(changed), reader: Mutex::default() })
    }
    pub fn library(&self) -> MutexGuard<'_, Library> {
        self.library.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn progress(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn changed(&self) {
        (self.changed)();
        if let Some(t) = &*self.reader.lock().unwrap_or_else(|e| e.into_inner()) {
            t.unpark();
        }
    }

    /// Takes in a few pictures; the first is to stand in front.
    pub fn take(&self, list: Vec<Source>, tags: Vec<String>) -> Taken {
        let mut out = Taken::default();
        for s in list.into_iter().rev() {
            let made = s.read().and_then(|(bytes, name)| Ok((ready(bytes)?, name)));
            let r = made.and_then(|(r, name)| self.library().add(r, &name, tags.clone()));
            match r {
                Ok(true) => out.added += 1,
                Ok(false) => out.same += 1,
                Err(e) => {
                    out.failed += 1;
                    out.error = Some(e);
                }
            }
        }
        if let Err(e) = self.library().flush() {
            out.error = Some(e);
        }
        self.changed();
        out
    }

    /// Takes in a folder on a thread of its own. Names of folders below
    /// become tags.
    pub fn import(self: &Arc<Self>, dir: &Path) -> Result<(), String> {
        if !dir.is_dir() {
            return Err("文件夹不存在".into());
        }
        {
            let mut p = self.progress();
            if p.running {
                return Err("正在导入，请稍候".into());
            }
            *p = Progress { running: true, number: p.number + 1, ..Default::default() };
        }
        let (me, dir) = (self.clone(), dir.to_path_buf());
        std::thread::spawn(move || {
            let files = library::walk(&dir);
            me.progress().total = files.len();
            // Oldest first, so that the newest end up in front.
            let mut files: Vec<(std::time::SystemTime, PathBuf)> = files.into_iter().map(|f| (std::fs::metadata(&f).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), f)).collect();
            files.sort();
            let mut error = None;
            for (i, (_, f)) in files.into_iter().enumerate() {
                let tag = f.parent().filter(|p| *p != dir).and_then(|p| p.file_name()).map(|n| library::named(&format!("{}.x", n.to_string_lossy()))).unwrap_or_default();
                let made = library::fetch(&f).and_then(ready);
                let r = match made {
                    Err(_) => Ok(None),
                    Ok(r) => me.library().add(r, &library::named(&f.to_string_lossy()), library::words(&tag)).map(Some),
                };
                let mut p = me.progress();
                p.done = i + 1;
                match r {
                    Ok(Some(true)) => p.added += 1,
                    Ok(Some(false)) => p.same += 1,
                    Ok(None) => p.failed += 1,
                    // Full, or nowhere to write: no use to go on.
                    Err(e) => {
                        error = Some(e);
                        break;
                    }
                }
            }
            let end = me.library().flush().err();
            let mut p = me.progress();
            (p.running, p.error) = (false, error.or(end));
            drop(p);
            me.changed();
        });
        Ok(())
    }

    /// Reads what is written in the pictures, one after the other.
    pub fn read(self: &Arc<Self>) {
        let me = self.clone();
        std::thread::spawn(move || {
            *me.reader.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::thread::current());
            loop {
                let next = me.library().unread();
                let Some(i) = next else {
                    if me.library().flush().is_err() {
                        std::thread::sleep(Duration::from_secs(60));
                    }
                    std::thread::park_timeout(Duration::from_secs(600));
                    continue;
                };
                let file = me.library().file(&i);
                let (mut text, mut failed) = (String::new(), false);
                for s in std::fs::read(file).map(|b| pictures::stills(&b)).unwrap_or_default() {
                    match pictures::png(&s).and_then(|p| sys::recognise(&p)) {
                        Ok(t) => text.extend([&t, "\n"]),
                        Err(e) => {
                            eprintln!("{e}");
                            failed = true;
                        }
                    }
                }
                let text: String = sys::tidy(&text).chars().take(500).collect();
                if failed && text.is_empty() {
                    me.library().give_up(&i.id);
                } else if me.library().learn(&i.id, text).is_err() {
                    std::thread::sleep(Duration::from_secs(60));
                }
                // The computer has other things to do as well.
                std::thread::sleep(Duration::from_millis(30));
            }
        });
    }
}
