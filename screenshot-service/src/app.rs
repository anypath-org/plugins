//! Windows and the course of a screenshot. Everything here runs on the main
//! thread; reading the screen for a long screenshot and writing files happen
//! on threads of their own that report back.
use crate::card::{self, Act, Card};
use crate::editor::{Editor, Input, Key as EditKey, Out};
use crate::img::{Img, Rect};
use crate::language::say;
use crate::stitch::{Step, Stitcher};
use crate::store::{Change, Store};
use crate::surface::Surface;
use crate::sys::{self, Front, Mon, Role};
use crate::text::Fonts;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use winit::event::{ElementState, Ime, KeyEvent, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, ModifiersState, NamedKey};
use winit::window::{CursorIcon, Window, WindowId, WindowLevel};

pub enum Ask {
    State,
    /// What to take.
    Action(String),
    Settings(Change),
    Open(String, bool),
    Permission,
    #[cfg(feature = "drive")]
    Drive(Value),
}
pub enum Reply {
    Ok(Value),
    Err(String),
    #[cfg(feature = "drive")]
    Png(Vec<u8>),
}
impl From<Result<(), String>> for Reply {
    fn from(r: Result<(), String>) -> Self {
        r.map_or_else(Reply::Err, |_| Reply::Ok(json!({})))
    }
}

enum Msg {
    Ask(Ask, mpsc::Sender<Reply>),
    Later(String),
    Progress(Step, usize, Img),
    /// The long screenshot, or why there is none.
    Long(Result<Img, String>, bool),
    Saved(WindowId, Result<(PathBuf, Img), String>),
    /// Pressed while the program holds the key.
    Escape,
}

#[derive(Clone)]
pub struct Proxy(EventLoopProxy<Msg>);
impl Proxy {
    /// False when the program is ending.
    pub fn ask(&self, a: Ask, reply: mpsc::Sender<Reply>) -> bool {
        self.0.send_event(Msg::Ask(a, reply)).is_ok()
    }
}

/// The action being carried out, for a program that has to start anew.
static ASKED: Mutex<Option<String>> = Mutex::new(None);
#[cfg(target_os = "macos")]
pub fn asked() -> Option<String> {
    ASKED.lock().ok()?.clone()
}

enum View {
    /// A frozen display, or a long screenshot in a window.
    Editor(Box<Editor>),
    Card(Card),
    Strip,
}
struct Win {
    window: Rc<Window>,
    surface: Surface,
    view: View,
    mon: Mon,
    page: bool,
    /// A picture is being written; the window waits for it.
    saving: bool,
    /// Closing was asked for once and would lose the picture.
    closing: bool,
    /// A notice disappears by itself.
    until: Option<Instant>,
    shown: PathBuf,
    /// Painted but not in the window yet.
    changed: Vec<Rect>,
    /// What the system was told last; telling it takes time.
    cursor: CursorIcon,
    writing: bool,
}

/// A long screenshot being taken.
struct Long {
    done: Arc<AtomicBool>,
    keep: Arc<AtomicBool>,
    mon: Mon,
}

struct App {
    proxy: EventLoopProxy<Msg>,
    store: Store,
    loading: Option<JoinHandle<Fonts>>,
    fonts: Option<Fonts>,
    clipboard: Option<arboard::Clipboard>,
    wins: HashMap<WindowId, Win>,
    front: Option<Front>,
    long: Option<Long>,
    mods: ModifiersState,
    click: Option<(Instant, f32, f32)>,
    pointer: (f32, f32),
    /// Whether Escape comes to us whoever has the keyboard.
    escape: bool,
}

pub fn run(data: &Path, resume: Option<String>, serve: impl FnOnce(Proxy) + Send + 'static) {
    let mut builder = EventLoop::<Msg>::with_user_event();
    sys::event_loop(&mut builder);
    let events = builder.build().unwrap_or_else(|e| {
        eprintln!("无法使用桌面：{e}"); // 原文，只用于测试
        std::process::exit(1)
    });
    events.set_control_flow(ControlFlow::Wait);
    let proxy = events.create_proxy();
    let escape = proxy.clone();
    sys::on_escape(move || {
        let _ = escape.send_event(Msg::Escape);
    });
    let server = Proxy(proxy.clone());
    std::thread::spawn(move || serve(server));
    if let Some(action) = resume {
        let _ = proxy.send_event(Msg::Later(action));
    }
    let mut app = App {
        proxy,
        store: Store::open(data, sys::pictures()),
        loading: Some(std::thread::spawn(Fonts::new)),
        fonts: None,
        clipboard: None,
        wins: HashMap::new(),
        front: None,
        long: None,
        mods: ModifiersState::empty(),
        click: None,
        pointer: (0.0, 0.0),
        escape: false,
    };
    if let Err(e) = events.run_app(&mut app) {
        eprintln!("{e}");
    }
}

