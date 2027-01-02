use super::{App, Screen, dock as list, quiet};
use crate::art;
use crate::apps::{Done, How, Installed, Removal};
use crate::config::Settings;
use crate::img::Pic;
use crate::link;
use core_graphics::display::CGDisplay;
use core_graphics::event::CGEvent;
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use objc2::rc::{Retained, autoreleasepool};
use objc2::{AnyThread, DefinedClass, MainThreadMarker, define_class, msg_send, sel};
use objc2_app_kit::{NSApplication, NSBitmapImageRep, NSDeviceRGBColorSpace, NSGraphicsContext, NSView, NSWindow, NSWindowAnimationBehavior, NSWindowCollectionBehavior, NSWorkspace};
use objc2_foundation::{NSAppleEventDescriptor, NSAppleEventManager, NSArray, NSDate, NSDictionary, NSError, NSFileManager, NSLocale, NSMetadataItem, NSObject, NSPoint, NSRect, NSSize, NSString, NSURL};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use winit::dpi::{LogicalPosition, Position};
use winit::event_loop::EventLoopBuilder;
use winit::monitor::MonitorHandle;
use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS, MonitorHandleExtMacOS, WindowAttributesExtMacOS};
use winit::window::{Window, WindowAttributes};

/// All a program started by us gets: nothing of the plugin's.
const CLEAN: &[&str] = &["HOME", "USER", "LOGNAME", "PATH", "SHELL", "TMPDIR", "LANG", "__CF_USER_TEXT_ENCODING", "QUICKLAUNCH_IDLE"];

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

struct Click(Box<dyn Fn()>);
define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = Click]
    struct Target;
    impl Target {
        #[unsafe(method(reopen:reply:))]
        fn reopen(&self, _: &NSAppleEventDescriptor, _: &NSAppleEventDescriptor) {
            self.ivars().0();
        }
    }
);
/// The Dock tells a program that runs already that its icon was clicked.
pub fn clicks(f: impl Fn() + 'static) {
    let target = Target::alloc().set_ivars(Click(Box::new(f)));
    let target: Retained<Target> = unsafe { msg_send![super(target), init] };
    unsafe {
        let _: () = msg_send![
            &NSAppleEventManager::sharedAppleEventManager(),
            setEventHandler: &*target,
            andSelector: sel!(reopen:reply:),
            forEventClass: u32::from_be_bytes(*b"aevt"),
            andEventID: u32::from_be_bytes(*b"rapp"),
        ];
    }
    // The manager does not keep it.
    std::mem::forget(target);
}
pub fn thread() {}
pub fn allow() {}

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

fn bundles(dir: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let all = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path());
    let all = all.filter(|p| !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.')));
    all.partition(|p| p.extension().is_some_and(|e| e == "app"))
}
pub fn apps() -> Vec<App> {
    let mut found = vec![PathBuf::from("/System/Library/CoreServices/Finder.app"), PathBuf::from("/Applications/Safari.app")];
    for dir in [PathBuf::from("/Applications"), "/System/Applications".into(), link::home().join("Applications")] {
        let (here, below) = bundles(&dir);
        found.extend(here);
        found.extend(below.iter().filter(|d| d.is_dir()).flat_map(|d| bundles(d).0));
    }
    let mut out: Vec<App> = Vec::new();
    for p in found {
        let target = p.to_string_lossy().into_owned();
        // The program itself, in one of the languages of its name.
        if out.iter().any(|a| a.target == target) || !p.exists() || p.join("Contents/Resources/quicklaunch").exists() {
            continue;
        }
        let name = NSFileManager::defaultManager().displayNameAtPath(&NSString::from_str(&target)).to_string();
        let name = name.strip_suffix(".app").unwrap_or(&name).to_string();
        let other = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let removal = removable(&p).then(|| Removal { id: target.clone(), name: name.clone(), how: if ours(&p) { How::Trash } else { How::Finder } });
        out.push(App { id: target.clone(), name, other, target, removal });
    }
    out
}

