use super::{Mon, Role, from_bgra};
use crate::img::{Img, Rect};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::{Path, PathBuf};
use windows_sys::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows_sys::Win32::Graphics::Dwm::{DWMWA_CLOAK, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DWMWA_TRANSITIONS_FORCEDISABLED, DwmFlush, DwmGetWindowAttribute, DwmSetWindowAttribute};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::Shell::{FOLDERID_Pictures, SHGetKnownFolderPath, ShellExecuteW};
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use winit::dpi::{PhysicalPosition, PhysicalSize, Position, Size};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::windows::{EventLoopBuilderExtWindows, WindowAttributesExtWindows};
use winit::window::{Window, WindowAttributes};

pub const NAME: &str = "windows";

/// The number of our only hotkey.
const ESCAPE: i32 = 1;
pub fn event_loop<T: 'static>(b: &mut EventLoopBuilder<T>) {
    // A hotkey without a window arrives in the queue of the thread.
    b.with_msg_hook(|m| {
        let m = unsafe { &*(m as *const MSG) };
        let ours = m.message == WM_HOTKEY && m.hwnd.is_null() && m.wParam == ESCAPE as usize;
        if ours {
            super::escaped();
        }
        ours
    });
}
/// Takes Escape from whichever program has the keyboard. Where another
/// program holds it already, only a window with the keyboard gets it.
pub fn hold_escape(on: bool) {
    unsafe {
        if on {
            RegisterHotKey(std::ptr::null_mut(), ESCAPE, MOD_NOREPEAT, VK_ESCAPE as u32);
        } else {
            UnregisterHotKey(std::ptr::null_mut(), ESCAPE);
        }
    }
}
/// Gives a window the keyboard. winit's own way does nothing for a window
/// that `show` made visible.
pub fn focus(w: &Window) {
    let Some(hwnd) = handle(w) else { return };
    unsafe {
        if GetForegroundWindow() == hwnd || SetForegroundWindow(hwnd) != 0 && GetForegroundWindow() == hwnd {
            return;
        }
        // The system lets only the program that got the last key do so.
        let alt = |flags| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VK_LMENU, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } },
        };
        let keys = [alt(KEYEVENTF_EXTENDEDKEY), alt(KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP)];
        SendInput(2, keys.as_ptr(), size_of::<INPUT>() as i32);
        SetForegroundWindow(hwnd);
    }
}

pub fn monitor(m: &MonitorHandle) -> Mon {
    let (p, s) = (m.position(), m.size());
    Mon { x: p.x as f64, y: p.y as f64, w: s.width as usize, h: s.height as usize, scale: m.scale_factor() }
}

/// Position and size of a window that covers `r` of a display.
pub fn place(m: &Mon, r: Rect) -> (Position, Size) {
    (
        PhysicalPosition::new(m.x as i32 + r.x, m.y as i32 + r.y).into(),
        PhysicalSize::new(r.w.max(1) as u32, r.h.max(1) as u32).into(),
    )
}

/// Reads part of a display. Windows excluded from capture are left out.
pub fn capture(m: &Mon, r: Rect) -> Result<Img, String> {
    let (w, h) = (r.w, r.h);
    if w <= 0 || h <= 0 {
        return Err("截图区域为空".into());
    }
    unsafe {
        let screen = GetDC(std::ptr::null_mut());
        let dc = CreateCompatibleDC(screen);
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..std::mem::zeroed()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        let mut out = Err(());
        if !bitmap.is_null() && !bits.is_null() {
            let old = SelectObject(dc, bitmap);
            if BitBlt(dc, 0, 0, w, h, screen, m.x as i32 + r.x, m.y as i32 + r.y, SRCCOPY) != 0 {
                GdiFlush();
                let stride = w as usize * 4;
                let data = std::slice::from_raw_parts(bits as *const u8, stride * h as usize);
                out = Ok(from_bgra(data, stride, w as usize, h as usize));
            }
            SelectObject(dc, old);
            DeleteObject(bitmap);
        }
        DeleteDC(dc);
        ReleaseDC(std::ptr::null_mut(), screen);
        // Fails on the secure desktop (lock screen, UAC prompt).
        out.map_err(|_| "系统不允许截取当前画面".into())
    }
}

