//! Settings, saved files and the list of recent ones, in the plugin's data
//! directory. Pictures never leave this machine.
use crate::editor::{Color, Tool, Width};
use crate::img::Img;
use image::{ExtendedColorType, ImageEncoder};
use serde::{Deserialize, Serialize};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Png,
    Jpg,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    dir: Option<PathBuf>,
    format: Format,
    /// The tool a chosen region starts with; none is the pointer.
    tool: Option<Tool>,
    color: Color,
    width: Width,
}

/// The settings to change; the others stay.
#[derive(Debug, Default)]
pub struct Change {
    /// An empty one is the standard directory.
    pub dir: Option<String>,
    pub format: Option<Format>,
    /// `Some(None)` is the pointer.
    pub tool: Option<Option<Tool>>,
    pub color: Option<Color>,
    pub width: Option<Width>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Shot {
    pub id: String,
    pub path: PathBuf,
    pub w: usize,
    pub h: usize,
    pub time: String,
}

const KEPT: usize = 24;

pub struct Store {
    data: PathBuf,
    pictures: PathBuf,
    settings: Settings,
    recent: Vec<Shot>,
}

fn read<T: Default + for<'a> Deserialize<'a>>(path: &Path) -> T {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
fn write(path: &Path, v: &impl Serialize) -> Result<(), String> {
    let tmp = path.with_extension("new");
    let text = serde_json::to_vec(v).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, path)).map_err(|e| format!("未能保存设置：{e}"))
}

pub fn encode(img: &Img, format: Format) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let done = match format {
        Format::Png => image::codecs::png::PngEncoder::new(&mut out).write_image(&img.px, img.w as u32, img.h as u32, ExtendedColorType::Rgba8),
        Format::Jpg => {
            let rgb: Vec<u8> = img.px.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 92).write_image(&rgb, img.w as u32, img.h as u32, ExtendedColorType::Rgb8)
        }
    };
    done.map(|_| out).map_err(|e| format!("未能生成图片：{e}"))
}

/// Why writing failed, in words the user can act on.
fn reason(e: &std::io::Error, dir: &Path) -> String {
    let dir = dir.display();
    match e.kind() {
        ErrorKind::NotFound => format!("保存目录不存在：{dir}"),
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => format!("没有写入权限：{dir}"),
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "磁盘空间不足".into(),
        _ => format!("未能保存到 {dir}：{e}"),
    }
}

/// Writes `bytes` under a name that is not taken yet.
fn write_new(dir: &Path, stem: &str, ext: &str, bytes: &[u8]) -> Result<PathBuf, std::io::Error> {
    for n in 1..1000 {
        let name = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem} ({n}).{ext}") };
        let path = dir.join(name);
        let mut f = match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            f => f?,
        };
        if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            drop(f);
            // Half a picture is none.
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
        return Ok(path);
    }
    Err(ErrorKind::AlreadyExists.into())
}

/// Where and how to save, taken along by the thread that does it.
#[derive(Clone)]
pub struct Target {
    dir: PathBuf,
    /// The standard directory is made when it is missing; one the user chose
    /// may be on a drive that is not there now.
    make: bool,
    format: Format,
}
impl Target {
    pub fn save(&self, img: &Img) -> Result<PathBuf, String> {
        let bytes = encode(img, self.format)?;
        if self.make {
            std::fs::create_dir_all(&self.dir).map_err(|e| reason(&e, &self.dir))?;
        }
        let stem = format!("{} {}", crate::language::say("截图"), chrono::Local::now().format("%Y-%m-%d %H.%M.%S"));
        let ext = if self.format == Format::Png { "png" } else { "jpg" };
        write_new(&self.dir, &stem, ext, &bytes).map_err(|e| reason(&e, &self.dir))
    }
}

impl Store {
    pub fn open(data: &Path, pictures: PathBuf) -> Self {
        Self {
            settings: read(&data.join("settings.json")),
            recent: read(&data.join("recent.json")),
            data: data.into(),
            pictures,
        }
    }
    pub fn target(&self) -> Target {
        Target {
            dir: self.dir(),
            make: self.settings.dir.is_none(),
            format: self.settings.format,
        }
    }
    pub fn dir(&self) -> PathBuf {
        self.settings.dir.clone().unwrap_or_else(|| {
            // The name follows the language; a directory there already is
            // kept when it changes.
            let here = self.pictures.join(crate::language::say("AnyPath 截图"));
            let names = ["AnyPath 截图", "AnyPath Screenshots"].map(|n| self.pictures.join(n));
            if here.is_dir() { here } else { names.into_iter().find(|d| d.is_dir()).unwrap_or(here) }
        })
    }
    pub fn format(&self) -> Format {
        self.settings.format
    }
    pub fn tool(&self) -> Option<Tool> {
        self.settings.tool
    }
    pub fn color(&self) -> Color {
        self.settings.color
    }
    pub fn width(&self) -> Width {
        self.settings.width
    }
    pub fn set(&mut self, change: Change) -> Result<(), String> {
        let mut s = self.settings.clone();
        if let Some(d) = change.dir {
            let path = PathBuf::from(&d);
            if d.is_empty() {
                s.dir = None;
            } else if !path.is_absolute() || !path.is_dir() {
                return Err(format!("目录不存在：{d}"));
            } else {
                s.dir = Some(path);
            }
        }
        s.format = change.format.unwrap_or(s.format);
        s.tool = change.tool.unwrap_or(s.tool);
        s.color = change.color.unwrap_or(s.color);
        s.width = change.width.unwrap_or(s.width);
        write(&self.data.join("settings.json"), &s)?;
        self.settings = s;
        Ok(())
    }

