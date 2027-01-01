//! What is installed, for the page that manages it, and what is needed to
//! take it away again: how large things are, and on Windows which entry of
//! the system's list a program belongs to and how its uninstaller is called.
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// What uninstalling does, for the user to know before.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[allow(dead_code)]
pub enum How {
    /// Its own uninstaller opens.
    Program,
    /// The system takes it away at once, with its data.
    Store,
    /// Goes to the trash.
    Trash,
    /// Takes an administrator's password, which the Finder asks for.
    Finder,
}
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Done {
    Removed,
    /// The uninstaller or the Finder has the word now.
    Started,
}

#[derive(Clone, Debug, Serialize)]
pub struct Installed {
    pub id: String,
    pub name: String,
    pub version: String,
    pub publisher: String,
    /// In milliseconds since 1970.
    pub date: Option<u64>,
    pub used: Option<u64>,
    /// In bytes.
    pub size: Option<u64>,
    /// None when it cannot be uninstalled.
    pub how: Option<How>,
    /// What has its icon.
    #[serde(skip)]
    pub icon: String,
    /// To be measured when the system does not know the size.
    #[serde(skip)]
    pub folder: Option<PathBuf>,
}

/// Names the one that goes when this app is uninstalled, which may be more
/// than the app alone.
#[derive(Clone, Debug, PartialEq)]
pub struct Removal {
    pub id: String,
    pub name: String,
    pub how: How,
}
impl Removal {
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub fn of(i: &Installed) -> Option<Self> {
        Some(Self { id: i.id.clone(), name: i.name.clone(), how: i.how? })
    }
}

/// The room a folder takes on the disk. Links are not followed.
pub fn measure(dir: &Path) -> Option<u64> {
    let (mut sum, mut left) = (0, vec![dir.to_path_buf()]);
    std::fs::read_dir(dir).ok()?;
    while let Some(d) = left.pop() {
        for e in std::fs::read_dir(d).into_iter().flatten().flatten() {
            match e.metadata() {
                Ok(m) if m.is_dir() => left.push(e.path()),
                #[cfg(unix)]
                Ok(m) => sum += std::os::unix::fs::MetadataExt::blocks(&m) * 512,
                #[cfg(not(unix))]
                Ok(m) if m.is_file() => sum += m.len(),
                _ => {}
            }
        }
    }
    Some(sum)
}

/// Sizes that were measured, for the version they were measured of.
#[derive(Default)]
pub struct Sizes {
    known: HashMap<String, (String, Option<u64>)>,
    pub measuring: bool,
}
impl Sizes {
    /// Fills in what is known and returns what is not.
    pub fn fill(&self, list: &mut [Installed]) -> Vec<(String, String, PathBuf)> {
        let mut out = Vec::new();
        for i in list.iter_mut().filter(|i| i.size.is_none()) {
            let Some(folder) = &i.folder else { continue };
            match self.known.get(&i.id) {
                Some((v, size)) if *v == i.version => i.size = *size,
                _ => out.push((i.id.clone(), i.version.clone(), folder.clone())),
            }
        }
        out
    }
    pub fn learn(&mut self, id: String, version: String, size: Option<u64>) {
        self.known.insert(id, (version, size));
    }
}

// What the list of Windows needs

/// The program and its arguments in a command line that may lack quotes.
#[cfg(any(windows, test))]
pub fn command(text: &str, exists: impl Fn(&str) -> bool) -> Option<(String, String)> {
    let text = text.trim();
    if let Some(rest) = text.strip_prefix('"') {
        let (program, args) = rest.split_once('"')?;
        return (!program.is_empty()).then(|| (program.into(), args.trim().into()));
    }
    let ends = text.char_indices().filter(|c| c.1 == ' ').map(|c| c.0).chain([text.len()]);
    let whole = ends.clone().find(|n| exists(&text[..*n]));
    let low = text.to_ascii_lowercase();
    let end = whole.or_else(|| low.find(".exe").map(|n| n + 4)).or_else(|| ends.min())?;
    (end > 0).then(|| (text[..end].into(), text[end..].trim().into()))
}