fn info(app: &Path) -> plist::Dictionary {
    plist::Value::from_file(app.join("Contents/Info.plist")).ok().and_then(plist::Value::into_dictionary).unwrap_or_default()
}
fn belongs(app: &Path) -> String {
    info(app).get("CFBundleIdentifier").and_then(|v| v.as_string()).unwrap_or("").into()
}
/// What came with the system, which cannot be removed.
fn system(app: &Path) -> bool {
    app.canonicalize().is_ok_and(|p| p.starts_with("/System")) || belongs(app) == "com.apple.Safari"
}
fn removable(app: &Path) -> bool {
    !system(app) && belongs(app) != "org.anypath.app"
}
/// Whether it can be moved without a password. Apps of the App Store and of
/// most installer packages belong to the administrator.
fn ours(app: &Path) -> bool {
    let may = |p: &Path| std::ffi::CString::new(p.as_os_str().as_encoded_bytes()).is_ok_and(|p| unsafe { libc::access(p.as_ptr(), libc::W_OK) } == 0);
    (app.is_symlink() || may(app)) && app.parent().is_some_and(may)
}
/// Shows it in the Finder, which asks for the password when it is moved there.
fn reveal(path: String) -> Result<Done, String> {
    dispatch2::DispatchQueue::main().exec_async(move || {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
        NSWorkspace::sharedWorkspace().activateFileViewerSelectingURLs(&NSArray::from_retained_slice(&[url]));
    });
    Ok(Done::Started)
}
pub fn installed() -> Vec<Installed> {
    let one = |a: App| {
        let path = PathBuf::from(&a.target);
        let (app, known) = (info(&path), NSMetadataItem::initWithURL(NSMetadataItem::alloc(), &NSURL::fileURLWithPath(&NSString::from_str(&a.target))));
        let day = |name: &str| {
            let d = known.as_ref()?.valueForAttribute(&NSString::from_str(name))?.downcast::<NSDate>().ok()?;
            Some((d.timeIntervalSince1970() * 1000.0) as u64)
        };
        let made = || std::fs::metadata(&path).ok()?.created().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as u64);
        Installed {
            id: a.id,
            name: a.name,
            version: app.get("CFBundleShortVersionString").and_then(|v| v.as_string()).unwrap_or("").into(),
            publisher: String::new(),
            date: day("kMDItemDateAdded").or_else(made),
            used: day("kMDItemLastUsedDate"),
            size: None,
            how: a.removal.map(|r| r.how),
            icon: a.target,
            folder: Some(path),
        }
    };
    let all = apps();
    let real: Vec<PathBuf> = all.iter().map(|a| PathBuf::from(&a.target)).filter(|p| !p.is_symlink()).collect();
    // A link to an app that is listed itself is not another app.
    let again = |p: &Path| p.is_symlink() && p.canonicalize().is_ok_and(|p| real.contains(&p));
    autoreleasepool(|_| all.into_iter().filter(|a| !system(Path::new(&a.target)) && !again(Path::new(&a.target))).map(one).collect())
}

