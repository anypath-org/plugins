//! The pictures kept, in the plugin's data directory: the files under
//! images/, small ones under thumbs/, and what is known of each in
//! library.json. Nothing of it leaves this machine.
use crate::pictures::{self, Kept};
use crate::search::{Entry, find};
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// So many pictures at most.
pub const MOST: usize = 5000;
/// The side of the small pictures, enough for the window at double scale.
pub const THUMB: u32 = 200;
const TAGS: usize = 20;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Item {
    /// From the content of the file it came from.
    pub id: String,
    pub ext: String,
    pub w: u32,
    pub h: u32,
    pub animated: bool,
    pub bytes: usize,
    pub name: String,
    pub tags: Vec<String>,
    /// What is written in the picture; none when it was not read yet.
    pub text: Option<String>,
    /// In milliseconds.
    pub added: u64,
    /// How often it was copied, worth half after four weeks, and when that
    /// was worked out.
    pub used: (f64, u64),
}
const HALF: f64 = 28.0 * 86_400_000.0;
impl Item {
    fn worth(&self, at: u64) -> f64 {
        self.used.0 * 0.5f64.powf(at.saturating_sub(self.used.1) as f64 / HALF)
    }
    /// From 0 for never to nearly 1.
    pub fn weight(&self) -> f32 {
        let n = self.worth(now());
        (n / (n + 3.0)) as f32
    }
    /// What the window writes below it.
    pub fn title(&self) -> String {
        if !self.name.is_empty() {
            return self.name.clone();
        }
        if !self.tags.is_empty() {
            return self.tags.join(" ");
        }
        self.text.as_deref().unwrap_or("").split('\n').next().unwrap_or("").to_string()
    }
}

pub struct Library {
    dir: PathBuf,
    /// Newest first.
    pub items: Vec<Item>,
    entries: Vec<Entry>,
    /// Changes not written yet.
    pending: usize,
    /// Another number after every change, for those who show them.
    pub version: u64,
    /// Pictures that could not be read; tried again after the next start.
    unreadable: HashSet<String>,
}
/// Of many changes in a row this many are written together.
const TOGETHER: usize = 50;

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}
pub fn load<T: Default + serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    match std::fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        r => r.map_err(|e| e.to_string()).and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string())),
    }
}
/// Replaces the file as a whole.
pub fn save(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let part = path.with_extension("part");
    std::fs::write(&part, bytes).and_then(|()| std::fs::rename(&part, path)).map_err(|e| format!("无法保存：{e}"))
}

/// The name of a file when a person gave it, not a program.
pub fn named(file: &str) -> String {
    let stem = Path::new(file).file_stem().map(|s| s.to_string_lossy().trim().to_string()).unwrap_or_default();
    let low = stem.to_lowercase();
    let han = stem.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
    let digits = stem.chars().filter(char::is_ascii_digit).count();
    let letters = stem.chars().filter(|c| c.is_alphabetic()).count();
    let made = ["img", "image", "photo", "mmexport", "wx_", "wechat", "qq", "screenshot", "download", "unnamed", "giphy", "tenor", "微信图片", "屏幕截图", "截图", "图片"].iter().any(|p| low.starts_with(p)); // 原文
    if made || letters < 2 && !han || digits > letters || !han && stem.len() > 40 { String::new() } else { stem.chars().take(60).collect() }
}

/// Words apart by spaces or commas, each once.
pub fn words(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in text.split(|c: char| c.is_whitespace() || c.is_control() || ",，、;；#".contains(c)) {
        let t: String = t.chars().take(20).collect();
        if !t.is_empty() && !out.iter().any(|o| o.to_lowercase() == t.to_lowercase()) {
            out.push(t);
        }
    }
    out.truncate(TAGS);
    out
}

/// A file made ready to be kept, which takes time and needs no lock.
pub struct Ready {
    id: String,
    kept: Kept,
    thumb: Vec<u8>,
}
pub fn id(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().take(16).map(|b| format!("{b:02x}")).collect()
}
pub fn ready(bytes: Vec<u8>) -> Result<Ready, String> {
    let id = id(&bytes);
    let kept = pictures::take(bytes)?;
    let thumb = pictures::png(&pictures::fitted(&kept.first, THUMB))?;
    Ok(Ready { id, kept, thumb })
}

