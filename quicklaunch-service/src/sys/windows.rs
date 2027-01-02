use super::{App, Screen};
use crate::art;
use crate::apps::{Done, How, Installed, Place, Removal, command, owner};
use crate::config::{SETTINGS, Settings, load};
use crate::img::Pic;
use crate::link;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::{Path, PathBuf};
use windows::ApplicationModel::{Package, PackageSignatureKind};
use windows::Management::Deployment::PackageManager;
use windows::Win32::Foundation::{ERROR_CANCELLED, FILETIME, HANDLE, HWND, POINT, PROPERTYKEY, SIZE, SYSTEMTIME};
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAK, DWMWA_TRANSITIONS_FORCEDISABLED, DwmSetWindowAttribute};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Security::{TOKEN_DUPLICATE, TOKEN_QUERY};
use windows::Win32::Storage::FileSystem::GetLongPathNameW;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::*;
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock, ExpandEnvironmentStringsW};
use windows::Win32::System::Registry::{HKEY, RegQueryInfoKeyW};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::System::Time::SystemTimeToFileTime;
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR, w};
use winit::dpi::{PhysicalPosition, Position};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::windows::{CornerPreference, IconExtWindows, WindowAttributesExtWindows};
use windows_registry::{CURRENT_USER, Key, LOCAL_MACHINE};
use winit::window::{Icon, Window, WindowAttributes};

/// The shortcut and the window have the same, which puts the window under
/// the icon the user pinned.
const ID: &str = "org.anypath.quicklaunch";
const PROGRAM: &str = "quicklaunch.exe";
const APPS: &str = r"shell:AppsFolder\";
// PKEY_AppUserModel_ID and PKEY_Link_TargetParsingPath
const KEY_ID: PROPERTYKEY = PROPERTYKEY { fmtid: windows::core::GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3), pid: 5 };
const KEY_TARGET: PROPERTYKEY = PROPERTYKEY { fmtid: windows::core::GUID::from_u128(0xb9b4b3fc_2b51_4a42_b5d8_324146afcf25), pid: 2 };

pub fn event_loop<T: 'static>(_: &mut EventLoopBuilder<T>) {
    let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(ID)) };
}
pub fn attributes(a: WindowAttributes) -> WindowAttributes {
    let icon = data().and_then(|d| Icon::from_path(picture(&d.join("bin"), &load(&d, SETTINGS)), None).ok());
    a.with_decorations(false).with_corner_preference(CornerPreference::Round).with_window_icon(icon.clone()).with_taskbar_icon(icon)
}

fn handle(w: &Window) -> Option<HWND> {
    match w.window_handle().ok()?.as_raw() {
        RawWindowHandle::Win32(h) => Some(HWND(h.hwnd.get() as _)),
        _ => None,
    }
}
fn set(h: HWND, what: windows::Win32::Graphics::Dwm::DWMWINDOWATTRIBUTE, on: bool) {
    let v = i32::from(on);
    let _ = unsafe { DwmSetWindowAttribute(h, what, (&raw const v).cast(), 4) };
}
pub fn prepare(w: &Window) {
    if let Some(h) = handle(w) {
        set(h, DWMWA_TRANSITIONS_FORCEDISABLED, true);
    }
}
pub fn clicks(_: impl Fn() + 'static) {}
/// Every thread that uses the shell needs this once.
pub fn thread() {
    let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
}
pub fn allow() {
    let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
}

pub fn show(w: &Window, paint: impl FnOnce()) {
    let h = handle(w);
    // A hidden window cannot be painted; a cloaked one can.
    if let Some(h) = h {
        set(h, DWMWA_CLOAK, true);
    }
    w.set_visible(true);
    paint();
    if let Some(h) = h {
        set(h, DWMWA_CLOAK, false);
    }
}
pub fn hide(w: &Window) {
    w.set_visible(false);
}
pub fn focused(w: &Window) -> bool {
    handle(w) == Some(unsafe { GetForegroundWindow() })
}

pub fn pointer() -> (f64, f64) {
    let mut p = POINT::default();
    let _ = unsafe { GetCursorPos(&mut p) };
    (p.x.into(), p.y.into())
}
pub fn screen(m: &MonitorHandle) -> Screen {
    let (p, s) = (m.position(), m.size());
    Screen { x: p.x.into(), y: p.y.into(), w: s.width.into(), h: s.height.into(), scale: m.scale_factor(), unit: m.scale_factor() }
}
pub fn position(x: f64, y: f64) -> Position {
    PhysicalPosition::new(x.round() as i32, y.round() as i32).into()
}

/// Takes over a text the system allocated.
fn text(p: windows::core::Result<PWSTR>) -> Option<String> {
    let p = p.ok()?;
    unsafe {
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as _));
        s
    }
}