impl App {
    fn fonts(&mut self) -> &mut Fonts {
        if self.fonts.is_none() {
            self.fonts = Some(self.loading.take().and_then(|t| t.join().ok()).unwrap_or_default());
        }
        self.fonts.as_mut().expect("just set")
    }
    fn monitors(&self, el: &ActiveEventLoop) -> Vec<Mon> {
        el.available_monitors().map(|m| sys::monitor(&m)).filter(|m| m.w > 0 && m.h > 0).collect()
    }
    fn overlay(&self) -> bool {
        self.wins.values().any(|w| !w.page && matches!(w.view, View::Editor(_)))
    }

    /// A borderless window over `r` of a display.
    fn float(&mut self, el: &ActiveEventLoop, mon: Mon, r: Rect, view: View) -> Result<WindowId, String> {
        let role = if matches!(view, View::Editor(_)) { Role::Overlay } else { Role::Float };
        let (position, size) = sys::place(&mon, r);
        let a = Window::default_attributes()
            .with_title(say("AnyPath 截图"))
            .with_decorations(false)
            .with_resizable(false)
            .with_visible(false)
            .with_active(role == Role::Overlay)
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_position(position)
            .with_inner_size(size);
        let window = el.create_window(sys::attributes(a, role)).map_err(|e| format!("未能打开截图窗口：{e}"))?;
        let id = self.adopt(window, view, mon, false)?;
        let w = self.wins[&id].window.clone();
        // Painted before it can be seen, so that no empty window flashes.
        sys::show(&w, role, || self.paint(id));
        Ok(id)
    }
    fn adopt(&mut self, window: Window, view: View, mon: Mon, page: bool) -> Result<WindowId, String> {
        let window = Rc::new(window);
        let surface = Surface::new(&window, !page && matches!(view, View::Editor(_)))?;
        let id = window.id();
        self.wins.insert(id, Win { window, surface, view, mon, page, saving: false, closing: false, until: None, shown: PathBuf::new(), changed: Vec::new(), cursor: CursorIcon::Default, writing: false });
        Ok(id)
    }

    fn paint(&mut self, id: WindowId) {
        self.fonts();
        let (Some(win), Some(fonts)) = (self.wins.get_mut(&id), self.fonts.as_mut()) else { return };
        let size = win.window.inner_size();
        let img = match &mut win.view {
            View::Editor(e) => {
                win.changed.extend(e.update(fonts));
                return win.surface.show(&win.window, e.frame(), &std::mem::take(&mut win.changed));
            }
            View::Card(c) => c.render(fonts),
            View::Strip => Img::new(size.width as usize, size.height as usize, [0, 166, 138]),
        };
        win.surface.show(&win.window, &img, &[img.rect()]);
    }

    // The course of a screenshot