/// Moves an app to the trash the way the Finder does, or leaves it to the
/// Finder where a password is needed, which only that asks for. To be called beside the main thread, which
/// has to be running.
pub fn uninstall(id: &str) -> Result<Done, String> {
    let path = Path::new(id);
    if !path.exists() || !apps().iter().any(|a| a.target == id && a.removal.is_some()) {
        return Err("这个应用已经不在了".into());
    }
    let real = path.canonicalize().ok();
    let same = |p: &Path| p == path || p.canonicalize().ok().is_some_and(|p| real.as_ref() == Some(&p));
    let open = NSWorkspace::sharedWorkspace().runningApplications().iter().any(|a| a.bundleURL().and_then(|u| u.path()).is_some_and(|p| same(Path::new(&p.to_string()))));
    if open {
        return Err("应用正在运行，请先退出再卸载".into());
    }
    if !ours(path) {
        return reveal(id.into());
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let id = id.to_string();
    let again = id.clone();
    dispatch2::DispatchQueue::main().exec_async(move || {
        let done = block2::RcBlock::new(move |_: std::ptr::NonNull<NSDictionary<NSURL, NSURL>>, e: *mut NSError| {
            let e = unsafe { e.as_ref() }.map(|e| (e.code(), e.localizedDescription().to_string()));
            let _ = tx.send(e);
        });
        let url = NSURL::fileURLWithPath(&NSString::from_str(&id));
        NSWorkspace::sharedWorkspace().recycleURLs_completionHandler(&NSArray::from_retained_slice(&[url]), Some(&done));
    });
    // The system may ask the user whether apps may be changed.
    match rx.recv_timeout(std::time::Duration::from_secs(600)) {
        Ok(None) => Ok(Done::Removed),
        // NSUserCancelledError
        Ok(Some((3072, _))) => Err("已取消卸载".into()),
        // NSFileWriteNoPermissionError
        Ok(Some((513, text))) => {
            eprintln!("513 {text}");
            reveal(again)
        }
        Ok(Some((code, text))) => {
            eprintln!("{code} {text}");
            Err(format!("未能移到废纸篓：{text}"))
        }
        Err(_) => Err("系统没有回应，请在访达里把它拖到废纸篓".into()),
    }
}

/// A path as it was filled in, `~` being the home directory.
fn whole(target: &str) -> String {
    target.strip_prefix("~/").map_or_else(|| target.to_string(), |rest| link::home().join(rest).to_string_lossy().into_owned())
}

pub fn icon(target: &str, size: usize) -> Option<Pic> {
    let path = whole(target);
    if !Path::new(&path).exists() {
        return None;
    }
    autoreleasepool(|_| {
        let image = NSWorkspace::sharedWorkspace().iconForFile(&NSString::from_str(&path));
        let n = isize::try_from(size).ok()?;
        let rep = unsafe {
            NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
                NSBitmapImageRep::alloc(),
                std::ptr::null_mut(),
                n,
                n,
                8,
                4,
                true,
                false,
                NSDeviceRGBColorSpace,
                n * 4,
                32,
            )
        }?;
        NSGraphicsContext::saveGraphicsState_class();
        NSGraphicsContext::setCurrentContext(NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep).as_deref());
        image.drawInRect(NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(size as f64, size as f64)));
        NSGraphicsContext::restoreGraphicsState_class();
        let data = rep.bitmapData();
        (!data.is_null()).then(|| Pic { size, px: unsafe { std::slice::from_raw_parts(data, size * size * 4) }.to_vec() })
    })
}

fn run(args: &[&OsStr]) -> bool {
    quiet("/usr/bin/open", args, CLEAN).is_ok_and(|o| o.status.success())
}
pub fn open(target: &str) -> Result<(), String> {
    if run(&[whole(target).as_ref()]) { Ok(()) } else { Err("未能打开，可能已被删除或移动".into()) }
}

pub fn english() -> bool {
    !NSLocale::preferredLanguages().firstObject().is_some_and(|l| l.to_string().starts_with("zh"))
}

/// Inside of the bundle there is a file with the data directory.
pub fn data() -> Option<PathBuf> {
    let me = std::env::current_exe().ok()?;
    let text = std::fs::read_to_string(me.parent()?.parent()?.join("Resources/quicklaunch")).ok()?;
    let dir = PathBuf::from(text.lines().next()?);
    dir.is_dir().then_some(dir)
}

const INFO: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>ID</string>
<key>CFBundleName</key><string>NAME</string>
<key>CFBundleDisplayName</key><string>NAME</string>
<key>CFBundleExecutable</key><string>quicklaunch</string>
<key>CFBundleIconFile</key><string>ART</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>CFBundleShortVersionString</key><string>VERSION</string>
<key>CFBundleVersion</key><string>VERSION</string>
<key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
<key>CFBundleLocalizations</key><array><string>zh_CN</string><string>en</string></array>
<key>LSMinimumSystemVersion</key><string>11.0</string>
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
"#;

