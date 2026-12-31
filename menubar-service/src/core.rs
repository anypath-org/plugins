//! Which icons are put away: the user's choice per app, whether the bar is
//! folded, and which switches this program turned off and must turn on
//! again. What the user turned off in System Settings is never touched.
use crate::list::List;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// The icon of this program counts as AnyPath's, which started it.
pub const OWN: &str = "org.anypath.app";
pub const DELAYS: [u32; 5] = [0, 5, 10, 30, 60];

/// The system's list.
pub trait Port {
    fn read(&self) -> Option<Vec<u8>>;
    fn write(&self, bytes: &[u8]);
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Rule {
    /// Shown while the bar is unfolded.
    Fold,
    /// Never shown.
    Hide,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub rules: BTreeMap<String, Rule>,
    /// Seconds until the bar folds again; 0 for never.
    pub seconds: u32,
}
impl Default for Settings {
    fn default() -> Self {
        Self { rules: BTreeMap::new(), seconds: 10 }
    }
}

pub struct Core<P> {
    port: P,
    dir: PathBuf,
    pub settings: Settings,
    hidden: BTreeSet<String>,
    pub folded: bool,
}

pub struct App {
    pub id: String,
    pub rule: Option<Rule>,
    /// Turned off by the user in System Settings.
    pub off: bool,
}

fn load<T: Default + serde::de::DeserializeOwned>(file: &Path) -> T {
    std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}
/// Replaces the file as a whole, so that a crash leaves the old or the new.
fn store(file: &Path, bytes: &[u8]) -> Result<(), String> {
    let part = file.with_extension("part");
    std::fs::write(&part, bytes).and_then(|()| std::fs::rename(&part, file)).map_err(|e| format!("无法保存：{e}"))
}

impl<P: Port> Core<P> {
    pub fn open(port: P, dir: &Path) -> Self {
        Self { port, settings: load(&dir.join("settings.json")), hidden: load(&dir.join("hidden.json")), dir: dir.into(), folded: true }
    }

    pub fn permitted(&self) -> bool {
        self.port.read().is_some()
    }

    fn list(&self) -> Result<(Vec<u8>, List), String> {
        let bytes = self.port.read().ok_or("还没有获得授权")?;
        let list = List::parse(&bytes).ok_or("系统的菜单栏设置和预期不同，插件没有做任何修改")?;
        Ok((bytes, list))
    }

    pub fn apps(&self) -> Result<Vec<App>, String> {
        let known = self.list()?.1.apps();
        Ok(known
            .into_iter()
            .filter(|(id, _)| id != OWN)
            .map(|(id, on)| App { rule: self.settings.rules.get(&id).copied(), off: !on && !self.hidden.contains(&id), id })
            .collect())
    }

    /// Brings the system's switches in line with the rules.
    pub fn apply(&mut self) -> Result<(), String> {
        let folded = self.folded;
        let rules = self.settings.rules.iter();
        let away = rules.filter(|(id, r)| *id != OWN && (folded || **r == Rule::Hide)).map(|(id, _)| id.clone()).collect();
        self.put_away(away)
    }

    /// Turns on everything this program turned off.
    pub fn restore(&mut self) -> Result<(), String> {
        if self.hidden.is_empty() { Ok(()) } else { self.put_away(BTreeSet::new()) }
    }

    fn put_away(&mut self, away: BTreeSet<String>) -> Result<(), String> {
        let (bytes, mut list) = self.list()?;
        let apps = list.apps();
        let hidden: BTreeSet<String> = away.into_iter().filter(|id| self.hidden.contains(id) || apps.get(id) == Some(&true)).collect();
        let mut changed = false;
        for id in self.hidden.difference(&hidden) {
            changed |= list.set(id, true);
        }
        for id in &hidden {
            changed |= list.set(id, false);
        }
        if changed {
            let first = self.dir.join("before.plist");
            if !first.exists() {
                store(&first, &bytes)?;
            }
            // Noted before the switches change: whatever happens in between,
            // the next run knows what to turn on.
            self.note(self.hidden.union(&hidden).cloned().collect())?;
            self.port.write(&list.bytes().ok_or("无法写入系统的菜单栏设置")?);
            let now = self.list()?.1.apps();
            let wanted = list.apps();
            if self.hidden.iter().any(|id| now.get(id) != wanted.get(id)) {
                return Err("系统没有接受改动，可能是系统更新后不再支持".into());
            }
        }
        self.note(hidden)
    }

    fn note(&mut self, hidden: BTreeSet<String>) -> Result<(), String> {
        if hidden != self.hidden {
            store(&self.dir.join("hidden.json"), &serde_json::to_vec(&hidden).expect("plain data"))?;
            self.hidden = hidden;
        }
        Ok(())
    }