/// Entries of the Start menu that are not programs.
fn noise(name: &str, id: &str, file: &str) -> bool {
    let (name, id, file) = (name.to_lowercase(), id.to_lowercase(), file.to_lowercase());
    id.starts_with("http:")
        || id.starts_with("https:")
        || [&id, &file].iter().any(|f| [".url", ".htm", ".html", ".chm", ".txt", ".pdf", ".rtf", ".md", ".website"].iter().any(|e| f.ends_with(e)))
        || name.starts_with("uninstall")
        || name.ends_with("uninstall")
        || name.contains("卸载") // 原文
        || file.rsplit('\\').next().is_some_and(|f| f.starts_with("unins"))
}

/// What the Start menu lists, programs and apps from the store: name, id and
/// the program it leads to.
fn entries() -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    unsafe {
        let all = SHCreateItemFromParsingName::<_, _, IShellItem>(w!("shell:AppsFolder"), None).and_then(|f| f.BindToHandler::<_, IEnumShellItems>(None, &BHID_EnumItems));
        let Ok(all) = all else { return out };
        loop {
            let mut one = [None];
            if all.Next(&mut one, None).is_err() {
                break;
            }
            let Some(item) = one[0].take() else { break };
            let (Some(name), Some(id)) = (text(item.GetDisplayName(SIGDN_NORMALDISPLAY)), text(item.GetDisplayName(SIGDN_PARENTRELATIVEPARSING))) else { continue };
            let file = item.cast::<IShellItem2>().ok().and_then(|i| text(i.GetString(&KEY_TARGET))).unwrap_or_default();
            if id != ID && !name.is_empty() && !noise(&name, &id, &file) {
                out.push((name, id, file));
            }
        }
    }
    out
}
pub fn apps() -> Vec<App> {
    let (programs, packages) = (programs(), packages());
    let places: Vec<Place> = programs.iter().map(Program::place).collect();
    let one = |(name, id, file): (String, String, String)| {
        let removal = match id.split_once('!') {
            Some((family, _)) => packages.iter().find(|p| p.id.strip_prefix(PACKAGE) == Some(family)).and_then(Removal::of),
            None => owner(&long(&file), &name, &places).and_then(|n| Removal::of(&programs[n].app)),
        };
        // Under the name the user knows.
        let removal = removal.map(|r| if r.how == How::Store { Removal { name: name.clone(), ..r } } else { r });
        let other = Path::new(&file).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        App { target: format!("{APPS}{id}"), id, name, other, removal }
    };
    entries().into_iter().map(one).collect()
}

