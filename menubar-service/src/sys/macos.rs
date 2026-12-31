//! macOS: the system's list, access to it, and the arrow in the menu bar.
use super::Look;
use crate::core::Port;
use base64::Engine;
use core_foundation::array::CFArray;
use core_foundation::base::{CFType, TCFType};
use core_foundation::data::{CFData, CFDataRef};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_foundation_sys::preferences::{kCFPreferencesAnyHost, kCFPreferencesCurrentUser};
use core_graphics::display::CGDisplay;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::window::{copy_window_info, kCGNullWindowID, kCGWindowLayer, kCGWindowListOptionOnScreenOnly, kCGWindowNumber};
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{AnyThread, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBitmapImageFileType, NSBitmapImageRep, NSDeviceRGBColorSpace, NSFloatingWindowLevel, NSGraphicsContext, NSImage,
    NSModalResponseOK, NSOpenPanel, NSStatusBar, NSStatusItem, NSVariableStatusItemLength, NSWorkspace,
};
use objc2_foundation::{NSData, NSDictionary, NSFileManager, NSObject, NSPoint, NSRect, NSSize, NSString, NSURL, NSURLBookmarkCreationOptions, NSURLBookmarkResolutionOptions};
use std::cell::RefCell;
use std::ffi::{CStr, c_void};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

const DOMAIN: &str = "group.com.apple.controlcenter";
const KEY: &str = "trackedApplications";

// Not public. cfprefsd tells the menu bar about changes made through them;
// one made to the file itself goes unnoticed. As in Barback (MIT).
type Copy = unsafe extern "C" fn(CFStringRef, CFStringRef, CFStringRef, CFStringRef, CFStringRef) -> *const c_void;
type Set = unsafe extern "C" fn(CFStringRef, *const c_void, CFStringRef, CFStringRef, CFStringRef, CFStringRef);
type Sync = unsafe extern "C" fn(CFStringRef, CFStringRef, CFStringRef, CFStringRef) -> u8;

fn symbol(name: &CStr) -> Option<*mut c_void> {
    let p = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    (!p.is_null()).then_some(p)
}
fn functions() -> Option<(Copy, Set, Sync)> {
    static FOUND: OnceLock<Option<(Copy, Set, Sync)>> = OnceLock::new();
    *FOUND.get_or_init(|| unsafe {
        Some((
            std::mem::transmute::<*mut c_void, Copy>(symbol(c"_CFPreferencesCopyValueWithContainer")?),
            std::mem::transmute::<*mut c_void, Set>(symbol(c"_CFPreferencesSetValueWithContainer")?),
            std::mem::transmute::<*mut c_void, Sync>(symbol(c"_CFPreferencesSynchronizeWithContainer")?),
        ))
    })
}

fn container() -> String {
    format!("{}/Library/Group Containers/{DOMAIN}", std::env::var("HOME").unwrap_or_default())
}
fn file() -> String {
    format!("{}/Library/Preferences/{DOMAIN}.plist", container())
}

static BOOKMARK: OnceLock<PathBuf> = OnceLock::new();

pub struct Prefs;
impl Prefs {
    /// Takes up the access given in an earlier run.
    pub fn open(data: &Path) -> Self {
        let _ = BOOKMARK.set(data.join("access.bookmark"));
        if let Some(bytes) = BOOKMARK.get().and_then(|f| std::fs::read(f).ok()) {
            let url = unsafe {
                NSURL::URLByResolvingBookmarkData_options_relativeToURL_bookmarkDataIsStale_error(
                    &NSData::with_bytes(&bytes),
                    NSURLBookmarkResolutionOptions::WithSecurityScope,
                    None,
                    std::ptr::null_mut(),
                )
            };
            match url {
                // Never given back: it is needed as long as the program runs.
                Ok(u) => unsafe {
                    if !u.startAccessingSecurityScopedResource() {
                        eprintln!("the bookmark gives no access");
                    }
                },
                Err(e) => eprintln!("the bookmark did not resolve: {}", e.localizedDescription()),
            }
        }
        Self
    }
}

fn names() -> [CFString; 5] {
    let [user, host] = unsafe { [kCFPreferencesCurrentUser, kCFPreferencesAnyHost].map(|s| CFString::wrap_under_get_rule(s)) };
    [CFString::new(KEY), CFString::new(DOMAIN), user, host, CFString::new(&container())]
}

impl Port for Prefs {
    fn read(&self) -> Option<Vec<u8>> {
        let [key, domain, user, host, container] = names();
        let refs = [&key, &domain, &user, &host, &container].map(|s| s.as_concrete_TypeRef());
        let (copy, _, sync) = functions()?;
        // Apps the system noted since the last read would be missing.
        let v = unsafe {
            sync(refs[1], refs[2], refs[3], refs[4]);
            copy(refs[0], refs[1], refs[2], refs[3], refs[4])
        };
        if v.is_null() {
            return None;
        }
        let v = unsafe { CFType::wrap_under_create_rule(v) };
        Some(v.downcast::<CFData>()?.bytes().to_vec())
    }