unsafe extern "system" fn collect(hwnd: HWND, list: LPARAM) -> i32 {
    unsafe {
        (*(list as *mut Vec<HWND>)).push(hwnd);
    }
    1
}
/// Visible windows of other programs on a display, frontmost first.
pub fn windows(m: &Mon) -> Vec<Rect> {
    let mut all: Vec<HWND> = Vec::new();
    unsafe {
        EnumWindows(Some(collect), &mut all as *mut _ as LPARAM);
        let shell = GetShellWindow();
        all.into_iter()
            .filter(|w| {
                let (mut pid, mut cloaked) = (0u32, 0u32);
                GetWindowThreadProcessId(*w, &mut pid);
                DwmGetWindowAttribute(*w, DWMWA_CLOAKED as u32, &mut cloaked as *mut _ as _, 4);
                let style = GetWindowLongPtrW(*w, GWL_EXSTYLE) as u32;
                IsWindowVisible(*w) != 0 && IsIconic(*w) == 0 && cloaked == 0 && *w != shell && pid != std::process::id() && style & WS_EX_TRANSPARENT == 0
            })
            .filter_map(|w| {
                let mut r: RECT = std::mem::zeroed();
                // Without the invisible border that resizes the window.
                if DwmGetWindowAttribute(w, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut r as *mut _ as _, size_of::<RECT>() as u32) != 0 {
                    GetWindowRect(w, &mut r);
                }
                let r = Rect::new(r.left - m.x as i32, r.top - m.y as i32, r.right - r.left, r.bottom - r.top);
                (r.w > 8 && r.h > 8 && !r.clip(&m.rect()).is_empty()).then_some(r)
            })
            .collect()
    }
}

pub fn pointer() -> (f64, f64) {
    let mut p = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut p) };
    (p.x as f64, p.y as f64)
}

fn handle(w: &Window) -> Option<HWND> {
    match w.window_handle().ok()?.as_raw() {
        RawWindowHandle::Win32(h) => Some(h.hwnd.get() as HWND),
        _ => None,
    }
}

pub fn attributes(a: WindowAttributes, _: Role) -> WindowAttributes {
    a.with_skip_taskbar(true)
}

/// Gives a window that is still hidden its final style, paints and shows it.
pub fn show(w: &Window, role: Role, paint: impl FnOnce()) {
    let Some(hwnd) = handle(w) else { return };
    let (p, s) = (w.outer_position().unwrap_or_default(), w.inner_size());
    unsafe {
        // A plain popup: other styles have a least width and rounded corners.
        SetWindowLongPtrW(hwnd, GWL_STYLE, (WS_POPUP | WS_CLIPSIBLINGS | WS_CLIPCHILDREN) as isize);
        let on: i32 = 1;
        DwmSetWindowAttribute(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED as u32, &on as *const _ as _, 4);
        // A hidden window cannot be painted; a cloaked one can.
        DwmSetWindowAttribute(hwnd, DWMWA_CLOAK as u32, &on as *const _ as _, 4);
        let mut flags = SWP_FRAMECHANGED;
        if role == Role::Float {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize);
            // Windows 10 2004 and later; older ones ignore it.
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            flags |= SWP_NOACTIVATE;
        }
        SetWindowPos(hwnd, HWND_TOPMOST, p.x, p.y, s.width as i32, s.height as i32, flags);
    }
    // The device program starts us with hidden windows, which the first call
    // to ShowWindow of a process takes over; the second one counts.
    appear(hwnd, role == Role::Overlay);
    paint();
    let off: i32 = 0;
    unsafe { DwmSetWindowAttribute(hwnd, DWMWA_CLOAK as u32, &off as *const _ as _, 4) };
}
fn appear(hwnd: HWND, active: bool) {
    let how = if active { SW_SHOW } else { SW_SHOWNOACTIVATE };
    unsafe {
        ShowWindow(hwnd, how);
        ShowWindow(hwnd, how);
    }
}
/// Shows an ordinary window.
pub fn show_page(w: &Window) {
    w.set_visible(true);
    if let Some(h) = handle(w) {
        appear(h, true);
    }
}

/// The program the user works with, to give the keyboard back to.
pub struct Front(HWND);
pub fn front() -> Front {
    Front(unsafe { GetForegroundWindow() })
}
impl Front {
    pub fn restore(&self) {
        if !self.0.is_null() {
            unsafe { SetForegroundWindow(self.0) };
        }
    }
}

/// Waits until closed windows are off the screen.
pub fn settle() {
    unsafe {
        DwmFlush();
        DwmFlush();
    }
}

pub fn permitted() -> bool {
    true
}
pub fn ask_permission() {}
pub fn open_permission() {}

fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.encode_wide().chain([0]).collect()
}
pub fn open(path: &Path) -> Result<(), String> {
    let (verb, file) = (wide("open".as_ref()), wide(path.as_os_str()));
    let r = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
    if r as usize > 32 { Ok(()) } else { Err("未能打开文件".into()) }
}
pub fn reveal(path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // Explorer reads its own command line; a path holds no quotes.
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{}\"", path.display()))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("未能打开所在目录：{e}"))
}
pub fn pictures() -> PathBuf {
    unsafe {
        let mut p = std::ptr::null_mut();
        let found = SHGetKnownFolderPath(&FOLDERID_Pictures, 0, std::ptr::null_mut(), &mut p) == 0 && !p.is_null();
        let out = found.then(|| {
            let n = (0..).take_while(|i| *p.add(*i) != 0).count();
            use std::os::windows::ffi::OsStringExt;
            PathBuf::from(std::ffi::OsString::from_wide(std::slice::from_raw_parts(p, n)))
        });
        CoTaskMemFree(p as _);
        out.unwrap_or_else(|| PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default()).join("Pictures"))
    }
}