    pub fn fold(&mut self, folded: bool) -> Result<(), String> {
        let before = std::mem::replace(&mut self.folded, folded);
        self.apply().inspect_err(|_| self.folded = before)
    }

    pub fn change(&mut self, settings: Settings) -> Result<(), String> {
        store(&self.dir.join("settings.json"), &serde_json::to_vec(&settings).expect("plain data"))?;
        self.settings = settings;
        self.apply()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::list::sample;
    use std::cell::RefCell;
    use std::rc::Rc;

    #[derive(Clone, Default)]
    struct Fake {
        list: Rc<RefCell<Option<Vec<u8>>>>,
        deaf: Rc<RefCell<bool>>,
        writes: Rc<RefCell<u32>>,
    }
    impl Port for Fake {
        fn read(&self) -> Option<Vec<u8>> {
            self.list.borrow().clone()
        }
        fn write(&self, bytes: &[u8]) {
            *self.writes.borrow_mut() += 1;
            if !*self.deaf.borrow() {
                *self.list.borrow_mut() = Some(bytes.into());
            }
        }
    }
    impl Fake {
        fn shown(&self) -> Vec<String> {
            let apps = List::parse(&self.read().unwrap()).unwrap().apps();
            apps.into_iter().filter(|(_, on)| *on).map(|(id, _)| id).collect()
        }
    }
    fn start(name: &str) -> (Fake, PathBuf) {
        let dir = std::env::temp_dir().join(format!("menubar-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fake = Fake::default();
        *fake.list.borrow_mut() = Some(sample(&[("a", true), ("b", true), ("c", false), ("d", true), (OWN, true)]));
        (fake, dir)
    }
    fn rules(list: &[(&str, Rule)]) -> Settings {
        Settings { rules: list.iter().map(|(id, r)| (id.to_string(), *r)).collect(), seconds: 10 }
    }

    #[test]
    fn folds_unfolds_and_gives_everything_back() {
        let (fake, dir) = start("fold");
        let mut core = Core::open(fake.clone(), &dir);
        // c was turned off by the user; AnyPath holds the arrow.
        core.change(rules(&[("a", Rule::Fold), ("b", Rule::Hide), ("c", Rule::Fold), (OWN, Rule::Hide)])).unwrap();
        assert_eq!(fake.shown(), ["d", OWN]);
        core.fold(false).unwrap();
        assert_eq!(fake.shown(), ["a", "d", OWN]);
        assert!(core.apps().unwrap().iter().all(|a| a.off == (a.id == "c") && a.id != OWN));
        core.fold(true).unwrap();
        core.restore().unwrap();
        assert_eq!(fake.shown(), ["a", "b", "d", OWN]);
        let writes = *fake.writes.borrow();
        core.restore().unwrap();
        assert_eq!(*fake.writes.borrow(), writes);
    }

    #[test]
    fn a_new_run_knows_what_the_last_one_hid() {
        let (fake, dir) = start("crash");
        Core::open(fake.clone(), &dir).change(rules(&[("a", Rule::Fold)])).unwrap();
        let mut next = Core::open(fake.clone(), &dir);
        assert!(!next.apps().unwrap()[0].off);
        next.fold(false).unwrap();
        assert_eq!(fake.shown(), ["a", "b", "d", OWN]);
        assert_eq!(std::fs::read(dir.join("before.plist")).unwrap(), sample(&[("a", true), ("b", true), ("c", false), ("d", true), (OWN, true)]));
    }

    #[test]
    fn a_dropped_rule_shows_the_icon() {
        let (fake, dir) = start("drop");
        let mut core = Core::open(fake.clone(), &dir);
        core.change(rules(&[("a", Rule::Hide)])).unwrap();
        core.change(rules(&[])).unwrap();
        assert_eq!(fake.shown(), ["a", "b", "d", OWN]);
    }

    #[test]
    fn nothing_is_written_without_access_or_to_an_unknown_list() {
        let (fake, dir) = start("strange");
        let mut core = Core::open(fake.clone(), &dir);
        *fake.list.borrow_mut() = None;
        assert!(!core.permitted());
        assert!(core.change(rules(&[("a", Rule::Fold)])).unwrap_err().contains("授权"));
        *fake.list.borrow_mut() = Some(b"new format".to_vec());
        assert!(core.apply().unwrap_err().contains("预期不同"));
        assert_eq!(*fake.writes.borrow(), 0);
    }

    #[test]
    fn a_system_that_ignores_changes_is_noticed() {
        let (fake, dir) = start("deaf");
        let mut core = Core::open(fake.clone(), &dir);
        *fake.deaf.borrow_mut() = true;
        assert!(core.change(rules(&[("a", Rule::Fold)])).unwrap_err().contains("没有接受"));
        // Still noted, in case the change arrives late.
        assert_eq!(std::fs::read_to_string(dir.join("hidden.json")).unwrap(), "[\"a\"]");
    }
}
