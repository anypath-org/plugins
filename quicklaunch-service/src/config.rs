//! What is kept: settings, written by the service, and what is pinned and
//! used, written by the window.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Item {
    pub id: String,
    pub name: String,
    pub alias: String,
    pub target: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub items: Vec<Item>,
    pub english: bool,
    /// Where the icon of its own was put.
    pub icon: Option<String>,
    /// The user does not want one.
    pub plain: bool,
    /// Which picture it has, see art.rs.
    pub art: String,
}

/// Favourites under a name.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Group {
    pub name: String,
    pub apps: Vec<String>,
}
/// So many fit into the menu.
pub const GROUPS: usize = 8;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Usage {
    /// Favourites in no group.
    pub pinned: Vec<String>,
    pub groups: Vec<Group>,
    /// How often each was opened, worth half after two weeks, and when that
    /// was worked out.
    used: HashMap<String, (f64, u64)>,
}

pub fn load<T: Default + serde::de::DeserializeOwned>(dir: &Path, name: &str) -> T {
    std::fs::read(dir.join(name)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
/// Replaces the file as a whole: the other process may be reading it.
pub fn save<T: Serialize>(dir: &Path, name: &str, v: &T) -> Result<(), String> {
    let part = dir.join(format!("{name}.part"));
    let bytes = serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?;
    std::fs::write(&part, bytes).and_then(|()| std::fs::rename(&part, dir.join(name))).map_err(|e| format!("无法保存：{e}"))
}

pub const SETTINGS: &str = "settings.json";
pub const USAGE: &str = "usage.json";

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}
const HALF: f64 = 14.0 * 86400.0;

impl Usage {
    fn worth(&self, id: &str, at: u64) -> f64 {
        self.used.get(id).map_or(0.0, |(n, t)| n * 0.5f64.powf(at.saturating_sub(*t) as f64 / HALF))
    }
    pub fn opened(&mut self, id: &str) {
        let at = now();
        let n = self.worth(id, at) + 1.0;
        self.used.insert(id.into(), (n, at));
        self.used.retain(|_, (n, t)| *n * 0.5f64.powf(at.saturating_sub(*t) as f64 / HALF) > 0.05);
    }
    /// From 0 for never to nearly 1.
    pub fn weight(&self, id: &str) -> f32 {
        let n = self.worth(id, now());
        (n / (n + 3.0)) as f32
    }
    pub fn favourite(&self, id: &str) -> bool {
        self.home(id).is_some()
    }
    /// Where a favourite is: in the group with this number, or in none.
    pub fn home(&self, id: &str) -> Option<Option<usize>> {
        let has = |l: &Vec<String>| l.iter().any(|p| p == id);
        if has(&self.pinned) { Some(None) } else { self.groups.iter().position(|g| has(&g.apps)).map(Some) }
    }
    fn take(&mut self, id: &str) {
        self.pinned.retain(|p| p != id);
        for g in &mut self.groups {
            g.apps.retain(|p| p != id);
        }
    }
    /// Makes it a favourite, or moves it, to the end.
    pub fn put(&mut self, id: &str, group: Option<usize>) {
        self.take(id);
        match group.and_then(|g| self.groups.get_mut(g)) {
            Some(g) => g.apps.push(id.into()),
            None => self.pinned.push(id.into()),
        }
        self.groups.retain(|g| !g.apps.is_empty());
    }
    pub fn remove(&mut self, id: &str) {
        self.take(id);
        self.groups.retain(|g| !g.apps.is_empty());
    }
    /// Into a group of this name, which is made when there is none.
    pub fn gather(&mut self, id: &str, name: &str) {
        let at = self.groups.iter().position(|g| g.name == name).unwrap_or_else(|| {
            self.groups.push(Group { name: name.into(), apps: vec![] });
            self.groups.len() - 1
        });
        self.put(id, Some(at));
    }
    /// The favourites of a group stay, in none.
    pub fn dissolve(&mut self, group: usize) {
        if group < self.groups.len() {
            let g = self.groups.remove(group);
            self.pinned.extend(g.apps);
        }
    }
}

/// Checks what the user filled in.
pub fn check(mut item: Item) -> Result<Item, String> {
    for s in [&mut item.name, &mut item.alias, &mut item.target] {
        *s = s.trim().to_string();
    }
    if item.name.is_empty() {
        return Err("请填写名称".into());
    }
    if item.name.chars().count() > 60 || item.target.len() > 2000 {
        return Err("内容太长".into());
    }
    if item.alias.chars().count() > 20 || item.alias.chars().any(char::is_whitespace) {
        return Err("短名最多 20 个字，不能有空格".into());
    }
    let low = item.target.to_lowercase();
    let web = ["http://", "https://"].iter().any(|p| low.len() > p.len() && low.starts_with(p)) && !item.target.contains(char::is_whitespace);
    if !web && !path(&item.target) {
        return Err("请填写 http 或 https 开头的网址，或文件、文件夹的完整路径".into());
    }
    Ok(item)
}
/// A whole path; whether it is there now does not matter: a drive may be away.
fn path(s: &str) -> bool {
    if cfg!(windows) {
        let b = s.as_bytes();
        (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/')) || (s.starts_with(r"\\") && !s.starts_with(r"\\.\"))
    } else {
        s.starts_with('/') || s.starts_with("~/")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(name: &str, alias: &str, target: &str) -> Result<Item, String> {
        check(Item { id: String::new(), name: name.into(), alias: alias.into(), target: target.into() })
    }

    #[test]
    fn items_are_checked() {
        let ok = item(" GitHub ", " gh ", " https://github.com ").unwrap();
        assert_eq!((ok.name.as_str(), ok.alias.as_str(), ok.target.as_str()), ("GitHub", "gh", "https://github.com"));
        assert!(item("a", "", if cfg!(windows) { r"D:\文件 夹" } else { "/文件 夹" }).is_ok());
        for (n, a, t) in [("", "", "https://a"), ("a", "b c", "https://a"), ("a", "", "https://"), ("a", "", "javascript:x"), ("a", "", "file:///etc"), ("a", "", "folder"), ("a", "", "https://a b")] {
            assert!(item(n, a, t).is_err(), "{n} {a} {t}");
        }
    }

    #[test]
    fn use_and_pins() {
        let mut u = Usage::default();
        assert_eq!(u.weight("a"), 0.0);
        u.opened("a");
        let one = u.weight("a");
        u.opened("a");
        assert!(u.weight("a") > one && u.weight("a") < 1.0);
        u.used.insert("old".into(), (4.0, now() - 28 * 86400));
        assert!((u.worth("old", now()) - 1.0).abs() < 0.01);
        // As an older version wrote it.
        let mut u: Usage = serde_json::from_str(r#"{"pinned":["y","x"],"used":{}}"#).unwrap();
        assert!(u.home("x") == Some(None) && u.favourite("y") && !u.favourite("z"));
        u.gather("x", "工作");
        u.gather("z", "工作");
        assert_eq!((u.groups.len(), u.home("z")), (1, Some(Some(0))));
        u.put("x", None);
        assert_eq!((u.pinned.clone(), u.groups[0].apps.clone()), (vec!["y".into(), "x".into()], vec!["z".to_string()]));
        u.dissolve(0);
        assert_eq!((u.pinned.len(), u.groups.len()), (3, 0));
        u.gather("x", "a");
        u.remove("x");
        assert!(u.groups.is_empty() && !u.favourite("x"), "no empty group stays");
    }
}