    fn act(&mut self, el: &ActiveEventLoop, action: &str) -> Result<(), String> {
        if !matches!(action, "region" | "long" | "full") {
            return Err("没有这个动作".into());
        }
        // The same key again finishes a long screenshot.
        if let Some(l) = &self.long {
            if action == "long" {
                l.done.store(true, Ordering::Relaxed);
            }
            return Ok(());
        }
        // One screenshot at a time.
        if self.overlay() {
            return Ok(());
        }
        if let Ok(mut a) = ASKED.lock() {
            *a = Some(action.into());
        }
        if !sys::permitted() {
            sys::ask_permission();
            self.notice(
                el,
                "需要录屏权限才能截图\n请在系统设置里允许 AnyPath（或本程序）\n录制屏幕，然后再试一次。",
                vec![(Act::Close, "以后再说"), (Act::Permission, "打开系统设置")],
                None,
                PathBuf::new(),
            );
            return Err("需要录屏权限".into());
        }
        self.wins.retain(|_, w| w.page);
        let monitors = self.monitors(el);
        // All displays are read before the first window covers one.
        let mut screens = Vec::new();
        for m in &monitors {
            let img = sys::capture(m, m.rect())?;
            screens.push((*m, img, sys::windows(m)));
        }
        if screens.is_empty() {
            return Err("没有找到显示器".into());
        }
        self.front = Some(sys::front());
        let at = sys::pointer();
        let here = |m: &Mon| {
            let k = m.w as f64 / sys_width(m);
            let (x, y) = ((at.0 - m.x) * k, (at.1 - m.y) * k);
            m.rect().contains(x as f32, y as f32)
        };
        let main = screens.iter().position(|(m, ..)| here(m)).unwrap_or(0);
        let mut focus = None;
        for (i, (mon, img, windows)) in screens.into_iter().enumerate() {
            let mut e = Editor::screen(img, mon.scale as f32, windows, action == "long");
            e.prefer(self.store.tool());
            e.style(self.store.color(), self.store.width());
            if action == "full" && i == main {
                e.select(mon.rect());
            }
            match self.float(el, mon, mon.rect(), View::Editor(Box::new(e))) {
                Ok(id) if i == main => focus = Some(id),
                Ok(_) => {}
                Err(e) => {
                    self.close_overlay();
                    return Err(e);
                }
            }
        }
        if let Some(w) = focus.and_then(|id| self.wins.get(&id)) {
            sys::focus(&w.window);
        }
        Ok(())
    }
    fn close_overlay(&mut self) {
        self.wins.retain(|_, w| w.page || !matches!(w.view, View::Editor(_)));
        if let Some(f) = self.front.take() {
            f.restore();
        }
    }

    fn out(&mut self, el: &ActiveEventLoop, id: WindowId, out: Out) {
        let Some(win) = self.wins.get_mut(&id) else { return };
        if win.saving {
            return;
        }
        let page = win.page;
        let View::Editor(e) = &mut win.view else { return };
        match out {
            Out::Cancel if page => {
                if win.closing {
                    self.wins.remove(&id);
                } else {
                    win.closing = true;
                    e.toast("再点一次关闭，未保存的长截图会丢弃");
                    win.window.request_redraw();
                }
            }
            Out::Cancel => self.close_overlay(),
            Out::Copy => {
                let fonts = self.fonts.get_or_insert_default();
                let img = e.export(fonts);
                match copy(&mut self.clipboard, img) {
                    Ok(()) => self.done(id),
                    Err(text) => {
                        e.toast(text);
                        win.window.request_redraw();
                    }
                }
            }
            Out::Save => {
                let fonts = self.fonts.get_or_insert_default();
                let img = e.export(fonts);
                win.saving = true;
                if page {
                    e.toast("正在保存…");
                }
                win.window.request_redraw();
                let (target, proxy) = (self.store.target(), self.proxy.clone());
                std::thread::spawn(move || {
                    let r = target.save(&img).map(|p| (p, img));
                    let _ = proxy.send_event(Msg::Saved(id, r));
                });
            }
            Out::Long(region) => {
                let mon = win.mon;
                self.close_overlay();
                if let Err(e) = self.start(el, mon, region) {
                    self.wins.retain(|_, w| w.page);
                    self.notice(el, &e, vec![(Act::Close, "知道了")], Some(8), PathBuf::new());
                }
            }
        }
    }
    /// The picture went where the user wanted it.
    fn done(&mut self, id: WindowId) {
        if self.wins.get(&id).is_some_and(|w| w.page) {
            self.wins.remove(&id);
        } else {
            self.close_overlay();
        }
    }