impl Library {
    pub fn open(dir: &Path) -> Result<Self, String> {
        for d in ["images", "thumbs"] {
            std::fs::create_dir_all(dir.join(d)).map_err(|e| format!("无法保存：{e}"))?;
        }
        // One that cannot be read is no reason to begin anew and lose it.
        let items = load(&dir.join("library.json")).map_err(|e| format!("收藏记录已损坏：{e}"))?;
        let mut l = Self { dir: dir.into(), items, entries: Vec::new(), pending: 0, version: 1, unreadable: HashSet::new() };
        l.index();
        Ok(l)
    }
    fn index(&mut self) {
        self.entries = self.items.iter().map(Entry::new).collect();
    }
    fn write(&self) -> Result<(), String> {
        save(&self.dir.join("library.json"), &serde_json::to_vec(&self.items).map_err(|e| e.to_string())?)
    }
    /// Makes a change that lasts, or none.
    fn change<T>(&mut self, f: impl FnOnce(&mut Vec<Item>) -> T) -> Result<T, String> {
        let old = self.items.clone();
        let out = f(&mut self.items);
        if let Err(e) = self.write() {
            self.items = old;
            return Err(e);
        }
        self.pending = 0;
        self.version += 1;
        self.index();
        Ok(out)
    }
    /// One of many small changes, for which everything need not be written
    /// each time.
    fn later(&mut self) -> Result<(), String> {
        self.pending += 1;
        if self.pending >= TOGETHER { self.flush() } else { Ok(()) }
    }
    pub fn flush(&mut self) -> Result<(), String> {
        if self.pending > 0 {
            self.write()?;
            self.pending = 0;
            self.version += 1;
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<&Item> {
        self.items.iter().find(|i| i.id == id)
    }
    pub fn file(&self, i: &Item) -> PathBuf {
        self.dir.join("images").join(format!("{}.{}", i.id, i.ext))
    }
    pub fn thumb(&self, id: &str) -> PathBuf {
        self.dir.join("thumbs").join(format!("{id}.png"))
    }
    pub fn read(&self, id: &str) -> Result<(Item, Vec<u8>), String> {
        let i = self.get(id).ok_or("这张图片已被删除")?.clone();
        let bytes = std::fs::read(self.file(&i)).map_err(|_| "图片文件已丢失")?;
        Ok((i, bytes))
    }

    /// True when it is new; one that is there already comes to the front.
    /// To be followed by `flush`.
    pub fn add(&mut self, r: Ready, name: &str, tags: Vec<String>) -> Result<bool, String> {
        let at = now().max(self.items.first().map_or(0, |i| i.added + 1));
        if let Some(n) = self.items.iter().position(|i| i.id == r.id) {
            let (mut i, e) = (self.items.remove(n), self.entries.remove(n));
            i.added = at;
            self.items.insert(0, i);
            self.entries.insert(0, e);
            return self.later().map(|()| false);
        }
        if self.items.len() >= MOST {
            return Err(format!("最多收藏 {MOST} 张"));
        }
        let k = r.kept;
        let item = Item { id: r.id, ext: k.ext.into(), w: k.w, h: k.h, animated: k.animated, bytes: k.bytes.len(), name: name.into(), tags, added: at, ..Default::default() };
        let (file, thumb) = (self.file(&item), self.thumb(&item.id));
        if let Err(e) = save(&file, &k.bytes).and_then(|()| save(&thumb, &r.thumb)) {
            let _ = std::fs::remove_file(file);
            let _ = std::fs::remove_file(thumb);
            return Err(e);
        }
        self.entries.insert(0, Entry::new(&item));
        self.items.insert(0, item);
        self.later().map(|()| true)
    }
    pub fn remove(&mut self, ids: &[String]) -> Result<usize, String> {
        let gone: Vec<Item> = self.items.iter().filter(|i| ids.contains(&i.id)).cloned().collect();
        self.change(|l| l.retain(|i| !ids.contains(&i.id)))?;
        for i in &gone {
            let _ = std::fs::remove_file(self.file(i));
            let _ = std::fs::remove_file(self.thumb(&i.id));
        }
        Ok(gone.len())
    }
    pub fn rename(&mut self, id: &str, name: &str, tags: Vec<String>) -> Result<(), String> {
        let name: String = name.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(60).collect();
        self.change(|l| l.iter_mut().find(|i| i.id == id).map(|i| (i.name, i.tags) = (name, tags)))?.ok_or("这张图片已被删除".into())
    }
    /// Adds tags to many and takes others from them.
    pub fn tag(&mut self, ids: &[String], add: &[String], remove: &[String]) -> Result<(), String> {
        self.change(|l| {
            for i in l.iter_mut().filter(|i| ids.contains(&i.id)) {
                i.tags.retain(|t| !remove.contains(t));
                i.tags.extend(add.iter().filter(|t| !i.tags.contains(t)).cloned().collect::<Vec<_>>());
                i.tags.truncate(TAGS);
            }
        })
    }
    pub fn used(&mut self, id: &str) -> Result<(), String> {
        let at = now();
        self.change(|l| {
            if let Some(i) = l.iter_mut().find(|i| i.id == id) {
                i.used = (i.worth(at) + 1.0, at);
            }
        })
    }
    /// The next picture whose text was not read.
    pub fn unread(&self) -> Option<Item> {
        self.waiting().next().cloned()
    }
    pub fn waiting(&self) -> impl Iterator<Item = &Item> {
        self.items.iter().filter(|i| i.text.is_none() && !self.unreadable.contains(&i.id))
    }
    pub fn give_up(&mut self, id: &str) {
        self.unreadable.insert(id.into());
    }
    /// To be followed by `flush`.
    pub fn learn(&mut self, id: &str, text: String) -> Result<(), String> {
        let Some(n) = self.items.iter().position(|i| i.id == id) else { return Ok(()) };
        self.items[n].text = Some(text);
        self.entries[n] = Entry::new(&self.items[n]);
        self.later()
    }

    pub fn find(&self, text: &str) -> Vec<&Item> {
        find(&self.entries, text, |n| self.items[n].weight()).into_iter().map(|n| &self.items[n]).collect()
    }
    /// The ones copied most, which have been copied at all.
    pub fn often(&self, most: usize) -> Vec<&Item> {
        let mut l: Vec<(f32, &Item)> = self.items.iter().map(|i| (i.weight(), i)).filter(|w| w.0 > 0.01).collect();
        l.sort_by(|a, b| b.0.total_cmp(&a.0));
        l.into_iter().take(most).map(|i| i.1).collect()
    }
}

/// The pictures in a folder and below, by their endings.
pub fn walk(dir: &Path) -> Vec<PathBuf> {
    let (mut out, mut open) = (Vec::new(), vec![(dir.to_path_buf(), 0)]);
    while let Some((d, depth)) = open.pop() {
        let mut list: Vec<_> = std::fs::read_dir(d).into_iter().flatten().flatten().collect();
        list.sort_by_key(|e| e.file_name());
        for e in list {
            // Links are not followed, which could lead round in circles.
            let Ok(kind) = e.file_type() else { continue };
            let path = e.path();
            if e.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            if kind.is_dir() && depth < 8 {
                open.push((path, depth + 1));
            } else if kind.is_file() && path.extension().is_some_and(|e| ["png", "jpg", "jpeg", "jfif", "gif", "webp", "bmp"].contains(&e.to_string_lossy().to_lowercase().as_str())) {
                out.push(path);
                if out.len() >= 20_000 {
                    return out;
                }
            }
        }
    }
    out
}
/// Reads a file that is not too large.
pub fn fetch(path: &Path) -> Result<Vec<u8>, String> {
    let size = std::fs::metadata(path).map_err(|e| format!("无法读取文件：{e}"))?.len();
    if size > pictures::BYTES as u64 {
        return Err("图片超过 10 MB".into());
    }
    std::fs::read(path).map_err(|e| format!("无法读取文件：{e}"))
}

pub fn open_thumb(path: &Path) -> Option<RgbaImage> {
    pictures::first(&std::fs::read(path).ok()?).ok()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::pictures::tests::{animation, plain};

    pub fn temp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("stickers-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }
    pub fn picture(n: u8) -> Vec<u8> {
        pictures::png(&plain(60, 40, [n, 90, 160, 255])).unwrap()
    }

    #[test]
    fn keeps_finds_and_forgets() {
        let dir = temp("keep");
        let mut l = Library::open(&dir).unwrap();
        for n in 0..3 {
            assert!(l.add(ready(picture(n)).unwrap(), "", vec![]).unwrap());
        }
        let moving = animation(&[[1, 2, 3, 255], [200, 2, 3, 255]]);
        l.add(ready(moving.clone()).unwrap(), "猫猫点头", vec![]).unwrap();
        let first = id(&picture(0));
        l.tag(&[first.clone(), id(&picture(1))], &words("无语 震惊"), &[]).unwrap();
        // The same again: once, in front, with its tags.
        assert!(!l.add(ready(picture(0)).unwrap(), "x", vec![]).unwrap());
        assert_eq!((l.items.len(), l.items[0].id.clone(), l.items[0].tags.len()), (4, first.clone(), 2));
        l.learn(&first, "我真的会谢".into()).unwrap();
        l.used(&first).unwrap();
        let mut l = Library::open(&dir).unwrap();
        assert_eq!(l.find("wy").len(), 2);
        assert_eq!(l.find("wy")[0].id, first, "the one in use comes first");
        assert_eq!(l.find("会谢")[0].id, first);
        assert_eq!(l.find("mmdt")[0].name, "猫猫点头");
        assert_eq!((l.often(9).len(), l.unread().is_some()), (1, true));
        assert_eq!(l.read(&id(&moving)).unwrap().1, moving);
        l.tag(std::slice::from_ref(&first), &[], &words("无语")).unwrap();
        assert_eq!(l.get(&first).unwrap().tags, ["震惊"]);
        l.rename(&first, "  a  b ", vec![]).unwrap();
        assert_eq!(l.get(&first).unwrap().title(), "a b");
        let (file, thumb) = (l.file(l.get(&first).unwrap()), l.thumb(&first));
        assert!(file.exists() && thumb.exists());
        assert_eq!(l.remove(std::slice::from_ref(&first)).unwrap(), 1);
        assert!(!file.exists() && !thumb.exists() && l.read(&first).is_err() && l.rename(&first, "", vec![]).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_damaged_record_is_not_overwritten() {
        let dir = temp("damaged");
        std::fs::write(dir.join("library.json"), "[{").unwrap();
        assert!(Library::open(&dir).err().unwrap().contains("已损坏"));
        assert_eq!(std::fs::read(dir.join("library.json")).unwrap(), b"[{");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn names_and_words() {
        for (file, name) in [("猫猫点头.gif", "猫猫点头"), ("nice cat.png", "nice cat"), ("mmexport1699.jpg", ""), ("微信图片_2024.png", ""), ("8f3a9c0d1e2b4455.gif", ""), ("1.png", ""), ("IMG_0021.JPG", "")] {
            assert_eq!(named(file), name, "{file}");
        }
        assert_eq!(words(" 无语，震惊 #猫 无语\nOK ok"), ["无语", "震惊", "猫", "OK"]);
    }

    #[test]
    fn walks_folders() {
        let dir = temp("walk");
        std::fs::create_dir_all(dir.join("a/b")).unwrap();
        for f in ["1.PNG", "a/2.gif", "a/b/3.webp", "a/readme.txt", ".hidden.png"] {
            std::fs::write(dir.join(f), "x").unwrap();
        }
        assert_eq!(walk(&dir).len(), 3);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
