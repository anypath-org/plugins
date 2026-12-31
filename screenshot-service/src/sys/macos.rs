use super::{Mon, Role, from_bgra};
use crate::img::{Img, Rect};
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_graphics::access::ScreenCaptureAccess;
use core_graphics::display::CGDisplay;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGRect, CGSize};
use core_graphics::window::*;
use core_graphics::base::{kCGBitmapByteOrder32Little, kCGImageAlphaNoneSkipFirst, kCGRenderingIntentDefault};
use core_graphics::color_space::CGColorSpace;
use core_graphics::data_provider::CGDataProvider;
use core_graphics::image::CGImage;
use foreign_types::ForeignType;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSView, NSWindow, NSWindowAnimationBehavior, NSWindowCollectionBehavior, NSWorkspace};
use objc2_quartz_core::{CALayer, CATransaction};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::{Path, PathBuf};
use std::process::Command;
use winit::dpi::{LogicalPosition, LogicalSize, Position, Size};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS, MonitorHandleExtMacOS, WindowAttributesExtMacOS};
use winit::window::{Window, WindowAttributes};

pub const NAME: &str = "macos";

/// No icon in the Dock and no menu: the program belongs to AnyPath.
pub fn event_loop<T: 'static>(b: &mut EventLoopBuilder<T>) {
    b.with_activation_policy(ActivationPolicy::Accessory);
    b.with_default_menu(false);
    b.with_activate_ignoring_other_apps(false);
}

pub fn focus(w: &Window) {
    w.focus_window();
}

/// The system's hotkeys, which need no permission and work whichever
/// program has the keyboard.
mod carbon {
    use std::ffi::c_void;
    #[repr(C, packed(2))]
    #[derive(Clone, Copy)]
    pub struct Pair(pub u32, pub u32);
    pub type Handler = extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> i32;
    #[link(name = "Carbon", kind = "framework")]
    unsafe extern "C" {
        pub fn GetApplicationEventTarget() -> *mut c_void;
        pub fn InstallEventHandler(target: *mut c_void, handler: Handler, count: usize, kinds: *const Pair, data: *mut c_void, out: *mut *mut c_void) -> i32;
        pub fn RegisterEventHotKey(code: u32, modifiers: u32, id: Pair, target: *mut c_void, options: u32, out: *mut *mut c_void) -> i32;
        pub fn UnregisterEventHotKey(key: *mut c_void) -> i32;
    }
}
extern "C" fn hotkey(_: *mut std::ffi::c_void, _: *mut std::ffi::c_void, _: *mut std::ffi::c_void) -> i32 {
    super::escaped();
    0
}
/// Takes Escape from whichever program has the keyboard. Main thread only.
pub fn hold_escape(on: bool) {
    use std::cell::Cell;
    use std::ptr::null_mut;
    thread_local! {
        static HELD: Cell<*mut std::ffi::c_void> = const { Cell::new(null_mut()) };
        static READY: Cell<bool> = const { Cell::new(false) };
    }
    unsafe {
        let old = HELD.replace(null_mut());
        if !old.is_null() {
            carbon::UnregisterEventHotKey(old);
        }
        if !on {
            return;
        }
        let target = carbon::GetApplicationEventTarget();
        if !READY.replace(true) {
            // kEventClassKeyboard, kEventHotKeyPressed
            let kind = carbon::Pair(u32::from_be_bytes(*b"keyb"), 5);
            carbon::InstallEventHandler(target, hotkey, 1, &kind, null_mut(), null_mut());
        }
        let mut key = null_mut();
        // kVK_Escape
        if carbon::RegisterEventHotKey(53, 0, carbon::Pair(u32::from_be_bytes(*b"shot"), 1), target, 0, &mut key) == 0 {
            HELD.set(key);
        }
    }
}

pub fn monitor(m: &MonitorHandle) -> Mon {
    let b = CGDisplay::new(m.native_id()).bounds();
    let scale = m.scale_factor();
    Mon {
        x: b.origin.x,
        y: b.origin.y,
        w: (b.size.width * scale).round() as usize,
        h: (b.size.height * scale).round() as usize,
        scale,
    }
}

pub fn place(m: &Mon, r: Rect) -> (Position, Size) {
    let s = m.scale;
    (
        LogicalPosition::new(m.x + r.x as f64 / s, m.y + r.y as f64 / s).into(),
        LogicalSize::new(r.w.max(1) as f64 / s, r.h.max(1) as f64 / s).into(),
    )
}

