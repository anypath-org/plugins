//! The window: made once, kept in memory and hidden, and what shows and
//! hides it. Reading pictures happens on threads that report back.
use crate::clipboard::{self, Found};
use crate::http::{self, Service};
use crate::img::Pic;
use crate::language::say;
use crate::library::{Item, Library, open_thumb, words};
use crate::pictures;
use crate::surface::Surface;
use crate::sys;
use crate::text::Fonts;
use crate::view::{How, Input, Offer, Out, SIZE, View};
use crate::work::{Shared, Taken};
use serde_json::Value;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::{Arc, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tiny_http::Server;
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use winit::event::{ElementState, Ime, KeyEvent, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, ModifiersState, NamedKey};
use winit::window::{Theme, Window, WindowId, WindowLevel};

/// What the page and the hotkey want of the window.
pub enum Ask {
    Show,
    Toggle,
    Copy(String, How),
    #[cfg(feature = "drive")]
    Drive(Value),
}
enum Msg {
    Ask(Ask, mpsc::Sender<Result<Value, String>>),
    Grab(mpsc::Sender<Found>),
    /// The pictures kept have changed.
    Changed,
    Taken(Taken),
    Picture(String, Pic),
    Film(String, Vec<(Pic, Duration)>),
}
#[derive(Clone)]
pub struct Proxy(EventLoopProxy<Msg>);
impl Proxy {
    pub fn ask(&self, ask: Ask) -> Result<Value, String> {
        let (tx, rx) = mpsc::channel();
        let sent = self.0.send_event(Msg::Ask(ask, tx)).is_ok();
        sent.then(|| rx.recv_timeout(Duration::from_secs(10)).ok()).flatten().unwrap_or_else(|| Err("插件程序没有响应".into()))
    }
    pub fn grab(&self) -> Option<Found> {
        let (tx, rx) = mpsc::channel();
        self.0.send_event(Msg::Grab(tx)).ok()?;
        rx.recv_timeout(Duration::from_secs(10)).ok()
    }
}

/// Something to load: the file, and how large to show it.
enum Load {
    Thumbs(Vec<(String, PathBuf)>, usize),
    Film(String, PathBuf, usize),
}

/// While a window appears its focus may come and go.
const SETTLED: Duration = Duration::from_millis(200);
const OFTEN: usize = 5;

struct App {
    shared: Arc<Shared>,
    proxy: EventLoopProxy<Msg>,
    loads: mpsc::Sender<Load>,
    films: mpsc::Sender<Load>,
    /// What was asked for last.
    asked: (Vec<String>, String),
    view: View,
    loading: Option<JoinHandle<Fonts>>,
    fonts: Option<Fonts>,
    clipboard: Option<arboard::Clipboard>,
    window: Option<(Rc<Window>, Surface)>,
    visible: bool,
    /// It has had the focus since it was shown.
    focused: bool,
    shown: Instant,
    /// The focus went away right after that; whether it is back is to be
    /// looked at then.
    doubt: Option<Instant>,
    mods: ModifiersState,
}

fn loader(proxy: EventLoopProxy<Msg>) -> mpsc::Sender<Load> {
    let (tx, rx) = mpsc::channel::<Load>();
    std::thread::spawn(move || {
        while let Ok(mut l) = rx.recv() {
            // Only the last request counts: what was scrolled past is not
            // needed any more.
            while let Ok(next) = rx.try_recv() {
                l = next;
            }
            match l {
                Load::Thumbs(list, side) => {
                    for (id, path) in list {
                        // One that is lost shows as an empty place.
                        let pic = open_thumb(&path).map_or_else(|| Pic { size: side, px: vec![0; side * side * 4], clear: false }, |i| pictures::square(&i, side));
                        let _ = proxy.send_event(Msg::Picture(id, pic));
                    }
                }
                Load::Film(id, path, side) => {
                    let frames = std::fs::read(path).map(|b| pictures::moving(&b, side)).unwrap_or_default();
                    let _ = proxy.send_event(Msg::Film(id, frames));
                }
            }
        }
    });
    tx
}

pub fn run(library: Library, server: Server, token: String) {
    let mut builder = EventLoop::<Msg>::with_user_event();
    sys::event_loop(&mut builder);
    let events = builder.build().unwrap_or_else(|e| crate::fail(&e.to_string()));
    let proxy = events.create_proxy();
    let to = std::sync::Mutex::new(proxy.clone());
    let shared = Shared::new(library, move || {
        if let Ok(p) = to.lock() {
            let _ = p.send_event(Msg::Changed);
        }
    });
    shared.read();
    http::serve(server, Service { shared: shared.clone(), proxy: Proxy(proxy.clone()), token });
    let mut app = App {
        shared,
        loads: loader(proxy.clone()),
        films: loader(proxy.clone()),
        proxy,
        asked: Default::default(),
        view: View::new(1.0, false),
        loading: Some(std::thread::spawn(Fonts::new)),
        fonts: None,
        clipboard: None,
        window: None,
        visible: false,
        focused: false,
        shown: Instant::now(),
        doubt: None,
        mods: ModifiersState::empty(),
    };
    if let Err(e) = events.run_app(&mut app) {
        crate::fail(&e.to_string());
    }
}

fn offer(i: &Item) -> Offer {
    Offer { id: i.id.clone(), title: i.title(), tags: i.tags.join(" "), animated: i.animated }
}

impl App {
    /// Finds what is looked for, and has loaded what is in sight.
    fn fill(&mut self) {
        let l = self.shared.library();
        if let Some(text) = self.view.wanted() {
            let of = |list: Vec<&Item>| list.into_iter().map(offer).collect::<Vec<_>>();
            self.view.empty = l.items.is_empty();
            let parts = if text.trim().is_empty() {
                // Of a few pictures all are in sight anyway.
                let often = if l.items.len() > 2 * OFTEN { l.often(OFTEN) } else { Vec::new() };
                vec![(say("常用"), of(often)), (say("全部"), l.items.iter().map(offer).collect())]
            } else {
                vec![(say("结果"), of(l.find(&text)))]
            };
            self.view.offer(parts);
        }
        let side = self.view.side();
        let missing = self.view.missing();
        if !missing.is_empty() && missing != self.asked.0 {
            let list = missing.iter().filter_map(|id| l.get(id)).map(|i| (i.id.clone(), l.thumb(&i.id))).collect();
            let _ = self.loads.send(Load::Thumbs(list, side));
        }
        self.asked.0 = missing;
        if let Some(id) = self.view.still().filter(|id| *id != self.asked.1) {
            if let Some(i) = l.get(&id) {
                let _ = self.films.send(Load::Film(id.clone(), l.file(i), side));
            }
            self.asked.1 = id;
        }
    }

    fn show(&mut self, el: &ActiveEventLoop) {
        let Some(window) = self.window.as_ref().map(|w| w.0.clone()) else { return };
        if self.visible {
            return window.focus_window();
        }
        self.view.dark = window.theme() == Some(Theme::Dark);
        self.view.reset();
        self.view.front();
        // On the display with the pointer, a little above the middle.
        let at = sys::pointer();
        let screens: Vec<sys::Screen> = el.available_monitors().map(|m| sys::screen(&m)).filter(|s| s.w > 0.0).collect();
        if let Some(s) = screens.iter().find(|s| at.0 >= s.x && at.1 >= s.y && at.0 < s.x + s.w && at.1 < s.y + s.h).or(screens.first()) {
            let (w, h) = (SIZE.0 * s.unit, SIZE.1 * s.unit);
            window.set_outer_position(sys::position(s.x + (s.w - w) / 2.0, s.y + ((s.h - h) * 0.36).max(0.0)));
            self.view.rescale(s.scale as f32);
        }
        let (w, h) = self.view.size();
        let _ = window.request_inner_size(PhysicalSize::new(w as u32, h as u32));
        self.asked = Default::default();
        self.fill();
        (self.visible, self.focused, self.shown, self.doubt) = (true, false, Instant::now(), None);
        window.set_ime_allowed(true);
        sys::show(&window, || self.paint());
        window.focus_window();
        window.request_redraw();
    }
    fn hide(&mut self) {
        let Some((window, _)) = &self.window else { return };
        if self.visible {
            self.visible = false;
            // Ends what an input method has.
            window.set_ime_allowed(false);
            sys::hide(window);
        }
    }

    fn load(&mut self) {
        if self.fonts.is_none() {
            self.fonts = Some(self.loading.take().and_then(|t| t.join().ok()).unwrap_or_default());
        }
    }
    fn paint(&mut self) {
        self.load();
        let (Some(fonts), Some((window, surface))) = (self.fonts.as_mut(), self.window.as_mut()) else { return };
        let (w, h) = self.view.size();
        if window.inner_size() != PhysicalSize::new(w as u32, h as u32) {
            // The system resized it, as when it moves to another display.
            let _ = window.request_inner_size(PhysicalSize::new(w as u32, h as u32));
            return;
        }
        surface.show(window, &self.view.render(fonts));
        let r = self.view.caret(fonts);
        window.set_ime_cursor_area(PhysicalPosition::new(r.x, r.y), PhysicalSize::new(r.w as u32, r.h as u32));
    }
    fn redraw(&self) {
        if let (true, Some((w, _))) = (self.visible, &self.window) {
            w.request_redraw();
        }
    }

    fn clipboard(&mut self) -> Result<&mut arboard::Clipboard, String> {
        if self.clipboard.is_none() {
            self.clipboard = Some(arboard::Clipboard::new().map_err(|e| format!("剪贴板不可用：{e}"))?);
        }
        self.clipboard.as_mut().ok_or_else(|| "剪贴板不可用".into())
    }
    fn copy(&mut self, id: &str, how: How) -> Result<(), String> {
        let (item, bytes, file) = {
            let l = self.shared.library();
            let (i, b) = l.read(id)?;
            let f = l.file(&i);
            (i, b, f)
        };
        clipboard::put(self.clipboard()?, &item, &file, &bytes, how)?;
        if let Err(e) = self.shared.library().used(id) {
            eprintln!("{e}");
        }
        self.view.again();
        Ok(())
    }
    /// Keeps the pictures on the clipboard; text is typed.
    fn paste(&mut self) {
        let found = match self.clipboard() {
            Ok(c) => clipboard::grab(c),
            Err(e) => return self.view.tell(say(&e)),
        };
        if !found.pictures.is_empty() {
            self.view.tell(say("正在收藏…"));
            let (shared, proxy) = (self.shared.clone(), self.proxy.clone());
            std::thread::spawn(move || {
                let taken = Taken { frozen: found.frozen, ..shared.take(found.pictures, Vec::new()) };
                let _ = proxy.send_event(Msg::Taken(taken));
            });
        } else if let Some(t) = found.text {
            self.input(Input::Text(t.trim().chars().take(200).collect()));
        } else {
            self.view.tell(say("剪贴板里没有图片"));
        }
    }

    fn input(&mut self, input: Input) {
        if !self.visible {
            return;
        }
        let done = match self.view.input(input) {
            None => Ok(()),
            Some(Out::Close) => return self.hide(),
            Some(Out::Copy(id, how)) => match self.copy(&id, how) {
                Ok(()) => return self.hide(),
                e => e,
            },
            Some(Out::Tag(id, text)) => {
                let name = self.shared.library().get(&id).map(|i| i.name.clone()).unwrap_or_default();
                let r = self.shared.library().rename(&id, &name, words(&text));
                r.map(|()| self.view.tell(say("标签已保存")))
            }
            Some(Out::Remove(id)) => {
                let r = self.shared.library().remove(&[id]);
                r.map(|_| self.view.tell(say("已删除")))
            }
        };
        if let Err(e) = done {
            self.view.tell(say(&e));
        }
        self.fresh();
    }
    /// After a change that may have touched the pictures.
    fn fresh(&mut self) {
        self.fill();
        self.redraw();
    }

    fn key(&mut self, e: KeyEvent) {
        if e.state != ElementState::Pressed {
            return;
        }
        let command = if cfg!(target_os = "macos") { self.mods.super_key() } else { self.mods.control_key() && !self.mods.alt_key() };
        let input = match &e.logical_key {
            Key::Named(n) => match n {
                NamedKey::Escape => Input::Escape,
                NamedKey::Enter if !e.repeat => Input::Enter,
                NamedKey::Backspace if command => {
                    self.input(Input::All);
                    Input::Backspace
                }
                NamedKey::Backspace => Input::Backspace,
                NamedKey::Delete => Input::Delete,
                NamedKey::ArrowLeft => Input::Left,
                NamedKey::ArrowRight => Input::Right,
                NamedKey::ArrowUp => Input::Up,
                NamedKey::ArrowDown => Input::Down,
                NamedKey::Tab if self.mods.shift_key() => Input::Up,
                NamedKey::Tab => Input::Down,
                NamedKey::Home => Input::Home,
                NamedKey::End => Input::End,
                NamedKey::ContextMenu => Input::MenuKey,
                NamedKey::F10 if self.mods.shift_key() => Input::MenuKey,
                NamedKey::Space => Input::Text(" ".into()),
                _ => return,
            },
            Key::Character(c) if command => match c.to_lowercase().as_str() {
                "a" => Input::All,
                "w" | "q" => Input::Escape,
                "v" => {
                    self.paste();
                    return self.redraw();
                }
                _ => return,
            },
            _ => match e.text {
                Some(t) if !self.mods.super_key() => Input::Text(t.to_string()),
                _ => return,
            },
        };
        self.input(input);
    }

    fn answer(&mut self, el: &ActiveEventLoop, ask: Ask) -> Result<Value, String> {
        match ask {
            Ask::Show => self.show(el),
            Ask::Toggle => match &self.window {
                Some((w, _)) if self.visible && sys::focused(w) => self.hide(),
                _ => self.show(el),
            },
            Ask::Copy(id, how) => self.copy(&id, how)?,
            #[cfg(feature = "drive")]
            Ask::Drive(v) => return Ok(self.drive(&v)),
        }
        Ok(Value::Null)
    }

    #[cfg(feature = "drive")]
    fn drive(&mut self, v: &Value) -> Value {
        for e in v["input"].as_array().cloned().unwrap_or_default() {
            let n = e[1].as_f64().unwrap_or(0.0);
            let text = e[1].as_str().unwrap_or("").to_string();
            let input = match e[0].as_str().unwrap_or("") {
                "text" => Input::Text(text),
                "compose" => Input::Compose(text),
                "enter" => Input::Enter,
                "escape" => Input::Escape,
                "right" => Input::Right,
                "all" => Input::All,
                "paste" => {
                    self.paste();
                    continue;
                }
                // On what has this place among the offers.
                "menu" | "click" => {
                    let p = self.view.middle(n as usize);
                    self.input(Input::Move(p.0 - 1.0, p.1));
                    self.input(Input::Move(p.0, p.1));
                    if e[0] == "menu" { Input::Menu } else { Input::Click }
                }
                // The line of the menu with this text.
                "pick" => {
                    let Some((_, x, y)) = self.view.menu().into_iter().find(|l| l.0 == text) else { return Value::Null };
                    self.input(Input::Move(x, y));
                    Input::Click
                }
                _ => return Value::Null,
            };
            self.input(input);
        }
        if let (Some(file), Some(fonts)) = (v["file"].as_str(), self.fonts.as_mut()) {
            let img = self.view.render(fonts);
            if let Some(mut m) = tiny_skia::Pixmap::new(img.w as u32, img.h as u32) {
                m.data_mut().copy_from_slice(&img.px);
                let _ = m.save_png(file);
            }
        }
        let (query, chosen, ids) = self.view.state();
        let (pictures, frames) = self.view.loaded();
        let at = self.window.as_ref().map(|(w, _)| (w.outer_position().unwrap_or_default(), w.inner_size(), w.has_focus()));
        serde_json::json!({ "visible": self.visible, "focus": at.is_some_and(|a| a.2), "query": query, "chosen": chosen, "parts": self.view.parts(),
            "spots": (0..ids.len().min(12)).map(|i| self.view.middle(i)).collect::<Vec<_>>(), "ids": ids, "menu": self.view.menu(), "note": self.view.said(),
            "pictures": pictures, "frames": frames, "x": at.map(|a| a.0.x), "y": at.map(|a| a.0.y), "scale": self.view.side() as f64 / 96.0 })
    }
}

/// What to say about pictures taken in.
fn report(t: &Taken) -> String {
    match t {
        Taken { added: 0, same: 0, error, .. } => error.clone().unwrap_or_default(),
        Taken { frozen: true, .. } => "已收藏。网页动图只能复制到一帧，要保留动画请另存为文件后导入".into(),
        Taken { error: Some(e), added, .. } => format!("已收藏 {added} 张，其余未能收藏：{e}"),
        Taken { added: 0, .. } => "已经收藏过，已移到最前".into(),
        Taken { added: 1, .. } => "已收藏，右键可以加标签".into(),
        Taken { added, .. } => format!("已收藏 {added} 张"),
    }
}

impl ApplicationHandler<Msg> for App {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let a = Window::default_attributes()
            .with_title(say("表情包"))
            .with_resizable(false)
            .with_visible(false)
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_inner_size(LogicalSize::new(SIZE.0, SIZE.1));
        let window = match el.create_window(sys::attributes(a)) {
            Ok(w) => Rc::new(w),
            Err(e) => crate::fail(&e.to_string()),
        };
        sys::prepare(&window);
        let surface = Surface::new(&window).unwrap_or_else(|e| crate::fail(&e));
        self.view.rescale(window.scale_factor() as f32);
        self.window = Some((window, surface));
        // Drawn once unseen: the first time takes long, for the fonts have to
        // be read.
        self.view.reset();
        self.fill();
        self.load();
        if let Some(f) = self.fonts.as_mut() {
            self.view.render(f);
        }
    }

    fn user_event(&mut self, el: &ActiveEventLoop, msg: Msg) {
        match msg {
            Msg::Ask(ask, reply) => {
                let _ = reply.send(self.answer(el, ask));
            }
            Msg::Grab(reply) => {
                if let Ok(c) = self.clipboard() {
                    let _ = reply.send(clipboard::grab(c));
                }
            }
            Msg::Changed => {
                self.view.again();
                if self.visible {
                    self.fresh();
                }
            }
            Msg::Taken(t) => {
                self.view.tell(say(&report(&t)));
                if t.added + t.same > 0 {
                    self.view.newest();
                }
                self.fresh();
            }
            Msg::Picture(id, pic) => {
                self.view.picture(id, pic);
                self.redraw();
            }
            Msg::Film(id, frames) => {
                self.view.film(id, frames);
                self.redraw();
            }
        }
    }

    fn window_event(&mut self, _: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let input = match event {
            WindowEvent::RedrawRequested => return self.paint(),
            WindowEvent::CloseRequested => Input::Escape,
            WindowEvent::ModifiersChanged(m) => {
                self.mods = m.state();
                return;
            }
            WindowEvent::ThemeChanged(t) => {
                self.view.dark = t == Theme::Dark;
                return self.redraw();
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.view.rescale(scale_factor as f32);
                self.asked = Default::default();
                return self.fresh();
            }
            WindowEvent::Resized(s) => {
                if s.width == 0 && self.visible {
                    if let Some((w, _)) = &self.window {
                        w.set_minimized(false);
                    }
                    self.hide();
                }
                return self.redraw();
            }
            WindowEvent::Focused(on) => {
                if on {
                    (self.focused, self.doubt) = (true, None);
                } else if self.visible && self.focused {
                    if self.shown.elapsed() > SETTLED {
                        self.hide();
                    } else {
                        self.doubt = Some(self.shown + SETTLED);
                    }
                }
                return;
            }
            WindowEvent::KeyboardInput { event, is_synthetic: false, .. } => return self.key(event),
            WindowEvent::Ime(Ime::Preedit(t, _)) => Input::Compose(t),
            WindowEvent::Ime(Ime::Commit(t)) => Input::Text(t),
            WindowEvent::CursorMoved { position, .. } => Input::Move(position.x as f32, position.y as f32),
            WindowEvent::CursorLeft { .. } => Input::Leave,
            // On a Mac a click with Control is the right button.
            WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Left, .. } if cfg!(target_os = "macos") && self.mods.control_key() => Input::Menu,
            WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Left, .. } => Input::Click,
            WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Right, .. } => Input::Menu,
            WindowEvent::MouseWheel { delta, .. } => Input::Wheel(match delta {
                MouseScrollDelta::LineDelta(_, y) => y * 60.0 * self.view.side() as f32 / 96.0,
                MouseScrollDelta::PixelDelta(p) => p.y as f32,
            }),
            _ => return,
        };
        self.input(input);
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let now = Instant::now();
        if self.doubt.is_some_and(|t| t <= now) {
            self.doubt = None;
            if self.visible && !self.window.as_ref().is_some_and(|(w, _)| sys::focused(w)) {
                self.hide();
            }
        }
        if self.visible && self.view.run(now) {
            self.redraw();
        }
        let due = self.view.due().filter(|_| self.visible);
        el.set_control_flow([self.doubt, due].into_iter().flatten().min().map_or(ControlFlow::Wait, ControlFlow::WaitUntil));
    }
}
