//! What can be taken from the clipboard, and putting a picture there.
use crate::library::{Item, fetch, named};
use crate::pictures::{self, png};
use crate::sys;
use crate::view::How;
use base64::Engine;
use image::RgbaImage;
use std::borrow::Cow;
use std::path::{Path, PathBuf};

/// A picture still to be read, which takes time.
pub enum Source {
    File(PathBuf),
    Bytes(Vec<u8>),
    Raw(RgbaImage),
}
impl Source {
    /// The content and a name for it.
    pub fn read(self) -> Result<(Vec<u8>, String), String> {
        match self {
            Source::File(p) => Ok((fetch(&p)?, named(&p.to_string_lossy()))),
            Source::Bytes(b) => Ok((b, String::new())),
            Source::Raw(i) => Ok((png(&i)?, String::new())),
        }
    }
}
#[derive(Default)]
pub struct Found {
    pub pictures: Vec<Source>,
    /// Of an animation on a web page only one frame was copied.
    pub frozen: bool,
    pub text: Option<String>,
}

/// The address of the only picture in a piece of HTML.
fn address(html: &str) -> Option<String> {
    let low = html.to_ascii_lowercase();
    let at = low.find("<img")?;
    let tag = &html[at..at + html[at..].find('>')?];
    let src = at + low[at..at + tag.len()].find("src=")? + 4;
    let rest = &html[src..at + tag.len()];
    let quote = rest.chars().next().filter(|c| "\"'".contains(*c));
    let value = match quote {
        Some(q) => rest[1..].split(q).next()?,
        None => rest.split_whitespace().next()?,
    };
    Some(value.replace("&amp;", "&"))
}
/// A file on this machine that an address leads to.
fn local(url: &str) -> Option<PathBuf> {
    let path = url.strip_prefix("file://")?;
    let path = if cfg!(windows) { path.trim_start_matches('/').replace('/', "\\") } else { path.to_string() };
    let (mut out, mut b) = (Vec::new(), path.bytes());
    while let Some(c) = b.next() {
        if c == b'%' {
            let hex = [b.next()?, b.next()?];
            out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            out.push(c);
        }
    }
    String::from_utf8(out).ok().map(PathBuf::from).filter(|p| p.is_file())
}
fn inline(url: &str) -> Option<Vec<u8>> {
    let (kind, data) = url.strip_prefix("data:image/")?.split_once(',')?;
    kind.ends_with(";base64").then(|| base64::engine::general_purpose::STANDARD.decode(data).ok())?
}
/// Chat programs keep pictures under names without an ending.
fn picture(p: &Path) -> bool {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(p).is_ok_and(|f| f.take(64).read_to_end(&mut head).is_ok()) && pictures::format(&head).is_some()
}

pub fn grab(c: &mut arboard::Clipboard) -> Found {
    let mut out = Found::default();
    let files = sys::files();
    if !files.is_empty() {
        out.pictures = files.into_iter().filter(|p| picture(p)).take(200).map(Source::File).collect();
        return out;
    }
    if let Some(b) = sys::animation() {
        out.pictures.push(Source::Bytes(b));
        return out;
    }
    let url = c.get().html().ok().and_then(|h| address(&h)).unwrap_or_default();
    if let Some(p) = local(&url) {
        out.pictures.push(Source::File(p));
        return out;
    }
    if let Some(b) = inline(&url) {
        out.pictures.push(Source::Bytes(b));
        return out;
    }
    // Programs for writing add a picture of the text they copy.
    out.text = c.get_text().ok().filter(|t| !t.trim().is_empty());
    if out.text.is_none()
        && let Ok(i) = c.get_image()
        && let Some(i) = RgbaImage::from_raw(i.width as u32, i.height as u32, i.bytes.into_owned())
    {
        out.frozen = url.split(['?', '#']).next().is_some_and(|u| u.to_lowercase().ends_with(".gif"));
        out.pictures.push(Source::Raw(i));
    }
    out
}

pub fn put(c: &mut arboard::Clipboard, item: &Item, file: &Path, bytes: &[u8], how: How) -> Result<(), String> {
    if how == How::File || how == How::Best && item.animated {
        return sys::copy_file(file);
    }
    let i = pictures::opaque(pictures::first(bytes)?);
    c.set_image(arboard::ImageData { width: i.width() as usize, height: i.height() as usize, bytes: Cow::from(i.into_raw()) }).map_err(|e| format!("剪贴板不可用：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_addresses() {
        assert_eq!(address("<p>x</p><IMG alt=a src='https://a.b/c.gif?x=1&amp;y=2' >").as_deref(), Some("https://a.b/c.gif?x=1&y=2"));
        assert_eq!(address("<img src=https://a.b/c.png width=3>").as_deref(), Some("https://a.b/c.png"));
        assert_eq!(address("<p>src=\"x\"</p>"), None);
        assert_eq!(address("<img alt=\"图"), None);
        assert_eq!(inline("data:image/gif;base64,R0lG").unwrap(), b"GIF");
        assert!(inline("data:image/gif,abc").is_none() && local("https://a.b/c").is_none());
        #[cfg(unix)]
        {
            let dir = crate::library::tests::temp("address");
            std::fs::write(dir.join("图 1"), crate::library::tests::picture(1)).unwrap();
            let p = local(&format!("file://{}/%E5%9B%BE%201", dir.display())).unwrap();
            assert!(picture(&p));
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