    fn start(&mut self, el: &ActiveEventLoop, mon: Mon, region: Rect) -> Result<(), String> {
        if region.w < 32 || region.h < 64 {
            return Err("区域太小，无法长截图".into());
        }
        let ui = mon.scale as f32;
        for s in card::strips(mon.rect(), region, (2.0 * ui).round() as i32) {
            self.float(el, mon, s, View::Strip)?;
        }
        let text = "慢慢向下滚动\n再按一次快捷键也可完成";
        let c = Card::new(ui, 210.0, 250.0, text, vec![(Act::Cancel, "取消"), (Act::Finish, "完成")], self.fonts());
        let (w, h, inner) = (c.w as i32, c.h as i32, c.inner());
        let (x, y) = card::beside(mon.rect(), region, w, h, (12.0 * ui) as i32);
        self.float(el, mon, Rect::new(x, y, w, h), View::Card(c))?;
        let (done, keep) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(true)));
        self.long = Some(Long { done: done.clone(), keep: keep.clone(), mon });
        let proxy = self.proxy.clone();
        std::thread::spawn(move || {
            sys::settle();
            let (result, full) = follow(&mon, region, inner, &done, |step, height, preview| {
                let _ = proxy.send_event(Msg::Progress(step, height, preview));
            });
            if keep.load(Ordering::Relaxed) {
                let _ = proxy.send_event(Msg::Long(result, full));
            }
        });
        Ok(())
    }
    fn stop_long(&mut self) {
        if let Some(l) = self.long.take() {
            l.done.store(true, Ordering::Relaxed);
        }
        self.wins.retain(|_, w| w.page);
    }

    fn open_page(&mut self, el: &ActiveEventLoop, img: Img, mon: Mon, full: bool) -> Result<(), String> {
        let ui = mon.scale;
        let room = (mon.w as f64 / ui, mon.h as f64 / ui);
        // As wide as the picture needs, within the display.
        let w = (img.w as f64 / ui + 32.0).clamp(560.0, (room.0 * 0.9).max(560.0));
        let h = (room.1 * 0.8).max(400.0);
        let (corner, _) = sys::place(&mon, Rect::new(((mon.w as f64 - w * ui) / 2.0) as i32, ((mon.h as f64 - h * ui) / 2.0) as i32, 1, 1));
        let a = Window::default_attributes()
            .with_title(say("长截图"))
            .with_visible(false)
            .with_position(corner)
            .with_min_inner_size(LogicalSize::new(480.0, 320.0))
            .with_inner_size(LogicalSize::new(w, h));
        let window = el.create_window(a).map_err(|e| format!("未能打开长截图窗口：{e}"))?;
        let size: PhysicalSize<u32> = window.inner_size();
        let mut e = Editor::page(img, window.scale_factor() as f32, size.width as usize, size.height as usize);
        e.style(self.store.color(), self.store.width());
        if full {
            e.toast("已到最大高度，长截图自动停止");
        }
        let id = self.adopt(window, View::Editor(Box::new(e)), mon, true)?;
        sys::show_page(&self.wins[&id].window);
        self.wins[&id].window.focus_window();
        self.paint(id);
        Ok(())
    }

    /// A small message in the corner of the main display.
    fn notice(&mut self, el: &ActiveEventLoop, text: &str, buttons: Vec<(Act, &'static str)>, seconds: Option<u64>, shown: PathBuf) {
        self.wins.retain(|_, w| w.page || !matches!(w.view, View::Card(_)));
        let mon = el.primary_monitor().map(|m| sys::monitor(&m)).or_else(|| self.monitors(el).first().copied());
        let Some(mon) = mon else { return eprintln!("{text}") };
        let ui = mon.scale as f32;
        let c = Card::new(ui, 320.0, 0.0, text, buttons, self.fonts());
        let (w, h, gap) = (c.w as i32, c.h as i32, (56.0 * ui) as i32);
        let r = Rect::new(mon.w as i32 - w - gap / 2, mon.h as i32 - h - gap, w, h);
        if let Ok(id) = self.float(el, mon, r, View::Card(c))
            && let Some(win) = self.wins.get_mut(&id)
        {
            win.until = seconds.map(|s| Instant::now() + Duration::from_secs(s));
            win.shown = shown;
        }
    }

    fn card(&mut self, id: WindowId, act: Act) {
        match act {
            Act::Finish => {
                if let Some(l) = &self.long {
                    l.done.store(true, Ordering::Relaxed);
                }
            }
            Act::Cancel => {
                if let Some(l) = &self.long {
                    l.keep.store(false, Ordering::Relaxed);
                }
                self.stop_long();
            }
            Act::Permission => {
                sys::open_permission();
                self.wins.remove(&id);
            }
            Act::Reveal => {
                if let Some(w) = self.wins.remove(&id) {
                    let _ = sys::reveal(&w.shown);
                }
            }
            Act::Close => {
                self.wins.remove(&id);
            }
        }
    }

    // Input

    fn input(&mut self, el: &ActiveEventLoop, id: WindowId, input: Input) {
        self.fonts();
        // One region over all displays: a press on another one starts anew
        // there, unless something is drawn already.
        if matches!(input, Input::Down)
            && self.wins.get(&id).is_some_and(|w| !w.page && matches!(w.view, View::Editor(_)))
        {
            for (other, w) in self.wins.iter_mut() {
                if let View::Editor(e) = &mut w.view
                    && *other != id
                    && !w.page
                    && e.sel.is_some()
                {
                    if !e.marks.list.is_empty() {
                        return;
                    }
                    e.deselect();
                    w.window.request_redraw();
                }
            }
        }
        let (Some(win), Some(fonts)) = (self.wins.get_mut(&id), self.fonts.as_mut()) else { return };
        let View::Editor(e) = &mut win.view else { return };
        if !matches!(input, Input::Move(..) | Input::Leave) {
            // Anything else than closing takes the question back.
            if !matches!(input, Input::Down | Input::Up | Input::Double) {
                win.closing = false;
            }
        }
        let out = e.input(input, fonts);
        if win.cursor != e.cursor() {
            win.cursor = e.cursor();
            win.window.set_cursor(win.cursor);
        }
        let caret = e.caret(fonts);
        if win.writing != caret.is_some() {
            win.writing = caret.is_some();
            win.window.set_ime_allowed(win.writing);
        }
        if let Some(c) = caret {
            win.window.set_ime_cursor_area(PhysicalPosition::new(c.x, c.y), PhysicalSize::new(c.w as u32, c.h as u32));
        }
        if e.dirty {
            win.window.request_redraw();
        }
        if let Some(out) = out {
            self.out(el, id, out);
        }
    }
    /// The system may leave the keyboard with another program, until the
    /// first click. Escape must end a screenshot even then. While writing,
    /// the window has the keyboard and an input method may need the key.
    fn hold(&mut self) {
        let on = self.overlay() && !self.wins.values().any(|w| w.writing);
        if on != self.escape {
            self.escape = on;
            sys::hold_escape(on);
        }
    }
    /// Keys go to the display with the region, whichever has the focus.
    fn target(&self, id: WindowId) -> WindowId {
        if self.wins.get(&id).is_some_and(|w| w.page) {
            return id;
        }
        self.wins
            .iter()
            .find(|(_, w)| !w.page && matches!(&w.view, View::Editor(e) if e.sel.is_some()))
            .map_or(id, |(i, _)| *i)
    }
    fn key(&mut self, el: &ActiveEventLoop, id: WindowId, event: KeyEvent) {
        if event.state != ElementState::Pressed {
            return;
        }
        let id = self.target(id);
        let command = if cfg!(target_os = "macos") { self.mods.super_key() } else { self.mods.control_key() && !self.mods.alt_key() };
        let input = match &event.logical_key {
            Key::Named(k) => match k {
                NamedKey::Escape => Input::Key(EditKey::Escape),
                NamedKey::Enter => Input::Key(EditKey::Enter),
                NamedKey::Delete => Input::Key(EditKey::Delete),
                NamedKey::Backspace => Input::Key(EditKey::Backspace),
                NamedKey::ArrowLeft => Input::Key(EditKey::Left),
                NamedKey::ArrowRight => Input::Key(EditKey::Right),
                NamedKey::Home => Input::Key(EditKey::Home),
                NamedKey::End => Input::Key(EditKey::End),
                NamedKey::Space => Input::Text(" ".into()),
                _ => return,
            },
            Key::Character(c) if command => {
                let Some(c) = c.chars().next() else { return };
                if c.eq_ignore_ascii_case(&'v') {
                    match clipboard(&mut self.clipboard).and_then(|b| b.get_text().map_err(|e| e.to_string())) {
                        Ok(t) => Input::Text(t.replace("\r\n", "\n")),
                        Err(_) => return,
                    }
                } else {
                    Input::Command(c, self.mods.shift_key())
                }
            }
            _ => match event.text {
                Some(t) => Input::Text(t.to_string()),
                None => return,
            },
        };
        self.input(el, id, input);
    }
    fn pressed(&mut self) -> Input {
        let (now, (x, y)) = (Instant::now(), self.pointer);
        let twice = self.click.is_some_and(|(t, a, b)| now - t < Duration::from_millis(400) && (a - x).hypot(b - y) < 6.0);
        self.click = if twice { None } else { Some((now, x, y)) };
        if twice { Input::Double } else { Input::Down }
    }

    fn answer(&mut self, el: &ActiveEventLoop, ask: Ask) -> Reply {
        match ask {
            Ask::State => {
                let recent: Vec<Value> = self
                    .store
                    .recent()
                    .into_iter()
                    .map(|(s, thumb)| {
                        use base64::Engine;
                        let name = s.path.file_name().map(|n| n.to_string_lossy().into_owned());
                        json!({ "id": s.id, "name": name, "w": s.w, "h": s.h, "time": s.time,
                            "thumb": base64::engine::general_purpose::STANDARD.encode(thumb) })
                    })
                    .collect();
                Reply::Ok(json!({
                    "platform": sys::NAME, "dir": self.store.dir(), "format": self.store.format(), "tool": self.store.tool(),
                    "color": self.store.color(), "width": self.store.width(),
                    "permitted": sys_permitted(), "recent": recent,
                }))
            }
            Ask::Action(a) => self.act(el, &a).into(),
            Ask::Settings(change) => self.store.set(change).into(),
            Ask::Open(id, folder) => match self.store.find(&id) {
                None => Reply::Err("找不到这张截图".into()),
                // Explorer would silently show another folder.
                Some(p) if !p.is_file() => Reply::Err("图片已被移动或删除".into()),
                Some(p) if folder => sys::reveal(&p).into(),
                Some(p) => sys::open(&p).into(),
            },
            Ask::Permission => {
                sys::ask_permission();
                sys::open_permission();
                Reply::Ok(json!({}))
            }
            #[cfg(feature = "drive")]
            Ask::Drive(v) => self.drive(el, v),
        }
    }
}