/// What the file in the bundle says: where the data is, and a mark of what
/// the bundle was made from.
fn mark(dir: &Path, program: &[u8], info: &str, art: &[u8]) -> String {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in program.iter().chain(info.as_bytes()).chain(art) {
        h = (h ^ u64::from(*b)).wrapping_mul(0x100_0000_01b3);
    }
    format!("{}\n{h:016x}\n", dir.display())
}
/// Where the bundle is or goes: with an icon among the user's apps,
/// otherwise in the data directory.
fn place(dir: &Path, s: &Settings) -> PathBuf {
    if s.plain {
        return dir.join("app").join(format!("{}.app", super::title(s)));
    }
    if let Some(i) = &s.icon {
        return i.into();
    }
    let ours = |p: &PathBuf| !p.exists() || std::fs::read_to_string(p.join("Contents/Resources/quicklaunch")).is_ok_and(|t| t.lines().next() == dir.to_str());
    let base = link::home().join("Applications");
    let title = super::title(s);
    let free = [title.to_string(), format!("AnyPath {title}")].map(|n| base.join(n + ".app")).into_iter().find(ours);
    free.unwrap_or_else(|| base.join(format!("AnyPath {title} 2.app")))
}
/// The bundle to start, in whichever language it was named.
fn bundle(dir: &Path, s: &Settings) -> PathBuf {
    let at = place(dir, s);
    if at.exists() { at } else { bundles(&dir.join("app")).0.into_iter().next().unwrap_or(at) }
}

pub fn install(dir: &Path, s: &mut Settings) -> Result<(), String> {
    let text = |e: std::io::Error| format!("无法安装启动器：{e}");
    let at = if s.plain { bundle(dir, s) } else { place(dir, s) };
    let name = at.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let program = std::env::current_exe().and_then(std::fs::read).map_err(text)?;
    let art = art::of(s);
    let info = INFO.replace("ID<", &format!("{}<", list::ID)).replace("NAME", &name).replace("ART", art.id).replace("VERSION", env!("CARGO_PKG_VERSION"));
    let mark = mark(dir, &program, &info, art.file);
    if std::fs::read_to_string(at.join("Contents/Resources/quicklaunch")).is_ok_and(|m| m == mark) {
        if !s.plain {
            s.icon = Some(at.to_string_lossy().into_owned());
        }
        return Ok(());
    }
    // Made aside first, so that the one in use is whole at any time.
    let work = dir.join("new.app");
    let _ = std::fs::remove_dir_all(&work);
    let inside = work.join("Contents");
    std::fs::create_dir_all(inside.join("MacOS")).and_then(|()| std::fs::create_dir_all(inside.join("Resources"))).map_err(text)?;
    let exe = inside.join("MacOS/quicklaunch");
    std::fs::write(&exe, program).map_err(text)?;
    std::fs::set_permissions(&exe, std::os::unix::fs::PermissionsExt::from_mode(0o755)).map_err(text)?;
    std::fs::write(inside.join("Info.plist"), info).map_err(text)?;
    std::fs::write(inside.join("Resources").join(art.id).with_extension("icns"), art.file).map_err(text)?;
    std::fs::write(inside.join("Resources/quicklaunch"), mark).map_err(text)?;
    // Programs for Apple silicon have to be signed; this one is only valid
    // on this Mac.
    let signed = quiet("/usr/bin/codesign", &["-s".as_ref(), "-".as_ref(), "--force".as_ref(), work.as_ref()], CLEAN).map_err(text)?;
    if !signed.status.success() {
        return Err(format!("无法安装启动器：{}", String::from_utf8_lossy(&signed.stderr).trim()));
    }
    link::end(dir);
    if let Some(up) = at.parent() {
        std::fs::create_dir_all(up).map_err(text)?;
    }
    let old = at.exists();
    let repaint = old && !at.join("Contents/Resources").join(art.id).with_extension("icns").exists();
    if old {
        std::fs::remove_dir_all(&at).map_err(text)?;
    }
    if std::fs::rename(&work, &at).is_err() {
        // On another volume.
        let copied = quiet("/usr/bin/ditto", &[work.as_ref(), at.as_ref()], CLEAN).map_err(text)?;
        let _ = std::fs::remove_dir_all(&work);
        if !copied.status.success() {
            return Err(format!("无法安装启动器：{}", String::from_utf8_lossy(&copied.stderr).trim()));
        }
    }
    if !s.plain {
        let _ = std::fs::remove_dir_all(dir.join("app"));
        s.icon = Some(at.to_string_lossy().into_owned());
    }
    if repaint {
        // The system and the Dock keep the picture they once read.
        let url = NSURL::fileURLWithPath(&NSString::from_str(&at.to_string_lossy()));
        unsafe { LSRegisterURL((&raw const *url).cast(), 1) };
        if docked(s) == Some(true) {
            restart();
        }
    }
    Ok(())
}
#[link(name = "CoreServices", kind = "framework")]
unsafe extern "C" {
    fn LSRegisterURL(url: *const std::ffi::c_void, update: u8) -> i32;
}
pub fn remove(dir: &Path, s: &mut Settings) -> Result<(), String> {
    let Some(i) = s.icon.clone() else { return Ok(()) };
    let at = Path::new(&i);
    link::end(dir);
    change(|p| list::drop(p, at))?;
    if at.exists() {
        std::fs::remove_dir_all(at).map_err(|e| format!("无法移除图标：{e}"))?;
    }
    s.icon = None;
    Ok(())
}