/// Where the files of an entry are, as far as it tells.
#[cfg(any(windows, test))]
pub struct Place {
    pub name: String,
    pub folders: Vec<String>,
}
#[cfg(any(windows, test))]
impl Place {
    pub fn new(name: &str, location: &str, icon: &str, uninstaller: &str) -> Self {
        let folder = |f: &str| f.rsplit_once('\\').map(|p| p.0.to_string()).unwrap_or_default();
        let file = uninstaller.rsplit('\\').next().unwrap_or("").to_lowercase();
        // A shop's own program uninstalls its games: its folder says nothing.
        let own = ["unins", "setup", "remove"].iter().any(|w| file.contains(w));
        let all = [location.to_string(), folder(icon), if own { folder(uninstaller) } else { String::new() }];
        Self { name: name.into(), folders: all.into_iter().map(|f| tidy(&f)).filter(|f| telling(f)).collect() }
    }
}
#[cfg(any(windows, test))]
fn tidy(path: &str) -> String {
    path.trim().trim_matches('"').replace('/', "\\").trim_end_matches('\\').to_lowercase()
}
/// Whether only one program would be in such a folder.
#[cfg(any(windows, test))]
fn telling(folder: &str) -> bool {
    let parts: Vec<&str> = folder.split('\\').collect();
    let shared = ["program files", "program files (x86)", "common files", "programdata", "programs", "local", "roaming", "locallow", "appdata", "users", "package cache", "steamapps", "common", "windowsapps"];
    parts.len() > 1 && parts[1] != "windows" && !folder.contains("\\package cache\\") && !parts.last().is_none_or(|p| shared.contains(p)) && !(parts.len() == 3 && parts[1] == "users")
}
/// `Git` and `Git 2.50 (64-bit)` are the same.
#[cfg(any(windows, test))]
fn called(whole: &str, name: &str) -> bool {
    let (whole, name) = (whole.to_lowercase(), name.to_lowercase());
    whole.strip_prefix(&name).is_some_and(|rest| {
        let mut c = rest.trim_start().chars();
        rest.is_empty() || rest.starts_with(' ') && c.next().is_some_and(|c| c.is_ascii_digit() || c == '(' || c == 'v' && rest.trim_start()[1..].starts_with(|c: char| c.is_ascii_digit()))
    })
}
/// Which entry a program belongs to; none when that is not certain.
#[cfg(any(windows, test))]
pub fn owner(program: &str, name: &str, all: &[Place]) -> Option<usize> {
    let program = tidy(program);
    let fits = |p: &Place| p.folders.iter().filter(|f| program.strip_prefix(f.as_str()).is_some_and(|r| r.starts_with('\\'))).map(String::len).max().unwrap_or(0);
    let best = all.iter().map(fits).max().unwrap_or(0);
    let near: Vec<usize> = (0..all.len()).filter(|i| best > 0 && fits(&all[*i]) == best).collect();
    if near.len() == 1 {
        return near.first().copied();
    }
    let named: Vec<usize> = (0..all.len()).filter(|i| (best == 0 || near.contains(i)) && called(&all[*i].name, name)).collect();
    (named.len() == 1).then(|| named[0])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_with_and_without_quotes() {
        let none = |_: &str| false;
        let split = |t: &str| command(t, none).unwrap();
        assert_eq!(split(r#""C:\Program Files\A b\unins000.exe" /x"#), (r"C:\Program Files\A b\unins000.exe".into(), "/x".into()));
        assert_eq!(split(r"C:\Program Files\A b\uninstall.EXE /S=1 2"), (r"C:\Program Files\A b\uninstall.EXE".into(), "/S=1 2".into()));
        assert_eq!(command(r"C:\A b\go.cmd now", |p| p == r"C:\A b\go.cmd").unwrap(), (r"C:\A b\go.cmd".into(), "now".into()));
        assert_eq!(split("rundll32 a,b"), ("rundll32".into(), "a,b".into()));
        assert!(command("  ", none).is_none() && command("\"\"", none).is_none() && command("\"C:\\a", none).is_none());
    }

    #[test]
    fn a_program_finds_its_entry() {
        let steam = r"C:\Program Files (x86)\Steam";
        let all = [
            Place::new("Git version 2.50", r"C:\Program Files\Git\", "", r"C:\Program Files\Git\unins000.exe"),
            Place::new("Steam", "", r"C:\Program Files (x86)\Steam\Steam.exe", r"C:\Program Files (x86)\Steam\uninstall.exe"),
            Place::new("Portal", &format!(r"{steam}\steamapps\common\Portal"), "", &format!(r"{steam}\steam.exe")),
            Place::new("Some Runtime", r"C:\Program Files", r"C:\Windows\Installer\x\icon.exe", r"C:\ProgramData\Package Cache\{1}\setup.exe"),
            Place::new("7-Zip 26.00 (x64)", "", "", ""),
            Place::new("Twin A", r"D:\Twin", "", ""),
            Place::new("Twin B", r"D:\Twin", "", ""),
        ];
        let of = |program: &str, name: &str| owner(program, name, &all).map(|i| all[i].name.as_str());
        assert_eq!(of(r"C:\program files\git\cmd\git-gui.exe", "Git GUI"), Some("Git version 2.50"));
        assert_eq!(of(&format!(r"{steam}\steam.exe"), "Steam"), Some("Steam"));
        assert_eq!(of(&format!(r"{steam}\steamapps\common\Portal\hl2.exe"), "Portal"), Some("Portal"));
        assert_eq!(of(r"C:\Program Files\Other\other.exe", "Other"), None);
        assert_eq!(of(r"C:\Program Files\GitHub\x.exe", "GitHub"), None);
        assert_eq!(of(r"C:\Windows\notepad.exe", "Notepad"), None);
        assert_eq!(of("", "7-Zip"), Some("7-Zip 26.00 (x64)"));
        assert_eq!(of(r"D:\Twin\b.exe", "Twin B"), Some("Twin B"));
        assert_eq!(of(r"D:\Twin\c.exe", "Twin"), None, "not certain");
    }

    #[test]
    fn sizes_are_measured_once_for_a_version() {
        let dir = std::env::temp_dir().join(format!("quicklaunch-size-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("a/b")).unwrap();
        std::fs::write(dir.join("a/b/c"), vec![1; 50_000]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/usr", dir.join("link")).unwrap();
        let n = measure(&dir).unwrap();
        assert!((49_000..200_000).contains(&n), "{n}");
        assert!(measure(&dir.join("gone")).is_none());
        let app = |v: &str| Installed { id: "x".into(), name: "X".into(), version: v.into(), publisher: String::new(), date: None, used: None, size: None, how: None, icon: String::new(), folder: Some(dir.clone()) };
        let (mut s, mut list) = (Sizes::default(), [app("1")]);
        assert_eq!(s.fill(&mut list).len(), 1);
        s.learn("x".into(), "1".into(), Some(n));
        assert!(s.fill(&mut list).is_empty() && list[0].size == Some(n));
        assert_eq!(s.fill(&mut [app("2")]).len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