/// Without a restart, which is only for a screenshot someone waits for.
fn sys_permitted() -> bool {
    #[cfg(target_os = "macos")]
    return sys::preflight();
    #[cfg(not(target_os = "macos"))]
    sys::permitted()
}
/// Width of a display in the units of the system.
fn sys_width(m: &Mon) -> f64 {
    if cfg!(target_os = "macos") { m.w as f64 / m.scale } else { m.w as f64 }
}

fn clipboard(c: &mut Option<arboard::Clipboard>) -> Result<&mut arboard::Clipboard, String> {
    if c.is_none() {
        *c = Some(arboard::Clipboard::new().map_err(|e| format!("剪贴板不可用：{e}"))?);
    }
    c.as_mut().ok_or_else(|| "剪贴板不可用".into())
}
fn copy(c: &mut Option<arboard::Clipboard>, img: Img) -> Result<(), String> {
    clipboard(c)?
        .set_image(arboard::ImageData { width: img.w, height: img.h, bytes: img.px.into() })
        .map_err(|e| format!("未能复制，可改为保存：{e}"))
}

/// Reads the region again and again until it is done, joining what scrolls
/// by. True when the greatest height was reached.
fn follow(mon: &Mon, region: Rect, inner: (usize, usize), done: &AtomicBool, mut tell: impl FnMut(Step, usize, Img)) -> (Result<Img, String>, bool) {
    let mut s = match sys::capture(mon, region) {
        Ok(first) => Stitcher::new(first),
        Err(e) => return (Err(e), false),
    };
    tell(Step::Same, s.height(), s.preview(inner.0, inner.1));
    let (mut lost, mut full) = (false, false);
    let mut failed = 0;
    while !done.load(Ordering::Relaxed) {
        let start = Instant::now();
        let step = match sys::capture(mon, region) {
            Ok(img) => {
                failed = 0;
                s.push(img)
            }
            // Such as a locked screen: what is there is kept.
            Err(e) => {
                failed += 1;
                if failed > 50 {
                    eprintln!("{e}");
                    break;
                }
                Step::Lost
            }
        };
        if step == Step::Full {
            full = true;
            break;
        }
        let now = step == Step::Lost;
        if now != lost || matches!(step, Step::Added(_)) {
            lost = now;
            tell(step, s.height(), s.preview(inner.0, inner.1));
        }
        std::thread::sleep(Duration::from_millis(50).saturating_sub(start.elapsed()).max(Duration::from_millis(8)));
    }
    (Ok(s.finish()), full)
}