const PACKAGE: &str = "package:";
const UNINSTALL: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
/// Where the system's own list of programs is: for all users, for all of
/// them in the 32-bit part, and for this one.
fn lists() -> [(&'static str, &'static Key, String); 3] {
    [("all:", LOCAL_MACHINE, UNINSTALL.into()), ("all32:", LOCAL_MACHINE, UNINSTALL.replace("SOFTWARE", r"SOFTWARE\WOW6432Node")), ("user:", CURRENT_USER, UNINSTALL.into())]
}
/// Spells out a path with short names such as `PROGRA~1`.
fn long(path: &str) -> String {
    let mut to = vec![0u16; 1024];
    if !path.contains('~') {
        return path.into();
    }
    match unsafe { GetLongPathNameW(&HSTRING::from(path), Some(&mut to)) } as usize {
        n if n > 0 && n < to.len() => String::from_utf16_lossy(&to[..n]),
        _ => path.into(),
    }
}
/// An entry of that list.
struct Program {
    app: Installed,
    location: String,
    /// The program that uninstalls it and its arguments.
    way: Option<(String, String)>,
}
impl Program {
    fn place(&self) -> Place {
        Place::new(&self.app.name, &long(&self.location), &long(&self.app.icon), &self.way.as_ref().map_or(String::new(), |w| long(&w.0)))
    }
}
/// Milliseconds since 1970 from the system's count since 1601.
fn since(ticks: u64) -> Option<u64> {
    (ticks / 10_000).checked_sub(11_644_473_600_000)
}
/// Fills in `%ProgramFiles%` and the like.
fn expand(text: &str) -> String {
    let (from, mut to) = (HSTRING::from(text), vec![0u16; 4096]);
    match unsafe { ExpandEnvironmentStringsW(&from, Some(&mut to)) } as usize {
        n if n > 0 && n <= to.len() => String::from_utf16_lossy(&to[..n - 1]),
        _ => text.into(),
    }
}
/// The day is written as 20270101; without one, when the entry was changed.
fn installed_at(k: &Key, day: &str) -> Option<u64> {
    let n = |a: usize, b: usize| day.get(a..b).and_then(|t| t.parse::<u16>().ok());
    let mut ticks = FILETIME::default();
    if let (8, Some(y), Some(m), Some(d)) = (day.len(), n(0, 4), n(4, 6), n(6, 8)) {
        let t = SYSTEMTIME { wYear: y, wMonth: m, wDay: d, wHour: 12, ..Default::default() };
        if unsafe { SystemTimeToFileTime(&t, &mut ticks) }.is_ok() {
            return since((ticks.dwHighDateTime as u64) << 32 | ticks.dwLowDateTime as u64);
        }
    }
    let r = unsafe { RegQueryInfoKeyW(HKEY(k.as_raw()), None, None, None, None, None, None, None, None, None, None, Some(&mut ticks)) };
    r.is_ok().then(|| since((ticks.dwHighDateTime as u64) << 32 | ticks.dwLowDateTime as u64)).flatten()
}
fn program(k: &Key, id: String, key: &str) -> Option<Program> {
    let text = |n: &str| k.get_string(n).map(|t| expand(t.trim_end_matches('\0').trim())).unwrap_or_default();
    let on = |n: &str| k.get_u32(n).is_ok_and(|v| v != 0);
    let name = text("DisplayName");
    // Parts and updates of others, which the system does not list either.
    if name.is_empty() || on("SystemComponent") || !text("ParentKeyName").is_empty() || !text("ReleaseType").is_empty() {
        return None;
    }
    let line = text("UninstallString");
    let msi = key.starts_with('{') && (on("WindowsInstaller") || line.to_lowercase().starts_with("msiexec"));
    let way = if msi { Some((expand(r"%SystemRoot%\System32\msiexec.exe"), format!("/x {key}"))) } else { command(&line, |p| Path::new(p).is_file()) };
    let location = text("InstallLocation").trim_matches('"').to_string();
    // A number after a comma tells which icon of the file.
    let icon = text("DisplayIcon");
    let icon = icon.rsplit_once(',').filter(|i| i.1.trim().parse::<i32>().is_ok()).map_or(icon.as_str(), |i| i.0).trim_matches('"').to_string();
    let how = way.as_ref().filter(|_| !on("NoRemove") && name != "AnyPath").map(|_| How::Program);
    let size = k.get_u32("EstimatedSize").ok().filter(|n| *n > 0).map(|n| u64::from(n) * 1024);
    let date = installed_at(k, &text("InstallDate"));
    Some(Program { app: Installed { id, name, version: text("DisplayVersion"), publisher: text("Publisher"), date, used: None, size, how, icon, folder: None }, location, way })
}
fn programs() -> Vec<Program> {
    let mut out: Vec<Program> = Vec::new();
    for (mark, root, path) in lists() {
        let Ok(list) = root.open(&path) else { continue };
        for key in list.keys().into_iter().flatten() {
            let found = list.open(&key).ok().and_then(|k| program(&k, format!("{mark}{key}"), &key));
            // Some are in both lists for all users.
            if let Some(p) = found.filter(|p| !out.iter().any(|o| o.app.name == p.app.name && o.app.version == p.app.version && o.way == p.way)) {
                out.push(p);
            }
        }
    }
    out
}
/// Parts of the system that come as packages. It offers no way to uninstall
/// them either.
const OWN: [&str; 3] = ["Microsoft.SecHealthUI_", "Microsoft.WindowsStore_", "Microsoft.DesktopAppInstaller_"];
/// Apps from the store that this user has, without those of the system.
fn packages() -> Vec<Installed> {
    let read = |p: &Package| -> windows::core::Result<Installed> {
        let id = p.Id()?;
        let v = id.Version()?;
        Ok(Installed {
            id: format!("{PACKAGE}{}", id.FamilyName()?),
            name: p.DisplayName()?.to_string(),
            version: format!("{}.{}.{}.{}", v.Major, v.Minor, v.Build, v.Revision),
            publisher: p.PublisherDisplayName().unwrap_or_default().to_string(),
            date: p.InstalledDate().ok().and_then(|d| since(d.UniversalTime.cast_unsigned())),
            used: None,
            size: None,
            how: (!OWN.iter().any(|o| id.FamilyName().is_ok_and(|f| f.to_string().starts_with(o)))).then_some(How::Store),
            icon: String::new(),
            folder: p.InstalledPath().ok().map(|f| PathBuf::from(f.to_string())),
        })
    };
    let all = PackageManager::new().and_then(|m| m.FindPackagesByUserSecurityId(&HSTRING::new()));
    let all = all.into_iter().flatten().filter(|p| !p.IsFramework().unwrap_or(true) && !p.IsResourcePackage().unwrap_or(false) && p.SignatureKind().is_ok_and(|k| k != PackageSignatureKind::System));
    all.filter_map(|p| read(&p).ok()).collect()
}
pub fn installed() -> Vec<Installed> {
    let (programs, packages) = (programs(), packages());
    let places: Vec<Place> = programs.iter().map(Program::place).collect();
    let mut out: Vec<Installed> = programs.into_iter().map(|p| p.app).collect();
    for (name, id, file) in entries() {
        match id.split_once('!') {
            // Packages without an entry in the Start menu are parts of
            // something else.
            Some((family, _)) => {
                let Some(p) = packages.iter().find(|p| p.id.strip_prefix(PACKAGE) == Some(family)) else { continue };
                if !out.iter().any(|o| o.id == p.id) {
                    out.push(Installed { name, icon: format!("{APPS}{id}"), ..p.clone() });
                }
            }
            // Lends its icon where the list has none.
            None => {
                if let Some(n) = owner(&long(&file), &name, &places).filter(|n| out[*n].icon.is_empty()) {
                    out[n].icon = format!("{APPS}{id}");
                }
            }
        }
    }
    out
}

