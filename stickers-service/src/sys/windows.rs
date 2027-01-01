use super::{Screen, tidy};
use clipboard_win::{formats, raw};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::Path;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAK, DWMWA_TRANSITIONS_FORCEDISABLED, DwmSetWindowAttribute};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetForegroundWindow};
use windows::core::HSTRING;
use winit::dpi::{PhysicalPosition, Position};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::windows::{CornerPreference, WindowAttributesExtWindows};
use winit::window::{Window, WindowAttributes};

pub fn event_loop<T: 'static>(_: &mut EventLoopBuilder<T>) {}
pub fn attributes(a: WindowAttributes) -> WindowAttributes {
    a.with_decorations(false).with_corner_preference(CornerPreference::Round).with_skip_taskbar(true)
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

/// Puts a file on the clipboard, as the Explorer does.
pub fn copy_file(path: &Path) -> Result<(), String> {
    let failed = |e| format!("剪贴板不可用：{e}");
    let _open = clipboard_win::Clipboard::new_attempts(10).map_err(failed)?;
    raw::empty().map_err(failed)?;
    raw::set_file_list(&[path.to_string_lossy()]).map_err(failed)
}
/// The data of an animation, which some programs leave as it is.
pub fn animation() -> Option<Vec<u8>> {
    let _open = clipboard_win::Clipboard::new_attempts(10).ok()?;
    for name in ["GIF", "image/gif"] {
        let mut out = Vec::new();
        if let Some(f) = clipboard_win::register_format(name)
            && raw::get_vec(f.get(), &mut out).is_ok()
            && !out.is_empty()
        {
            return Some(out);
        }
    }
    None
}
pub fn files() -> Vec<std::path::PathBuf> {
    let Ok(_open) = clipboard_win::Clipboard::new_attempts(10) else { return Vec::new() };
    let mut out = Vec::new();
    if raw::is_format_avail(formats::CF_HDROP) {
        let _ = raw::get_file_list_path(&mut out);
    }
    out
}

/// What is written in a picture, by the system's own reader.
pub fn recognise(png: &[u8]) -> Result<String, String> {
    fn read(png: &[u8]) -> windows::core::Result<String> {
        let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
        let engine = ["zh-Hans-CN", "zh-Hant-TW"]
            .iter()
            .find_map(|l| {
                let l = Language::CreateLanguage(&HSTRING::from(*l)).ok()?;
                OcrEngine::IsLanguageSupported(&l).ok()?.then(|| OcrEngine::TryCreateFromLanguage(&l).ok())?
            })
            .map_or_else(OcrEngine::TryCreateFromUserProfileLanguages, Ok)?;
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(png)?;
        writer.StoreAsync()?.join()?;
        writer.DetachStream()?;
        stream.Seek(0)?;
        let picture = BitmapDecoder::CreateAsync(&stream)?.join()?.GetSoftwareBitmapConvertedAsync(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Premultiplied)?.join()?;
        let lines = engine.RecognizeAsync(&picture)?.join()?.Lines()?;
        let mut out = String::new();
        for l in lines {
            out.push_str(&l.Text()?.to_string_lossy());
            out.push('\n');
        }
        Ok(out)
    }
    read(png).map(|t| tidy(&t)).map_err(|e| e.to_string())
}