pub fn launch(dir: &Path, s: &Settings, word: &str) -> Result<(), String> {
    let at = bundle(dir, s);
    let still: &[&OsStr] = if word == "quiet" { &["-g".as_ref(), "-j".as_ref()] } else { &[] };
    let args = [still, &[at.as_ref(), "--args".as_ref(), word.as_ref()]].concat();
    // Right after the one before ended the system may still count it.
    for _ in 0..3 {
        if run(&args) {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }
    Err("无法打开启动器".into())
}

// The Dock

const DOCK: &str = "com.apple.dock";
fn read() -> Option<plist::Value> {
    let out = quiet("/usr/bin/defaults", &["export".as_ref(), DOCK.as_ref(), "-".as_ref()], CLEAN).ok()?;
    plist::from_bytes(&out.stdout).ok()
}
fn write(prefs: &plist::Value) -> Result<(), String> {
    let failed = || "未能修改程序坞，可以把图标拖进去".to_string();
    let mut bytes = Vec::new();
    prefs.to_writer_xml(&mut bytes).map_err(|_| failed())?;
    let mut child = std::process::Command::new("/usr/bin/defaults").args(["import", DOCK, "-"]).env_clear().envs(super::kept(CLEAN)).stdin(Stdio::piped()).spawn().map_err(|_| failed())?;
    let sent = child.stdin.take().is_some_and(|mut i| i.write_all(&bytes).is_ok());
    if !child.wait().is_ok_and(|s| s.success()) || !sent {
        return Err(failed());
    }
    restart();
    Ok(())
}
/// The Dock reads its preferences only when it starts, which it does at
/// once. Asked to end it could write back what it had.
fn restart() {
    let _ = quiet("/usr/bin/killall", &["-KILL".as_ref(), "Dock".as_ref()], CLEAN);
}
/// Makes a change, None when there is nothing to change, and sees to it that
/// the Dock does not undo it.
fn change(f: impl Fn(plist::Value) -> Option<plist::Value>) -> Result<(), String> {
    for _ in 0..4 {
        let Some(next) = read().and_then(&f) else { return Ok(()) };
        write(&next)?;
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    Err("未能修改程序坞，可以把图标拖进去".into())
}
pub fn docked(s: &Settings) -> Option<bool> {
    let at = s.icon.as_deref()?;
    Some(read().is_some_and(|p| list::has(&p, Path::new(at))))
}
pub fn dock(s: &Settings) -> Result<(), String> {
    let at = Path::new(s.icon.as_deref().ok_or("请先添加图标")?);
    let prefs = read().ok_or("未能读取程序坞的设置，可以把图标拖进去")?;
    if !list::has(&prefs, at) && list::add(prefs, at).is_none() {
        return Err("未能修改程序坞，可以把图标拖进去".into());
    }
    change(|p| list::add(p, at))
}
