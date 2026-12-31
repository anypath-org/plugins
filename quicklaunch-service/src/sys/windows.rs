use super::{App, Screen};
use crate::config::Settings;
use crate::img::Pic;
use crate::link;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{HANDLE, HWND, POINT, PROPERTYKEY, SIZE};
use windows::Win32::Globalization::GetUserDefaultUILanguage;
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAK, DWMWA_TRANSITIONS_FORCEDISABLED, DwmSetWindowAttribute};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Security::{TOKEN_DUPLICATE, TOKEN_QUERY};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::*;
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::{HSTRING, Interface, PCWSTR, PWSTR, w};
use winit::dpi::{PhysicalPosition, Position};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::windows::{CornerPreference, IconExtWindows, WindowAttributesExtWindows};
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
    let icon = data().and_then(|d| Icon::from_path(d.join("bin/quicklaunch.ico"), None).ok());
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

/// What the Start menu lists: programs and apps from the store.
pub fn apps() -> Vec<App> {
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
            if id == ID || name.is_empty() || noise(&name, &id, &file) {
                continue;
            }
            let other = Path::new(&file).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            out.push(App { target: format!("{APPS}{id}"), id, name, other });
        }
    }
    out
}

pub fn icon(target: &str, size: usize) -> Option<Pic> {
    if target.contains("://") {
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
        // Without any transparency it is one from before there was any.
        let flat = px.chunks_exact(4).all(|p| p[3] == 0);
        for p in px.chunks_exact_mut(4) {
            p.swap(0, 2);
            if flat {
                p[3] = 255;
            }
        }
        Some(Pic { size, px })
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
    let icon = program.with_extension("ico");
    let art = include_bytes!("../../art/icon.ico");
    if std::fs::read(&icon).ok().as_deref() != Some(art.as_slice()) {
        std::fs::write(&icon, art).map_err(|e| format!("无法安装启动器：{e}"))?;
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