    fn write(&self, bytes: &[u8]) {
        let Some((_, set, sync)) = functions() else { return };
        let [key, domain, user, host, container] = names();
        let refs = [&key, &domain, &user, &host, &container].map(|s| s.as_concrete_TypeRef());
        let data = CFData::from_buffer(bytes);
        let value: CFDataRef = data.as_concrete_TypeRef();
        unsafe {
            set(refs[0], value.cast(), refs[1], refs[2], refs[3], refs[4]);
            sync(refs[1], refs[2], refs[3], refs[4]);
        }
    }
}

fn on_main<R: Send>(f: impl FnOnce(MainThreadMarker) -> R + Send) -> R {
    let mut out = None;
    DispatchQueue::main().exec_sync(|| out = Some(f(MainThreadMarker::new().expect("the main queue"))));
    out.expect("it ran")
}

/// Asks for access; true once the list can be read. Not on the main thread.
pub fn grant() -> bool {
    static ASKING: AtomicBool = AtomicBool::new(false);
    if ASKING.swap(true, Ordering::SeqCst) {
        return false;
    }
    // Opening the file makes the system ask; this waits for the answer.
    let _ = std::fs::File::open(file()).map(|mut f| std::io::Read::read(&mut f, &mut [0; 8]));
    let ok = Prefs.read().is_some() || (on_main(choose) && Prefs.read().is_some());
    ASKING.store(false, Ordering::SeqCst);
    ok
}

/// Lets the user pick the file, which gives access to it.
fn choose(main: MainThreadMarker) -> bool {
    let app = NSApplication::sharedApplication(main);
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);
    let panel = NSOpenPanel::openPanel(main);
    let (message, prompt) = if ENGLISH.load(Ordering::Relaxed) {
        ("The file with the menu bar settings is selected. Choose Allow.", "Allow")
    } else {
        ("已选中保存菜单栏设置的文件，点「允许」即可。", "允许") // 原文
    };
    panel.setMessage(Some(&NSString::from_str(message)));
    panel.setPrompt(Some(&NSString::from_str(prompt)));
    panel.setShowsHiddenFiles(true);
    panel.setAllowsMultipleSelection(false);
    panel.setDirectoryURL(Some(&NSURL::fileURLWithPath(&NSString::from_str(&file()))));
    panel.setLevel(NSFloatingWindowLevel);
    if panel.runModal() != NSModalResponseOK {
        return false;
    }
    let Some(url) = panel.URLs().firstObject() else { return false };
    let saved = url.bookmarkDataWithOptions_includingResourceValuesForKeys_relativeToURL_error(NSURLBookmarkCreationOptions::WithSecurityScope, None, None);
    match (saved, BOOKMARK.get()) {
        (Ok(b), Some(f)) => {
            if let Err(e) = std::fs::write(f, b.to_vec()) {
                eprintln!("the bookmark was not saved: {e}");
            }
        }
        (Err(e), _) => eprintln!("no bookmark: {}", e.localizedDescription()),
        _ => {}
    }
    true
}

static ENGLISH: AtomicBool = AtomicBool::new(false);
static FOLDED: AtomicBool = AtomicBool::new(true);