type Info = CFDictionary<CFString, CFType>;
fn list() -> Vec<Info> {
    let Some(all) = copy_window_info(kCGWindowListOptionOnScreenOnly, kCGNullWindowID) else { return Vec::new() };
    all.iter().map(|d| unsafe { Info::wrap_under_get_rule(*d as _) }).collect()
}
fn number(d: &Info, key: core_foundation::string::CFStringRef) -> Option<i64> {
    let key = unsafe { CFString::wrap_under_get_rule(key) };
    d.find(&key)?.downcast::<CFNumber>()?.to_i64()
}
fn ours(d: &Info) -> bool {
    number(d, unsafe { kCGWindowOwnerPID }) == Some(std::process::id() as i64)
}

/// Reads part of a display without our own windows.
pub fn capture(m: &Mon, r: Rect) -> Result<Img, String> {
    if r.is_empty() {
        return Err("截图区域为空".into());
    }
    let s = m.scale;
    let area = CGRect::new(
        &CGPoint::new(m.x + r.x as f64 / s, m.y + r.y as f64 / s),
        &CGSize::new(r.w as f64 / s, r.h as f64 / s),
    );
    let windows = list();
    let image = if windows.iter().any(ours) {
        // The array holds the numbers themselves, not objects.
        let ids: Vec<*const std::ffi::c_void> =
            windows.iter().filter(|d| !ours(d)).filter_map(|d| number(d, unsafe { kCGWindowNumber })).map(|n| n as usize as *const _).collect();
        let ids: CFArray = unsafe {
            TCFType::wrap_under_create_rule(core_foundation::array::CFArrayCreate(
                std::ptr::null(),
                ids.as_ptr(),
                ids.len() as isize,
                std::ptr::null(),
            ))
        };
        create_image_from_array(area, ids, kCGWindowImageBestResolution)
    } else {
        create_image(area, kCGWindowListOptionOnScreenOnly, kCGNullWindowID, kCGWindowImageBestResolution)
    }
    .ok_or("系统没有返回屏幕画面，请检查录屏权限")?;
    let (w, h) = (image.width(), image.height());
    if w == 0 || h == 0 || image.bits_per_pixel() != 32 {
        return Err("系统返回的屏幕画面无效".into());
    }
    let img = from_bgra(image.data().bytes(), image.bytes_per_row(), w, h);
    // With displays of different scale the system may answer in the larger.
    Ok(img.resize(r.w as usize, r.h as usize))
}

/// Windows of other programs on a display, frontmost first.
pub fn windows(m: &Mon) -> Vec<Rect> {
    let s = m.scale;
    list()
        .iter()
        // Layer 0 holds ordinary windows; the menu bar and Dock are above.
        .filter(|d| !ours(d) && number(d, unsafe { kCGWindowLayer }) == Some(0))
        .filter_map(|d| {
            let key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
            let bounds = d.find(&key)?.downcast::<CFDictionary>()?;
            let b = CGRect::from_dict_representation(&bounds)?;
            let r = Rect::new(
                ((b.origin.x - m.x) * s).round() as i32,
                ((b.origin.y - m.y) * s).round() as i32,
                (b.size.width * s).round() as i32,
                (b.size.height * s).round() as i32,
            );
            (r.w > 16 && r.h > 16 && !r.clip(&m.rect()).is_empty()).then_some(r)
        })
        .collect()
}

pub fn pointer() -> (f64, f64) {
    CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
        .and_then(CGEvent::new)
        .map(|e| (e.location().x, e.location().y))
        .unwrap_or_default()
}

fn ns_window(w: &Window) -> Option<Retained<NSWindow>> {
    match w.window_handle().ok()?.as_raw() {
        RawWindowHandle::AppKit(h) => unsafe { h.ns_view.cast::<NSView>().as_ref() }.window(),
        _ => None,
    }
}

pub fn attributes(a: WindowAttributes, _: Role) -> WindowAttributes {
    a.with_has_shadow(false).with_accepts_first_mouse(true)
}