impl ApplicationHandler<Msg> for App {
    fn resumed(&mut self, _: &ActiveEventLoop) {}

    fn user_event(&mut self, el: &ActiveEventLoop, msg: Msg) {
        match msg {
            Msg::Ask(ask, reply) => {
                let r = self.answer(el, ask);
                let _ = reply.send(r);
            }
            Msg::Escape => {
                let any = self.wins.iter().find(|(_, w)| !w.page && matches!(w.view, View::Editor(_))).map(|(i, _)| *i);
                if let Some(id) = any {
                    let id = self.target(id);
                    self.input(el, id, Input::Key(EditKey::Escape));
                }
            }
            Msg::Later(a) => {
                if let Err(e) = self.act(el, &a) {
                    eprintln!("{e}");
                }
            }
            Msg::Progress(step, height, preview) => {
                for w in self.wins.values_mut() {
                    if let View::Card(c) = &mut w.view
                        && self.long.is_some()
                    {
                        c.warn = step == Step::Lost;
                        c.text = if c.warn { say("对不上了，请往回滚一点\n已截内容不会丢") } else { say(&format!("已截 {height} 像素高\n再按一次快捷键也可完成")) };
                        c.preview = Some(preview);
                        w.window.request_redraw();
                        break;
                    }
                }
            }
            Msg::Long(result, full) => {
                let Some(mon) = self.long.as_ref().map(|l| l.mon) else { return };
                self.stop_long();
                if let Err(e) = result.and_then(|img| self.open_page(el, img, mon, full)) {
                    self.notice(el, &e, vec![(Act::Close, "知道了")], Some(8), PathBuf::new());
                }
            }
            Msg::Saved(id, result) => {
                if let Some(w) = self.wins.get_mut(&id) {
                    w.saving = false;
                }
                match result {
                    Ok((path, img)) => {
                        if let Err(e) = self.store.remember(path.clone(), &img) {
                            eprintln!("{e}");
                        }
                        self.done(id);
                        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                        self.notice(el, &format!("已保存\n{name}"), vec![(Act::Close, "关闭"), (Act::Reveal, "打开所在目录")], Some(4), path);
                    }
                    Err(text) => {
                        eprintln!("{text}");
                        if let Some(w) = self.wins.get_mut(&id)
                            && let View::Editor(e) = &mut w.view
                        {
                            e.toast(text + "。可以改用复制");
                            w.window.request_redraw();
                        }
                    }
                }
            }
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::RedrawRequested => return self.paint(id),
            WindowEvent::ModifiersChanged(m) => {
                self.mods = m.state();
                return;
            }
            WindowEvent::CursorMoved { position, .. } => self.pointer = (position.x as f32, position.y as f32),
            _ => {}
        }
        let Some(win) = self.wins.get_mut(&id) else { return };
        if let View::Card(c) = &mut win.view {
            let p = self.pointer;
            let changed = match event {
                WindowEvent::CursorMoved { .. } => c.point(Some(p)),
                WindowEvent::CursorLeft { .. } => c.point(None),
                WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Left, .. } => {
                    if let Some(a) = c.act() {
                        self.card(id, a);
                    }
                    return;
                }
                _ => false,
            };
            if changed {
                win.window.request_redraw();
            }
            return;
        }
        let input = match event {
            WindowEvent::CloseRequested if win.page => return self.out(el, id, Out::Cancel),
            WindowEvent::CloseRequested => return self.close_overlay(),
            WindowEvent::Resized(s) => {
                win.window.request_redraw();
                if !win.page {
                    return;
                }
                Input::Resize(s.width as usize, s.height as usize)
            }
            WindowEvent::CursorMoved { .. } => Input::Move(self.pointer.0, self.pointer.1),
            WindowEvent::CursorLeft { .. } => Input::Leave,
            WindowEvent::MouseInput { state, button: MouseButton::Left, .. } => {
                if state == ElementState::Pressed {
                    self.pressed()
                } else {
                    Input::Up
                }
            }
            // The right button goes back a step, as in other tools.
            WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Right, .. } if !win.page => {
                let id = self.target(id);
                return self.input(el, id, Input::Key(EditKey::Escape));
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let (x, y) = match delta {
                    MouseScrollDelta::LineDelta(x, y) => (x * 80.0 * win.mon.scale as f32, y * 80.0 * win.mon.scale as f32),
                    MouseScrollDelta::PixelDelta(p) => (p.x as f32, p.y as f32),
                };
                Input::Wheel(x, y, if cfg!(target_os = "macos") { self.mods.super_key() } else { self.mods.control_key() })
            }
            WindowEvent::KeyboardInput { event, is_synthetic: false, .. } => return self.key(el, id, event),
            WindowEvent::Ime(Ime::Commit(t)) => {
                let id = self.target(id);
                return self.input(el, id, Input::Text(t));
            }
            WindowEvent::Ime(Ime::Preedit(t, _)) => {
                let id = self.target(id);
                return self.input(el, id, Input::Compose(t));
            }
            _ => return,
        };
        self.input(el, id, input);
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let now = Instant::now();
        self.wins.retain(|_, w| w.until.is_none_or(|t| t > now));
        self.hold();
        el.set_control_flow(match self.wins.values().filter_map(|w| w.until).min() {
            Some(t) => ControlFlow::WaitUntil(t),
            None => ControlFlow::Wait,
        });
    }
}