pub fn uninstall(id: &str) -> Result<Done, String> {
    let failed = |e: windows::core::Error| format!("未能卸载：{}", e.message());
    if let Some(family) = id.strip_prefix(PACKAGE) {
        let m = PackageManager::new().map_err(failed)?;
        let all = m.FindPackagesByUserSecurityId(&HSTRING::new()).map_err(failed)?;
        let full: Vec<HSTRING> = all.into_iter().filter_map(|p| p.Id().ok()).filter(|i| i.FamilyName().is_ok_and(|f| f == family)).filter_map(|i| i.FullName().ok()).collect();
        for f in full {
            let r = m.RemovePackageAsync(&f).and_then(|a| a.join()).map_err(failed)?;
            let text = r.ErrorText().unwrap_or_default().to_string();
            if !text.is_empty() {
                return Err(format!("未能卸载：{text}"));
            }
        }
        return Ok(Done::Removed);
    }
    let (program, args) = programs().into_iter().find(|p| p.app.id == id && p.app.how.is_some()).and_then(|p| p.way).ok_or("这个应用已经不在了")?;
    let (program, args, home) = (HSTRING::from(program), HSTRING::from(args), HSTRING::from(link::home().as_os_str()));
    let mut e = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        // Has asked for more rights when it returns.
        fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpFile: PCWSTR(program.as_ptr()),
        lpParameters: PCWSTR(args.as_ptr()),
        lpDirectory: PCWSTR(home.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    allow();
    unsafe { ShellExecuteExW(&mut e) }.map(|()| Done::Started).map_err(|e| if e.code() == ERROR_CANCELLED.to_hresult() { "已取消卸载".into() } else { failed(e) })
}

pub fn icon(target: &str, size: usize) -> Option<Pic> {
    if target.is_empty() || target.contains("://") {
        return None;
    }
    unsafe {
        let item: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(target), None).ok()?;
        let n = i32::try_from(size).ok()?;
        let bitmap = item.GetImage(SIZE { cx: n, cy: n }, SIIGBF_ICONONLY).ok()?;
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: n, biHeight: -n, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
            ..Default::default()
        };
        let mut px = vec![0u8; size * size * 4];
        let dc = GetDC(None);
        let lines = GetDIBits(dc, bitmap, 0, n as u32, Some(px.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS);
        ReleaseDC(None, dc);
        let _ = DeleteObject(bitmap.into());
        if lines != n {
            return None;
        }
        px.chunks_exact_mut(4).for_each(|p| p.swap(0, 2));
        Some(Pic::read(size, px))
    }
}

