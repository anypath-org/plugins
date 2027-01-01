use super::{Screen, tidy};
use core_graphics::display::CGDisplay;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use objc2::rc::{Retained, autoreleasepool};
use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSPasteboard, NSView, NSWindow, NSWindowAnimationBehavior, NSWindowCollectionBehavior};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSString};
use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::path::{Path, PathBuf};
use winit::dpi::{LogicalPosition, Position};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS, MonitorHandleExtMacOS, WindowAttributesExtMacOS};
use winit::window::{Window, WindowAttributes};

pub fn event_loop<T: 'static>(b: &mut EventLoopBuilder<T>) {
    b.with_activation_policy(ActivationPolicy::Accessory);
    b.with_default_menu(false);
    b.with_activate_ignoring_other_apps(false);
}
/// A window with a title bar that does not show, for its corners and shadow.
pub fn attributes(a: WindowAttributes) -> WindowAttributes {
    a.with_titlebar_transparent(true).with_title_hidden(true).with_titlebar_buttons_hidden(true).with_fullsize_content_view(true).with_accepts_first_mouse(true)
}
fn ns_window(w: &Window) -> Option<Retained<NSWindow>> {
    match w.window_handle().ok()?.as_raw() {
        RawWindowHandle::AppKit(h) => unsafe { h.ns_view.cast::<NSView>().as_ref() }.window(),
        _ => None,
    }
}
pub fn prepare(w: &Window) {
    if let Some(n) = ns_window(w) {
        n.setAnimationBehavior(NSWindowAnimationBehavior::None);
        // Opens in the space the user is in, also beside a full screen.
        n.setCollectionBehavior(NSWindowCollectionBehavior::MoveToActiveSpace | NSWindowCollectionBehavior::FullScreenAuxiliary | NSWindowCollectionBehavior::IgnoresCycle);
    }
}

pub fn show(w: &Window, paint: impl FnOnce()) {
    paint();
    if let Some(m) = MainThreadMarker::new() {
        NSApplication::sharedApplication(m).unhideWithoutActivation();
    }
    w.set_visible(true);
}
/// Gives the keyboard back to the program before.
pub fn hide(w: &Window) {
    w.set_visible(false);
    if let Some(m) = MainThreadMarker::new() {
        NSApplication::sharedApplication(m).hide(None);
    }
}
pub fn focused(w: &Window) -> bool {
    w.has_focus()
}

pub fn pointer() -> (f64, f64) {
    CGEventSource::new(CGEventSourceStateID::CombinedSessionState).and_then(CGEvent::new).map(|e| (e.location().x, e.location().y)).unwrap_or_default()
}
pub fn screen(m: &MonitorHandle) -> Screen {
    let b = CGDisplay::new(m.native_id()).bounds();
    Screen { x: b.origin.x, y: b.origin.y, w: b.size.width, h: b.size.height, scale: m.scale_factor(), unit: 1.0 }
}
pub fn position(x: f64, y: f64) -> Position {
    LogicalPosition::new(x, y).into()
}

/// Puts a file on the clipboard, as the Finder does.
pub fn copy_file(path: &Path) -> Result<(), String> {
    arboard::Clipboard::new().and_then(|mut c| c.set().file_list(&[path])).map_err(|e| format!("剪贴板不可用：{e}"))
}
/// The data of an animation, which some programs leave as it is.
pub fn animation() -> Option<Vec<u8>> {
    autoreleasepool(|_| NSPasteboard::generalPasteboard().dataForType(&NSString::from_str("com.compuserve.gif")).map(|d| d.to_vec()))
}
pub fn files() -> Vec<PathBuf> {
    arboard::Clipboard::new().and_then(|mut c| c.get().file_list()).unwrap_or_default()
}

/// What is written in a picture, by the system's own reader.
pub fn recognise(png: &[u8]) -> Result<String, String> {
    // Without a usable graphics chip, as in a virtual machine, only the
    // processor can do it.
    read(png, false).or_else(|e| read(png, true).map_err(|_| e))
}
fn read(png: &[u8], processor: bool) -> Result<String, String> {
    autoreleasepool(|_| {
        let request = VNRecognizeTextRequest::new();
        request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        request.setUsesLanguageCorrection(true);
        request.setRecognitionLanguages(&NSArray::from_retained_slice(&["zh-Hans", "zh-Hant", "en-US"].map(NSString::from_str)));
        if processor {
            #[allow(deprecated)]
            unsafe {
                request.setUsesCPUOnly(true)
            };
        }
        let handler = VNImageRequestHandler::initWithData_options(VNImageRequestHandler::alloc(), &NSData::with_bytes(png), &NSDictionary::new());
        let list: Retained<NSArray<VNRequest>> = NSArray::from_slice(&[request.as_ref()]);
        handler.performRequests_error(&list).map_err(|e| e.localizedDescription().to_string())?;
        let mut out = String::new();
        for seen in request.results().iter().flat_map(|r| r.iter()) {
            if let Some(best) = seen.topCandidates(1).firstObject() {
                out.push_str(&best.string().to_string());
                out.push('\n');
            }
        }
        Ok(tidy(&out))
    })
}