    fn thumb(&self, id: &str) -> PathBuf {
        self.data.join("thumbs").join(format!("{id}.jpg"))
    }
    /// Remembers a saved picture with a small image of its top.
    pub fn remember(&mut self, path: PathBuf, img: &Img) -> Result<(), String> {
        let mut raw = [0u8; 8];
        getrandom::fill(&mut raw).map_err(|e| e.to_string())?;
        let id: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let top = img.crop(crate::img::Rect::new(0, 0, img.w as i32, img.h.min(img.w * 3 / 4) as i32));
        let w = top.w.min(320);
        let small = top.resize(w, (top.h * w / top.w.max(1)).max(1));
        let _ = std::fs::create_dir_all(self.data.join("thumbs"));
        if let Ok(bytes) = encode(&small, Format::Jpg) {
            let _ = std::fs::write(self.thumb(&id), bytes);
        }
        self.recent.insert(0, Shot { id, path, w: img.w, h: img.h, time: chrono::Local::now().format("%Y-%m-%d %H:%M").to_string() });
        self.tidy()
    }
    /// Forgets pictures that were deleted or are too many; the files stay.
    fn tidy(&mut self) -> Result<(), String> {
        let list = std::mem::take(&mut self.recent);
        let mut gone = Vec::new();
        for s in list {
            if self.recent.len() < KEPT && s.path.is_file() { self.recent.push(s) } else { gone.push(s) }
        }
        for s in &gone {
            let _ = std::fs::remove_file(self.thumb(&s.id));
        }
        write(&self.data.join("recent.json"), &self.recent)
    }
    pub fn recent(&mut self) -> Vec<(Shot, Vec<u8>)> {
        if self.recent.iter().any(|s| !s.path.is_file()) {
            let _ = self.tidy();
        }
        self.recent.iter().map(|s| (s.clone(), std::fs::read(self.thumb(&s.id)).unwrap_or_default())).collect()
    }
    /// A recent picture; nothing else can be opened from the view.
    pub fn find(&self, id: &str) -> Option<PathBuf> {
        self.recent.iter().find(|s| s.id == id).map(|s| s.path.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("shot-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn saves_and_remembers() {
        let dir = temp("save");
        let mut s = Store::open(&dir, dir.join("pics"));
        let img = Img::new(400, 2000, [10, 200, 30]);
        let a = s.target().save(&img).unwrap();
        assert!(a.starts_with(dir.join("pics").join("AnyPath 截图")));
        assert_eq!(image::open(&a).unwrap().to_rgba8().into_raw(), img.px);
        s.remember(a.clone(), &img).unwrap();
        // Read back after a restart; a deleted file disappears.
        let mut s = Store::open(&dir, dir.join("pics"));
        let list = s.recent();
        assert_eq!((list.len(), list[0].0.h), (1, 2000));
        let thumb = image::load_from_memory(&list[0].1).unwrap();
        assert_eq!((thumb.width(), thumb.height()), (320, 240));
        assert_eq!(s.find(&list[0].0.id), Some(a.clone()));
        std::fs::remove_file(a).unwrap();
        assert!(s.recent().is_empty());
        assert_eq!(s.find("../x"), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn keeps_what_to_draw_with() {
        let dir = temp("tool");
        // Settings written before there was one.
        std::fs::write(dir.join("settings.json"), r#"{"dir":null,"format":"jpg"}"#).unwrap();
        let mut s = Store::open(&dir, dir.clone());
        assert_eq!((s.tool(), s.format()), (None, Format::Jpg));
        assert_eq!((s.color(), s.width()), (Color::Red, Width::Medium));
        s.set(Change { tool: Some(Some(Tool::Arrow)), color: Some(Color::Blue), ..Change::default() }).unwrap();
        s.set(Change { format: Some(Format::Png), width: Some(Width::Thick), ..Change::default() }).unwrap();
        let mut s = Store::open(&dir, dir.clone());
        assert_eq!((s.tool(), s.format()), (Some(Tool::Arrow), Format::Png));
        assert_eq!((s.color(), s.width()), (Color::Blue, Width::Thick));
        s.set(Change { tool: Some(None), ..Change::default() }).unwrap();
        assert_eq!(Store::open(&dir, dir.clone()).tool(), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn never_overwrites() {
        let dir = temp("names");
        let a = write_new(&dir, "截图", "png", b"1").unwrap();
        let b = write_new(&dir, "截图", "png", b"2").unwrap();
        assert_ne!(a, b);
        assert_eq!((std::fs::read(a).unwrap(), std::fs::read(b).unwrap()), (b"1".to_vec(), b"2".to_vec()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_chosen_directory_that_is_gone_is_an_error() {
        let dir = temp("gone");
        let usb = dir.join("usb");
        std::fs::create_dir(&usb).unwrap();
        let mut s = Store::open(&dir, dir.clone());
        assert!(s.set(Change { dir: Some("relative".into()), ..Change::default() }).is_err());
        s.set(Change { dir: Some(usb.to_str().unwrap().into()), format: Some(Format::Jpg), ..Change::default() }).unwrap();
        let img = Img::new(20, 20, [250, 10, 10]);
        let p = s.target().save(&img).unwrap();
        assert_eq!(p.extension().unwrap(), "jpg");
        std::fs::remove_dir_all(&usb).unwrap();
        assert!(s.target().save(&img).unwrap_err().contains("保存目录不存在"));
        assert!(!usb.exists(), "not made in the place of a missing drive");
        s.set(Change { dir: Some(String::new()), ..Change::default() }).unwrap();
        assert!(s.target().save(&img).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn a_full_disk_is_told() {
        // /dev/full answers every write with "no space left".
        let e = std::fs::write("/dev/full", b"x").unwrap_err();
        assert_eq!(reason(&e, Path::new("/x")), "磁盘空间不足");
    }
}