pub fn open(target: &str) -> Result<(), String> {
    let home = HSTRING::from(link::home().as_os_str());
    let r = unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(target), PCWSTR::null(), &home, SW_SHOWNORMAL) };
    match r.0 as usize {
        // The user said no to more rights, which is not a failure.
        5 | 33.. => Ok(()),
        _ => Err("未能打开，可能已被删除或移动".into()),
    }
}

pub fn english() -> bool {
    // The primary language; 4 is Chinese.
    unsafe { GetUserDefaultUILanguage() & 0x3ff != 4 }
}
pub fn data() -> Option<PathBuf> {
    super::above()
}

/// Reads the program a shortcut leads to.
fn leads(link: &Path) -> Option<PathBuf> {
    unsafe {
        let l: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        l.cast::<IPersistFile>().ok()?.Load(&HSTRING::from(link.as_os_str()), STGM_READ).ok()?;
        let mut path = [0u16; 1024];
        l.GetPath(&mut path, std::ptr::null_mut(), 0).ok()?;
        Some(PathBuf::from(String::from_utf16_lossy(&path[..path.iter().position(|c| *c == 0)?])))
    }
}
/// The system may write a path in another way, such as without short names.
fn same(a: &Path, b: &Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}
/// Each picture has a file of its own: the system keeps what it once read
/// from a path.
fn picture(bin: &Path, s: &Settings) -> PathBuf {
    bin.join(art::of(s).id).with_extension("ico")
}
/// Gives a shortcut to our program this picture.
fn paint(at: &Path, program: &Path, icon: &Path) -> windows::core::Result<()> {
    if !leads(at).is_some_and(|p| same(&p, program)) {
        return Ok(());
    }
    let path = HSTRING::from(at.as_os_str());
    unsafe {
        let l: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        let file: IPersistFile = l.cast()?;
        file.Load(&path, STGM_READWRITE)?;
        let (mut old, mut n) = ([0u16; 1024], 0);
        l.GetIconLocation(&mut old, &mut n)?;
        if String::from_utf16_lossy(&old).trim_end_matches('\0') == icon.to_string_lossy() {
            return Ok(());
        }
        l.SetIconLocation(&HSTRING::from(icon.as_os_str()), 0)?;
        file.Save(&path, true)?;
        SHChangeNotify(SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSHNOWAIT, Some(path.as_ptr().cast()), None);
    }
    Ok(())
}
/// Pinning to the taskbar makes a copy of the shortcut here.
fn pins() -> Vec<PathBuf> {
    let Ok(at) = std::env::var("APPDATA") else { return Vec::new() };
    let list = std::fs::read_dir(Path::new(&at).join(r"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"));
    list.into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("lnk"))).collect()
}
fn shortcut(at: &Path, program: &Path, icon: &Path) -> windows::core::Result<()> {
    unsafe {
        let l: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        l.SetPath(&HSTRING::from(program.as_os_str()))?;
        l.SetIconLocation(&HSTRING::from(icon.as_os_str()), 0)?;
        l.SetWorkingDirectory(&HSTRING::from(link::home().as_os_str()))?;
        let store: IPropertyStore = l.cast()?;
        store.SetValue(&KEY_ID, &PROPVARIANT::from(ID))?;
        store.Commit()?;
        l.cast::<IPersistFile>()?.Save(&HSTRING::from(at.as_os_str()), true)
    }
}