/// Follows the interface, whose language comes with every request.
pub fn language(code: &str) {
    if ENGLISH.swap(code == "en", Ordering::Relaxed) != (code == "en") {
        arrow(FOLDED.load(Ordering::Relaxed));
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    struct Target;
    impl Target {
        #[unsafe(method(clicked:))]
        fn clicked(&self, _: Option<&AnyObject>) {
            // The main thread stays free: others wait for it.
            std::thread::spawn(|| {
                let s = crate::service();
                if let Err(e) = s.toggle() {
                    eprintln!("{e}");
                }
            });
        }
    }
);

thread_local! {
    static ITEM: RefCell<Option<(Retained<NSStatusItem>, Retained<Target>)>> = const { RefCell::new(None) };
}

/// Points the arrow: to the left when there are icons to bring out.
pub fn arrow(folded: bool) {
    FOLDED.store(folded, Ordering::Relaxed);
    DispatchQueue::main().exec_async(|| draw(MainThreadMarker::new().expect("the main queue")));
}

fn draw(main: MainThreadMarker) {
    let folded = FOLDED.load(Ordering::Relaxed);
    let words = match (ENGLISH.load(Ordering::Relaxed), folded) {
        (true, true) => "Show the menu bar icons put away",
        (true, false) => "Put menu bar icons away",
        (false, true) => "展开收起的菜单栏图标", // 原文
        (false, false) => "收起菜单栏图标", // 原文
    };
    ITEM.with_borrow_mut(|item| {
        let (item, _) = item.get_or_insert_with(|| {
            let target: Retained<Target> = unsafe { msg_send![Target::alloc(main), init] };
            let item = NSStatusBar::systemStatusBar().statusItemWithLength(NSVariableStatusItemLength);
            item.setAutosaveName(Some(&NSString::from_str("anypath-menubar")));
            if let Some(b) = item.button(main) {
                unsafe {
                    b.setTarget(Some(&target));
                    b.setAction(Some(sel!(clicked:)));
                }
            }
            (item, target)
        });
        let Some(button) = item.button(main) else { return };
        let words = NSString::from_str(words);
        let name = NSString::from_str(if folded { "chevron.left" } else { "chevron.right" });
        let image = NSImage::imageWithSystemSymbolName_accessibilityDescription(&name, Some(&words));
        button.setImage(image.as_deref());
        button.setToolTip(Some(&words));
    });
}

/// True while the pointer is on the menu bar.
pub fn pointed() -> bool {
    let at = CGEventSource::new(CGEventSourceStateID::CombinedSessionState).and_then(CGEvent::new).map(|e| e.location());
    let (Ok(p), Ok(screens)) = (at, CGDisplay::active_displays()) else { return false };
    let on = |b: core_graphics::geometry::CGRect| p.x >= b.origin.x && p.x < b.origin.x + b.size.width && p.y >= b.origin.y && p.y < b.origin.y + 40.0;
    screens.into_iter().any(|s| on(CGDisplay::new(s).bounds()))
}

/// The open menus, by window number.
pub fn menus() -> Vec<i64> {
    // kCGPopUpMenuWindowLevel
    const MENU: i64 = 101;
    let Some(windows) = copy_window_info(kCGWindowListOptionOnScreenOnly, kCGNullWindowID) else { return vec![] };
    let windows: CFArray<CFDictionary<CFString, CFType>> = unsafe { CFArray::wrap_under_get_rule(windows.as_concrete_TypeRef()) };
    let [layer, number] = unsafe { [kCGWindowLayer, kCGWindowNumber].map(|k| CFString::wrap_under_get_rule(k)) };
    let read = |w: &CFDictionary<CFString, CFType>, k: &CFString| w.find(k).and_then(|v| v.downcast::<CFNumber>()).and_then(|n| n.to_i64());
    windows.iter().filter(|w| read(w, &layer) == Some(MENU)).filter_map(|w| read(&w, &number)).collect()
}

pub fn running() -> Vec<String> {
    NSWorkspace::sharedWorkspace().runningApplications().iter().filter_map(|a| a.bundleIdentifier()).map(|s| s.to_string()).collect()
}

/// None when the app is neither running nor installed.
pub fn look(id: &str) -> Option<Look> {
    let space = NSWorkspace::sharedWorkspace();
    let id = NSString::from_str(id);
    // The system does not find apps by name everywhere, but knows where
    // the running ones are.
    let run = space.runningApplications().iter().find(|a| a.bundleIdentifier().is_some_and(|i| i == id)).and_then(|a| a.bundleURL());
    let path = run.or_else(|| space.URLForApplicationWithBundleIdentifier(&id))?.path()?;
    let name = NSFileManager::defaultManager().displayNameAtPath(&path).to_string();
    let name = name.strip_suffix(".app").unwrap_or(&name).to_string();
    let path = path.to_string();
    let icon = on_main(move |_| picture(&NSString::from_str(&path))).unwrap_or_default();
    Some(Look { name, icon })
}

/// The icon of an app, 48 pixels wide.
fn picture(path: &NSString) -> Option<String> {
    const SIZE: isize = 48;
    let image = NSWorkspace::sharedWorkspace().iconForFile(path);
    let rep = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(),
            std::ptr::null_mut(),
            SIZE,
            SIZE,
            8,
            4,
            true,
            false,
            NSDeviceRGBColorSpace,
            0,
            0,
        )
    }?;
    NSGraphicsContext::saveGraphicsState_class();
    NSGraphicsContext::setCurrentContext(NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep).as_deref());
    image.drawInRect(NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(SIZE as f64, SIZE as f64)));
    NSGraphicsContext::restoreGraphicsState_class();
    let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }?;
    Some(base64::engine::general_purpose::STANDARD.encode(png.to_vec()))
}

pub fn run() -> ! {
    let app = NSApplication::sharedApplication(MainThreadMarker::new().expect("the main thread"));
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    app.run();
    std::process::exit(0)
}
