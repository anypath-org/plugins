//! What can be opened, and finding it by a few letters: by name, file name,
//! pinyin, the initials of pinyin, or the short name the user gave.
use crate::apps::Removal;
use pinyin::ToPinyinMulti;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    App,
    /// Added by the user on the page of the plugin.
    Item,
    /// The result of a sum.
    Sum,
}

#[derive(Clone, Debug)]
pub struct Entry {
    /// Stays the same between runs.
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// What to hand to the system.
    pub target: String,
    /// What goes when it is uninstalled.
    pub removal: Option<Removal>,
    names: Vec<Name>,
    alias: String,
}

/// A name taken apart: each character with the ways to type it.
#[derive(Clone, Debug)]
struct Name(Vec<Sign>);
#[derive(Clone, Debug)]
struct Sign {
    c: char,
    readings: Vec<&'static str>,
    /// A word starts here.
    start: bool,
}

fn small(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

impl Name {
    fn new(text: &str) -> Self {
        let mut out: Vec<Sign> = Vec::new();
        let mut last = ' ';
        for c in text.chars() {
            if c.is_alphanumeric() {
                let mut readings = Vec::new();
                if let Some(all) = c.to_pinyin_multi() {
                    for p in all {
                        if !readings.contains(&p.plain()) {
                            readings.push(p.plain());
                        }
                    }
                }
                let start = !last.is_alphanumeric() || !readings.is_empty() || (c.is_uppercase() && !last.is_uppercase()) || (c.is_ascii_digit() != last.is_ascii_digit()) || !last.is_ascii() && c.is_ascii();
                out.push(Sign { c: small(c), readings, start });
            }
            last = c;
        }
        Self(out)
    }

    /// How well `q` fits, higher is better; None when it does not.
    fn score(&self, q: &[char]) -> Option<i32> {
        let plain = |at: usize| self.0.len() - at >= q.len() && self.0[at..].iter().zip(q).all(|(s, c)| s.c == *c);
        if plain(0) {
            return Some(if self.0.len() == q.len() { 100 } else { 90 });
        }
        let starts = || (0..self.0.len()).filter(|i| self.0[*i].start);
        if starts().any(plain) {
            return Some(75);
        }
        if let Some(at) = starts().find(|i| typed(&self.0[*i..], q, 0)) {
            return Some(if at == 0 { 80 } else { 65 });
        }
        (q.len() > 1 && (0..self.0.len()).any(plain)).then_some(40)
    }
}

/// True when `q` is typed by going through words from the first one: each
/// gives its first letter or more, a Chinese character any part of its
/// pinyin, and only the last may be left unfinished.
fn typed(signs: &[Sign], q: &[char], steps: usize) -> bool {
    if q.is_empty() {
        return true;
    }
    let Some(s) = signs.first() else { return false };
    if steps > 64 {
        return false;
    }
    if s.c == q[0] {
        // The next letter of the word, or on to the next word.
        if typed(&signs[1..], &q[1..], steps + 1) {
            return true;
        }
        if let Some(next) = signs[1..].iter().position(|s| s.start)
            && typed(&signs[1 + next..], &q[1..], steps + 1)
        {
            return true;
        }
    }
    s.readings.iter().any(|r| {
        let same = r.chars().zip(q).take_while(|(a, b)| a == *b).count();
        // All of it, the first letter (or zh, ch, sh), or the end of what was typed.
        (same == r.len() && typed(&signs[1..], &q[same..], steps + 1))
            || (same >= 1 && typed(&signs[1..], &q[1..], steps + 1))
            || (same >= 2 && r.as_bytes()[1] == b'h' && typed(&signs[1..], &q[2..], steps + 1))
            || (same == q.len())
    })
}

impl Entry {
    /// `other` is a second name to find it by, such as that of its file.
    pub fn new(kind: Kind, id: String, name: String, other: &str, alias: &str, target: String) -> Self {
        let mut names = vec![Name::new(&name)];
        if !other.is_empty() && other != name {
            names.push(Name::new(other));
        }
        Self { id, kind, target, removal: None, names, alias: alias.to_lowercase(), name }
    }

    pub fn with(mut self, removal: Option<Removal>) -> Self {
        self.removal = removal;
        self
    }

    fn score(&self, q: &[char], text: &str) -> Option<i32> {
        if !self.alias.is_empty() {
            if self.alias == text {
                return Some(200);
            }
            if self.alias.starts_with(text) {
                return Some(95);
            }
        }
        self.names.iter().filter_map(|n| n.score(q)).max()
    }
}

/// The entries that fit, best first. `weight` tells how much each is used,
/// from 0 to 1; use decides between fits of about the same quality.
pub fn find<'a>(all: &'a [Entry], text: &str, weight: impl Fn(&str) -> f32) -> Vec<&'a Entry> {
    let text: String = text.trim().to_lowercase();
    let q: Vec<char> = text.chars().filter(|c| c.is_alphanumeric()).collect();
    if q.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<(f32, &Entry)> = all.iter().filter_map(|e| Some((e.score(&q, &text)? as f32 + weight(&e.id) * 20.0, e))).collect();
    out.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.name.chars().count().cmp(&b.1.name.chars().count())).then_with(|| a.1.name.cmp(&b.1.name)));
    out.into_iter().map(|e| e.1).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(name: &str, other: &str) -> Entry {
        Entry::new(Kind::App, name.into(), name.into(), other, "", String::new())
    }
    fn names(all: &[Entry], q: &str) -> Vec<String> {
        find(all, q, |_| 0.0).iter().map(|e| e.name.clone()).collect()
    }

    #[test]
    fn finds_chinese_by_pinyin() {
        let all = [app("微信", "WeChat"), app("网易云音乐", "NeteaseMusic"), app("计算器", "Calculator"), app("重庆地图", "")];
        for q in ["wx", "weixin", "weix", "wxin", "微", "wechat", "WeC", "wei xin"] {
            assert_eq!(names(&all, q), ["微信"], "{q}");
        }
        // 乐 is read yue here, le elsewhere.
        for q in ["wyyyy", "wangyi", "yinyue", "yinle", "music", "云音"] {
            assert_eq!(names(&all, q), ["网易云音乐"], "{q}");
        }
        for q in ["chongqing", "cq", "zhongqing", "chq"] {
            assert_eq!(names(&all, q), ["重庆地图"], "{q}");
        }
        assert_eq!(names(&all, "jsq"), ["计算器"]);
        assert!(names(&all, "xw").is_empty());
        assert!(names(&all, "wxx").is_empty());
    }

    #[test]
    fn finds_english_by_words() {
        let all = [app("Visual Studio Code", ""), app("Microsoft Edge", "msedge"), app("GitHub Desktop", ""), app("OBS Studio", ""), app("7-Zip File Manager", "")];
        assert_eq!(names(&all, "vsc"), ["Visual Studio Code"]);
        assert_eq!(names(&all, "vscode"), ["Visual Studio Code"]);
        assert_eq!(names(&all, "visualstudio"), ["Visual Studio Code"]);
        assert_eq!(names(&all, "edge"), ["Microsoft Edge"]);
        assert_eq!(names(&all, "ghd"), ["GitHub Desktop"]);
        assert_eq!(names(&all, "hub"), ["GitHub Desktop"]);
        assert_eq!(names(&all, "7z"), ["7-Zip File Manager"]);
        assert_eq!(names(&all, "studio"), ["OBS Studio", "Visual Studio Code"]);
        assert!(names(&all, "zzz").is_empty() && names(&all, " - ").is_empty());
    }

    #[test]
    fn short_names_come_first_and_use_decides() {
        let mut all = vec![app("GitHub Desktop", ""), app("Ghost", "")];
        all.push(Entry::new(Kind::Item, "i".into(), "代码仓库".into(), "", "GH", "https://github.com".into()));
        assert_eq!(names(&all, "gh")[0], "代码仓库");
        let all = [app("Notes", ""), app("Notion", "")];
        assert_eq!(names(&all, "no"), ["Notes", "Notion"]);
        let used = find(&all, "no", |id| if id == "Notion" { 1.0 } else { 0.0 });
        assert_eq!(used[0].name, "Notion");
    }

    #[test]
    fn long_input_ends() {
        let all = [app(&"aA".repeat(200), "")];
        find(&all, &"a".repeat(180), |_| 0.0);
        let han = [app(&"一".repeat(100), "")];
        find(&han, &"y".repeat(99), |_| 0.0);
        find(&han, &format!("{}x", "yi".repeat(40)), |_| 0.0);
    }
}