/// Tests on real systems: what is open, where a button is, a picture of a
/// window, and input as the window system would send it.
#[cfg(feature = "drive")]
impl App {
    fn drive(&mut self, el: &ActiveEventLoop, v: Value) -> Reply {
        use crate::editor::{Button, Tool};
        use crate::store::Format;
        let kind = |w: &Win| match &w.view {
            View::Editor(_) if w.page => "page",
            View::Editor(_) => "overlay",
            View::Card(_) if self.long.is_some() => "long",
            View::Card(_) => "notice",
            View::Strip => "strip",
        };
        let Some(want) = v["window"].as_str() else {
            let list: Vec<Value> = self
                .wins
                .values()
                .map(|w| {
                    let (p, s) = (w.window.outer_position().unwrap_or_default(), w.window.inner_size());
                    let mut o = json!({ "kind": kind(w), "x": p.x, "y": p.y, "w": s.width, "h": s.height,
                        "focus": w.window.has_focus(), "visible": w.window.is_visible(), "scale": w.mon.scale });
                    match &w.view {
                        View::Editor(e) => {
                            o["sel"] = json!(e.sel.map(|r| [r.x, r.y, r.w, r.h]));
                            o["tool"] = json!(e.tool);
                            o["marks"] = json!(e.marks.list.len());
                            o["base"] = json!([e.base.w, e.base.h]);
                        }
                        View::Card(c) => o["text"] = json!(c.text),
                        View::Strip => {}
                    }
                    o
                })
                .collect();
            return Reply::Ok(json!(list));
        };
        let Some(id) = self.wins.iter().find(|(_, w)| kind(w) == want).map(|(i, _)| *i) else {
            return Reply::Err(format!("没有窗口 {want}")); // 原文，只用于测试
        };
        let button = |name: &str| {
            Some(match name {
                "pointer" => Button::Pointer,
                "rect" => Button::Tool(Tool::Rect),
                "arrow" => Button::Tool(Tool::Arrow),
                "text" => Button::Tool(Tool::Text),
                "mosaic" => Button::Tool(Tool::Mosaic),
                "undo" => Button::Undo,
                "long" => Button::Long,
                "cancel" => Button::Cancel,
                "save" => Button::Save,
                "copy" => Button::Copy,
                _ => return None,
            })
        };
        if v["shot"] == true {
            self.fonts();
            let (Some(w), Some(f)) = (self.wins.get_mut(&id), self.fonts.as_mut()) else { return Reply::Err("".into()) };
            let img = match &mut w.view {
                View::Editor(e) => {
                    w.changed.extend(e.update(f));
                    e.frame().clone()
                }
                View::Card(c) => c.render(f),
                View::Strip => return Reply::Err("".into()),
            };
            return crate::store::encode(&img, Format::Png).map_or_else(Reply::Err, Reply::Png);
        }
        if let Some(name) = v["find"].as_str() {
            let p = match &self.wins[&id].view {
                View::Editor(e) => button(name).and_then(|b| e.find(b)),
                _ => None,
            };
            return p.map_or_else(|| Reply::Err(format!("没有按钮 {name}")), |p| Reply::Ok(json!([p.0, p.1]))); // 原文，只用于测试
        }
        if let Some(a) = v["act"].as_str() {
            self.card(id, match a { "finish" => Act::Finish, "cancel" => Act::Cancel, "reveal" => Act::Reveal, "permission" => Act::Permission, _ => Act::Close });
            return Reply::Ok(json!({}));
        }
        for e in v["input"].as_array().cloned().unwrap_or_default() {
            let n = |i: usize| e[i].as_f64().unwrap_or(0.0) as f32;
            let input = match e[0].as_str().unwrap_or("") {
                "move" => Input::Move(n(1), n(2)),
                "down" => Input::Down,
                "up" => Input::Up,
                "wheel" => Input::Wheel(0.0, n(1), false),
                "text" => Input::Text(e[1].as_str().unwrap_or("").into()),
                "escape" => Input::Key(EditKey::Escape),
                "command" => Input::Command(e[1].as_str().and_then(|s| s.chars().next()).unwrap_or(' '), false),
                other => return Reply::Err(format!("没有输入 {other}")), // 原文，只用于测试
            };
            self.input(el, id, input);
        }
        Reply::Ok(json!({}))
    }
}