pub fn install(dir: &Path, s: &mut Settings) -> Result<(), String> {
    let program = super::settle(dir, PROGRAM, || link::end(dir))?;
    let icon = picture(&dir.join("bin"), s);
    let art = art::of(s).file;
    if std::fs::read(&icon).ok().as_deref() != Some(art) {
        std::fs::write(&icon, art).map_err(|e| format!("无法安装启动器：{e}"))?;
    }
    for p in pins().iter().map(PathBuf::as_path).chain(s.icon.as_deref().map(Path::new)) {
        if let Err(e) = paint(p, &program, &icon) {
            eprintln!("{}：{e}", p.display());
        }
    }
    if s.plain {
        return Ok(());
    }
    if s.icon.as_ref().is_some_and(|i| leads(Path::new(i)).is_some_and(|p| same(&p, &program))) {
        return Ok(());
    }
    let menu = unsafe { text(SHGetKnownFolderPath(&FOLDERID_Programs, KNOWN_FOLDER_FLAG(0), Some(HANDLE::default()))) }.ok_or("找不到开始菜单")?;
    // Another program may have one with this name.
    let title = super::title(s);
    let free = |p: &PathBuf| !p.exists() || leads(p).is_some_and(|l| same(&l, &program));
    let at = [title.to_string(), format!("AnyPath {title}")].map(|n| Path::new(&menu).join(n + ".lnk")).into_iter().find(free).ok_or("开始菜单里已有同名的快捷方式")?;
    shortcut(&at, &program, &icon).map_err(|e| format!("无法添加图标：{e}"))?;
    // So that the Start menu takes it up at once.
    let path = HSTRING::from(at.as_os_str());
    unsafe { SHChangeNotify(SHCNE_CREATE, SHCNF_PATHW | SHCNF_FLUSHNOWAIT, Some(path.as_ptr().cast()), None) };
    s.icon = Some(at.to_string_lossy().into_owned());
    Ok(())
}
pub fn remove(_: &Path, s: &mut Settings) -> Result<(), String> {
    match s.icon.take() {
        Some(i) if Path::new(&i).exists() => std::fs::remove_file(i).map_err(|e| format!("无法移除图标：{e}")),
        _ => Ok(()),
    }
}

/// The variables a program started by the user would have.
fn variables() -> Vec<(String, String)> {
    let mut out = Vec::new();
    unsafe {
        let (mut token, mut block) = (HANDLE::default(), std::ptr::null_mut());
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &mut token).is_err() {
            return out;
        }
        if CreateEnvironmentBlock(&mut block, Some(token), false).is_ok() {
            let mut p = block as *const u16;
            while *p != 0 {
                let line = PCWSTR(p);
                let n = line.len();
                // Names such as =C: hold the current directories of drives.
                if let Some((k, v)) = String::from_utf16_lossy(line.as_wide()).split_once('=').filter(|(k, _)| !k.is_empty()) {
                    out.push((k.to_string(), v.to_string()));
                }
                p = p.add(n + 1);
            }
            let _ = DestroyEnvironmentBlock(block);
        }
        let _ = windows::Win32::Foundation::CloseHandle(token);
    }
    out
}
pub fn launch(dir: &Path, _: &Settings, word: &str) -> Result<(), String> {
    let mut clean = variables();
    if clean.is_empty() {
        clean = std::env::vars().filter(|(k, _)| !k.to_uppercase().starts_with("ANYPATH") && !k.to_uppercase().ends_with("_PROXY")).collect();
    }
    super::start(&dir.join("bin").join(PROGRAM), word, clean)
}

/// Only the user can pin to the taskbar.
pub fn docked(_: &Settings) -> Option<bool> {
    None
}
pub fn dock(_: &Settings) -> Result<(), String> {
    Err("当前系统不支持".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_out_what_is_no_program() {
        for (n, i, f) in [("Uninstall Git", "x", ""), ("卸载微信", "x", ""), ("Docs", "https://a", ""), ("Help", "x", r"C:\a\help.CHM"), ("Foo", "x", r"C:\a\unins000.exe")] {
            assert!(noise(n, i, f), "{n}");
        }
        assert!(!noise("微信", "x", r"C:\WeChat\WeChat.exe") && !noise("Settings", "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel", ""));
    }
}