pub fn show(w: &Window, role: Role, paint: impl FnOnce()) {
    paint();
    if let Some(n) = ns_window(w) {
        // The system lets new windows grow into place, which looks as if the
        // screen itself did.
        n.setAnimationBehavior(NSWindowAnimationBehavior::None);
        // Above the menu bar and the Dock, in every space, also beside a
        // program in full screen.
        n.setLevel(if role == Role::Overlay { 1000 } else { 1001 });
        n.setCollectionBehavior(NSWindowCollectionBehavior::CanJoinAllSpaces | NSWindowCollectionBehavior::FullScreenAuxiliary | NSWindowCollectionBehavior::Stationary | NSWindowCollectionBehavior::IgnoresCycle);
        if role == Role::Float {
            // Shows without becoming the active program.
            n.orderFrontRegardless();
            return;
        }
    }
    w.set_visible(true);
}
/// A picture as large as the display, in pieces. The system takes a whole
/// image at a time, and one of a whole display is too much for every movement
/// of the pointer; this way it gets only the pieces that changed.
pub struct Tiles {
    root: Retained<CALayer>,
    scale: f64,
    tiles: Vec<(Rect, Retained<CALayer>)>,
}
const TILE: usize = 256;
impl Tiles {
    pub fn new(w: &Window) -> Option<Self> {
        let RawWindowHandle::AppKit(h) = w.window_handle().ok()?.as_raw() else { return None };
        let view = unsafe { h.ns_view.cast::<NSView>().as_ref() };
        view.setWantsLayer(true);
        Some(Self { root: view.layer()?, scale: w.scale_factor(), tiles: Vec::new() })
    }
    fn cut(&mut self, img: &Img) {
        // Whether the layer counts from the top.
        let down = self.root.contentsAreFlipped();
        let s = self.scale;
        for y in (0..img.h).step_by(TILE) {
            for x in (0..img.w).step_by(TILE) {
                let r = Rect::new(x as i32, y as i32, TILE as i32, TILE as i32).clip(&img.rect());
                let l = CALayer::new();
                let top = if down { r.y } else { img.h as i32 - r.bottom() };
                l.setFrame(objc2_foundation::NSRect::new(
                    objc2_foundation::NSPoint::new(r.x as f64 / s, top as f64 / s),
                    objc2_foundation::NSSize::new(r.w as f64 / s, r.h as f64 / s),
                ));
                l.setContentsScale(s);
                l.setOpaque(true);
                self.root.addSublayer(&l);
                self.tiles.push((r, l));
            }
        }
    }
    pub fn show(&mut self, img: &Img, changed: &[Rect]) {
        CATransaction::begin();
        // Otherwise every change fades in.
        CATransaction::setDisableActions(true);
        let first = self.tiles.is_empty();
        if first {
            self.cut(img);
        }
        let space = CGColorSpace::create_device_rgb();
        for (r, layer) in &self.tiles {
            if !first && changed.iter().all(|c| c.clip(r).is_empty()) {
                continue;
            }
            let (w, h) = (r.w as usize, r.h as usize);
            let mut data = Vec::with_capacity(w * h * 4);
            for y in r.y as usize..r.bottom() as usize {
                for p in img.row(y)[r.x as usize * 4..r.right() as usize * 4].chunks_exact(4) {
                    data.extend_from_slice(&[p[2], p[1], p[0], 255]);
                }
            }
            let data = CGDataProvider::from_buffer(std::sync::Arc::new(data));
            let image = CGImage::new(w, h, 8, 32, w * 4, &space, kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst, &data, false, kCGRenderingIntentDefault);
            // The layer keeps the image.
            unsafe { layer.setContents(Some(&*(image.as_ptr() as *const AnyObject))) };
        }
        CATransaction::commit();
    }
}

pub fn show_page(w: &Window) {
    w.set_visible(true);
}

pub struct Front(Option<Retained<NSRunningApplication>>);
pub fn front() -> Front {
    Front(NSWorkspace::sharedWorkspace().frontmostApplication())
}
impl Front {
    pub fn restore(&self) {
        if let Some(app) = &self.0
            && app.processIdentifier() != std::process::id() as i32
        {
            app.activateWithOptions(NSApplicationActivationOptions::empty());
        }
    }
}

pub fn settle() {
    std::thread::sleep(std::time::Duration::from_millis(120));
}

/// A running program may not notice that it was allowed; a fresh one does.
pub const CHECK: &str = "check-permission";
pub fn preflight() -> bool {
    ScreenCaptureAccess.preflight()
}
pub fn permitted() -> bool {
    if preflight() {
        return true;
    }
    let fresh = std::env::current_exe().ok().and_then(|p| Command::new(p).arg(CHECK).status().ok()).is_some_and(|s| s.success());
    if fresh {
        crate::restart();
    }
    false
}
/// Puts the program on the list in System Settings and lets the system ask.
pub fn ask_permission() {
    ScreenCaptureAccess.request();
}
pub fn open_permission() {
    let _ = Command::new("/usr/bin/open").arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture").status();
}

fn run(args: &[&std::ffi::OsStr], failed: &str) -> Result<(), String> {
    match Command::new("/usr/bin/open").args(args).status() {
        Ok(s) if s.success() => Ok(()),
        _ => Err(failed.into()),
    }
}
pub fn open(path: &Path) -> Result<(), String> {
    run(&[path.as_os_str()], "未能打开文件")
}
pub fn reveal(path: &Path) -> Result<(), String> {
    run(&["-R".as_ref(), path.as_os_str()], "未能打开所在目录")
}
pub fn pictures() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Pictures")
}
