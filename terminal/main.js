// 终端：标签、分屏、会话的输入输出、菜单和搜索。设置在 settings.js。
// 全部经宿主的本机通道 anypath.local 到达本机程序 ../terminal-service。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
};
const button = (text, run, style = "", label) => {
  const b = el("button", { type: "button", className: "btn " + style, textContent: text, onclick: run });
  if (label) b.setAttribute("aria-label", label);
  return b;
};
const icons = {
  home: "M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z",
  plus: "M12 5v14M5 12h14",
  bolt: "M13 3L5 14h6l-1 7 8-11h-6z",
  split: "M6 5h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM12 5v14",
  search: "M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0zM16 16l4 4",
  sliders: "M4 8h9M17 8h3M4 16h3M11 16h9M17 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM11 16a2 2 0 1 1-4 0 2 2 0 0 1 4 0z",
  more: "M6 12h.01M12 12h.01M18 12h.01",
  server: "M6 4h12a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM6 13h12a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2zM8 7.5h.01M8 16.5h.01",
  prompt: "M5 7l5 5-5 5M12 17h7",
  move: "M8 20V5M4 9l4-4 4 4M16 4v15M12 15l4 4 4-4",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  file: "M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM14 3v5h5",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  globe: "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0zM4 12h16M12 4c3 3 3 13 0 16M12 4c-3 3-3 13 0 16",
};
function icon(name) {
  const make = (tag, props) => {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(props)) n.setAttribute(k, v);
    return n;
  };
  const svg = make("svg", { viewBox: "0 0 24 24", class: "icon", "aria-hidden": "true" });
  svg.append(make("path", { d: icons[name] }));
  return svg;
}
for (const n of document.querySelectorAll("[data-icon]")) n.prepend(icon(n.dataset.icon));
const show = (id, on) => ($(id).hidden = !on);

let platform = "";
let state = { shells: [], sessions: [], settings: {}, layout: null, build: 0, home: "", hostProxy: "" };
const terms = new Map(); // 会话编号 → 终端
let tabs = []; // { root, active, box }；root 是会话编号，或 { dir, ratio, a, b }
let current = null;
const mac = () => platform === "macos";

function toast(text, type = "ok") {
  const node = el("div", { className: "toast " + type, textContent: text });
  node.setAttribute("role", type === "error" ? "alert" : "status");
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" ? 8000 : 4500);
}
const failed = (e) => toast(said(e) || tr("操作失败"), "error");

async function call(name, value = {}) {
  const r = await anypath.local(name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  let body;
  try {
    body = JSON.parse(r.body);
  } catch {
    throw Error(tr("操作失败"));
  }
  if (r.status !== 200) throw Object.assign(Error(said(body.error) || tr("操作失败")), { answered: true });
  return body;
}

// 确认，或给 value 时输入一个名称。取消返回 null。
function ask(title, text, yes, { danger, value } = {}) {
  return new Promise((done) => {
    const box = $("ask");
    const close = (v) => {
      box.close();
      done(v);
    };
    $("ask-title").textContent = title;
    $("ask-text").textContent = text;
    show("ask-text", text);
    show("ask-input", value !== undefined);
    $("ask-input").value = value ?? "";
    $("ask-yes").textContent = yes;
    $("ask-yes").className = "btn " + (danger ? "danger" : "primary");
    const accept = () => close(value !== undefined ? $("ask-input").value : true);
    $("ask-yes").onclick = accept;
    $("ask-input").onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) accept();
    };
    $("ask-no").onclick = () => close(null);
    box.oncancel = () => done(null);
    box.showModal();
    if (value !== undefined) $("ask-input").select();
  });
}

// ---- 菜单 ----

let closeMenu = () => {};
// items：{ text, key, run, off }、"-" 分隔、或说明文字。
function menu(x, y, items, right) {
  closeMenu();
  const before = document.activeElement;
  const box = el("div", { className: "menu" });
  box.setAttribute("role", "menu");
  for (const i of items) {
    if (i === "-") box.append(el("hr"));
    else if (typeof i === "string") box.append(el("p", { textContent: i }));
    else {
      const b = el("button", { type: "button", disabled: !!i.off }, el("span", { textContent: i.text }), i.key ? el("kbd", { textContent: i.key }) : null);
      b.setAttribute("role", "menuitem");
      b.setAttribute("aria-label", i.text);
      b.onclick = () => {
        closeMenu();
        i.run();
      };
      box.append(b);
    }
  }
  document.body.append(box);
  const w = box.offsetWidth,
    h = box.offsetHeight;
  box.style.left = Math.max(8, Math.min(right ? x - w : x, innerWidth - w - 8)) + "px";
  box.style.top = Math.max(8, Math.min(y, innerHeight - h - 8)) + "px";
  const outside = (e) => box.contains(e.target) || closeMenu();
  const keys = (e) => {
    const list = [...box.querySelectorAll("button:enabled")];
    const at = list.indexOf(document.activeElement);
    if (e.key === "ArrowDown") list[(at + 1) % list.length]?.focus();
    else if (e.key === "ArrowUp") list[(at - 1 + list.length) % list.length]?.focus();
    else if (e.key === "Escape" || e.key === "Tab") closeMenu();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  addEventListener("pointerdown", outside, true);
  box.addEventListener("keydown", keys);
  closeMenu = () => {
    closeMenu = () => {};
    removeEventListener("pointerdown", outside, true);
    box.remove();
    before?.focus?.();
  };
  box.querySelector("button:enabled")?.focus();
}
const under = (b, items) => {
  const r = b.getBoundingClientRect();
  menu(b === $("new") ? r.left : r.right, r.bottom + 4, items, b !== $("new"));
};

// ---- 外观 ----

const palettes = {
  dark: {
    black: "#2b343e", red: "#f0716b", green: "#5fc77f", yellow: "#dcb458", blue: "#69a5f5", magenta: "#c78bea", cyan: "#4cc3c9", white: "#cfd7df",
    brightBlack: "#7d8a98", brightRed: "#ff938d", brightGreen: "#83e09f", brightYellow: "#f3cf7a", brightBlue: "#93bffb", brightMagenta: "#dcaef6", brightCyan: "#79dde2", brightWhite: "#ffffff",
  },
  light: {
    black: "#18212b", red: "#c0322b", green: "#1c7c3c", yellow: "#8a6100", blue: "#1f5fbf", magenta: "#8b3fb0", cyan: "#0b7580", white: "#8793a0",
    brightBlack: "#5c6875", brightRed: "#d9473f", brightGreen: "#26924a", brightYellow: "#a37400", brightBlue: "#3478dd", brightMagenta: "#a256c7", brightCyan: "#148a96", brightWhite: "#4a5562",
  },
};
// id 为空时跟随 AnyPath。
function theme(id = state.settings.theme) {
  const fixed = schemeTheme(id);
  if (fixed) return fixed;
  const css = getComputedStyle(document.body);
  const probe = el("i", { hidden: true });
  document.body.append(probe);
  const color = (name) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  };
  const accent = color("--accent");
  probe.remove();
  return {
    ...palettes[anypath.theme === "dark" ? "dark" : "light"],
    background: css.backgroundColor,
    foreground: css.color,
    cursor: accent,
    cursorAccent: css.backgroundColor,
    selectionBackground: anypath.theme === "dark" ? "#3d5a80aa" : "#a9cdf5aa",
  };
}
function paint() {
  const t = theme();
  $("stage").style.setProperty("--term-bg", t.background);
  for (const x of terms.values()) x.x.options.theme = t;
}
const fonts = () =>
  (mac() ? '"SF Mono", Menlo, Monaco, ' : '"Cascadia Mono", "Cascadia Code", Consolas, "DejaVu Sans Mono", ') + '"PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", monospace';

// ---- 一个终端 ----

class Term {
  // back：页面回来时接上已有的会话；否则会话刚刚打开。
  constructor(info, back) {
    this.info = info;
    this.title = "";
    this.over = false;
    this.gone = false;
    this.at = 0;
    this.pending = "";
    this.sending = false;
    this.used = back;
    this.replay = back; // 重放期间，终端对旧输出里查询的回答不能送给程序
    this.x = new Xterm.Terminal({
      allowProposedApi: true, // 宽度表和搜索标记需要
      fontFamily: fonts(),
      fontSize: state.settings.font,
      scrollback: 10000,
      theme: theme(),
      cursorBlink: true,
      macOptionIsMeta: false,
      minimumContrastRatio: 3,
      ...(platform === "windows" ? { windowsPty: { backend: "conpty", buildNumber: state.build } } : {}),
      linkHandler: { activate: (e, uri) => follow(e, uri) },
    });
    this.fitter = new Xterm.FitAddon();
    this.finder = new Xterm.SearchAddon();
    for (const a of [this.fitter, this.finder, new Xterm.Unicode11Addon(), new Xterm.WebLinksAddon((e, uri) => follow(e, uri))]) this.x.loadAddon(a);
    this.x.unicode.activeVersion = "11";
    this.finder.onDidChangeResults(({ resultIndex: i, resultCount: n }) => {
      if (active() === this) $("find-count").textContent = n ? `${i + 1}/${n}` : $("find-text").value ? tr("没有") : "";
    });
    this.x.onData((d) => this.replay || this.type(d));
    this.x.onTitleChange((t) => {
      this.title = t;
      drawTabs();
    });
    this.x.onBell(() => {
      const tab = tabs.find((t) => leaves(t.root).includes(this.info.id));
      if (!tab || tab === current || this.replay) return;
      tab.bell = true;
      drawTabs();
    });
    this.x.attachCustomKeyEventHandler((e) => this.key(e));
    this.screen = el("div", { className: "term" });
    this.ended = el("div", { className: "ended", hidden: true });
    this.size = el("div", { className: "size", hidden: true });
    this.size.setAttribute("aria-hidden", "true");
    this.box = el("div", { className: "pane" }, this.screen, this.ended, this.size);
    this.box.addEventListener("focusin", () => activate(this.info.id));
    this.box.addEventListener("contextmenu", (e) => this.menu(e));
    new ResizeObserver(() => this.fit()).observe(this.screen);
  }

  // 别的标签只是移到画面外，仍有尺寸：照常读输出、认标题、响铃和退出，但不重画。
  fit() {
    if (!this.screen.clientWidth || !this.screen.clientHeight || this.gone) return;
    if (!this.x.element) this.x.open(this.screen);
    this.fitter.fit();
    if (!this.reading) {
      this.reading = true;
      this.resize();
      this.x.onResize(() => (this.resize(), this.showSize()));
      this.read();
    }
  }

  // 大小改变时短暂显示行列数。
  showSize() {
    this.size.textContent = `${this.x.cols} × ${this.x.rows}`;
    this.size.hidden = false;
    clearTimeout(this.sized);
    this.sized = setTimeout(() => (this.size.hidden = true), 900);
  }

  // 尺寸只发最新的，一次一个，避免先后颠倒。
  async resize() {
    if (this.sizing) return void (this.resized = true);
    this.sizing = true;
    do {
      this.resized = false;
      const { cols, rows } = this.x;
      await call("resize", { id: this.info.id, cols, rows }).catch(() => {});
    } while (this.resized);
    this.sizing = false;
  }

  async read() {
    let until = null; // 重放到这里为止
    while (!this.gone) {
      let r;
      try {
        r = await call("read", { id: this.info.id, at: this.at });
      } catch (e) {
        if (this.gone) return;
        if (e.answered) return lost(this);
        await new Promise((done) => setTimeout(done, 1000));
        continue;
      }
      if (this.gone) return;
      if (r.reset && this.at) {
        this.replay = true;
        until = null;
        this.x.reset();
      }
      if (this.replay && until === null) until = r.end;
      // 等它画完再取下一段：输出太快时由程序放慢命令。
      if (r.text) await new Promise((done) => this.x.write(r.text, done));
      this.at = r.next;
      if (this.replay && this.at >= until) {
        this.replay = false;
        // 全屏程序按现在的尺寸重画。
        if (this.x.buffer.active.type === "alternate" && !r.over) {
          const { cols, rows } = this.x;
          await call("resize", { id: this.info.id, cols, rows: Math.max(1, rows - 1) }).catch(() => {});
          await this.resize();
        }
      }
      if (r.over) return this.end(r.code);
    }
  }

  // 本机请求是并行的，先后不保证：每次只发一个，其间的按键合并到下一个。
  async type(data) {
    if (this.over || this.gone) return;
    this.used = true;
    this.pending += data;
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.pending) {
        const part = this.pending.slice(0, 500_000);
        this.pending = this.pending.slice(part.length);
        await call("input", { id: this.info.id, data: part });
      }
    } catch (e) {
      this.pending = "";
      if (!this.over && !this.gone) failed(e);
    } finally {
      this.sending = false;
    }
  }

  end(code) {
    this.over = true;
    this.x.options.cursorBlink = false;
    drawTabs();
    const cut = this.info.remote && code === 255; // ssh 自己出错
    // 服务器上的退出代码是最后一条命令的，Ubuntu 默认还总是 1：用过就算正常退出。
    if (code === 0 || (this.info.remote && !cut && this.used)) return removePane(this.info.id);
    const again = button(cut ? tr("重新连接") : tr("重新打开"), () => reopen(this));
    this.ended.replaceChildren(
      el("span", { textContent: cut ? tr("没有连上，或连接已断开") : tr("已退出，代码 {0}", code) }),
      again,
      button(tr("关闭"), () => removePane(this.info.id)),
    );
    this.ended.hidden = false;
    // 正在用它：按回车就重新连接。
    if (cut && this.screen.contains(document.activeElement)) again.focus();
  }

  label() {
    if (this.info.name) return this.info.name;
    if (this.info.remote) return this.info.kind;
    // Windows 的标题常是程序的完整路径。
    const t = this.title.replace(/^.*\\([^\\]+?)(\.exe)?$/i, "$1").trim();
    return t || this.info.kind;
  }

  key(e) {
    if (e.type !== "keydown") return true;
    const k = e.key.toLowerCase();
    if (mac()) {
      if (!e.metaKey || k !== "c" || !this.x.hasSelection()) return true;
      e.preventDefault();
      this.copy();
      return false;
    }
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      if (k === "c" && (e.shiftKey || this.x.hasSelection())) {
        e.preventDefault();
        this.copy();
        return false;
      }
      if (k === "v") return false; // 交给浏览器，随后有粘贴事件
    }
    return true;
  }

  copy() {
    if (!this.x.hasSelection()) return;
    const box = el("textarea", { value: this.x.getSelection(), className: "copying" });
    document.body.append(box);
    box.select();
    const ok = document.execCommand("copy");
    box.remove();
    this.x.focus();
    if (ok) this.x.clearSelection();
    else toast(tr("没能复制"), "error");
  }

  async paste() {
    try {
      const { text } = await call("clipboard");
      if (text) this.x.paste(text);
      else toast(tr("剪贴板里没有文字"));
    } catch (e) {
      failed(e);
    }
    this.x.focus();
  }

  menu(e) {
    // 用鼠标的程序自己处理右键；按住 Shift 仍打开菜单。
    if (this.x.modes.mouseTrackingMode !== "none" && !e.shiftKey) return e.preventDefault();
    e.preventDefault();
    activate(this.info.id);
    const c = mac() ? "⌘" : "Ctrl+Shift+";
    // ls 会给带空格的名称加引号。
    const name = this.x.getSelection().trim().replace(/^(['"])(.*)\1$/, "$2");
    const one = name && name.length <= 1000 && !/[\r\n]/.test(name);
    menu(e.clientX, e.clientY, [
      { text: tr("复制"), key: c + "C", off: !this.x.hasSelection(), run: () => this.copy() },
      { text: tr("粘贴"), key: c + "V", run: () => this.paste() },
      { text: tr("全选"), run: () => (this.x.focus(), this.x.selectAll()) },
      { text: tr("搜索"), key: c + "F", run: openFind },
      { text: tr("清屏"), key: mac() ? "⌘K" : "", run: () => this.x.clear() },
      ...(canMove(this)
        ? ["-", ...(one ? [{ text: tr("下载「{0}」", name.length > 24 ? "…" + name.slice(-23) : name), run: () => openFiles({ path: name }) }] : []), { text: tr("传文件…"), run: () => openFiles() }]
        : []),
      "-",
      ...splitItems(),
      "-",
      { text: tr("重命名"), run: () => rename(this) },
      { text: tr("关闭"), key: c + "W", run: () => closePane(this.info.id) },
    ]);
  }

  dispose() {
    this.gone = true;
    this.x.dispose();
    this.box.remove();
  }
}

function follow(e, uri) {
  if (mac() ? e.metaKey : e.ctrlKey) call("url", { url: uri }).catch(failed);
  else toast(tr("按住 {0} 点击才打开链接", mac() ? "⌘" : "Ctrl"));
}

// ---- 标签和分屏 ----

const leaves = (n) => (typeof n === "string" ? [n] : [...leaves(n.a), ...leaves(n.b)]);
const active = () => current && terms.get(current.active);
// 把树里的一个会话换成 next；next 为 null 时去掉它，由旁边的占满。
function swap(n, id, next) {
  if (typeof n === "string") return n === id ? next : n;
  const a = swap(n.a, id, next),
    b = swap(n.b, id, next);
  if (a === null) return b;
  if (b === null) return a;
  return Object.assign(n, { a, b });
}

function draw(tab) {
  const build = (n) => {
    if (typeof n === "string") return terms.get(n).box;
    const a = build(n.a),
      b = build(n.b);
    const line = el("div", { className: "divider", tabIndex: 0 });
    const box = el("div", { className: "split" }, a, line, b);
    box.dataset.dir = n.dir;
    line.setAttribute("role", "separator");
    line.setAttribute("aria-orientation", n.dir === "row" ? "vertical" : "horizontal");
    line.setAttribute("aria-label", tr("调整分屏大小"));
    const set = (ratio) => {
      n.ratio = Math.min(0.9, Math.max(0.1, ratio));
      a.style.flex = `${n.ratio} 1 0`;
      b.style.flex = `${1 - n.ratio} 1 0`;
    };
    set(n.ratio);
    line.onmousedown = (e) => e.preventDefault(); // 焦点留在终端里
    line.onpointerdown = (e) => {
      line.setPointerCapture(e.pointerId);
      line.onpointermove = (m) => {
        const r = box.getBoundingClientRect();
        set(n.dir === "row" ? (m.clientX - r.left) / r.width : (m.clientY - r.top) / r.height);
      };
    };
    line.onpointerup = () => {
      line.onpointermove = null;
      keep();
    };
    line.onkeydown = (e) => {
      const step = { ArrowLeft: -0.05, ArrowUp: -0.05, ArrowRight: 0.05, ArrowDown: 0.05 }[e.key];
      if (step) set(n.ratio + step), keep(), e.preventDefault();
    };
    return box;
  };
  tab.box ??= el("div", { className: "screen" });
  if (!tab.box.isConnected) $("stage").append(tab.box);
  for (const id of leaves(tab.root)) terms.get(id).box.style.flex = "";
  tab.box.replaceChildren(build(tab.root));
  tab.box.classList.toggle("many", typeof tab.root !== "string");
}

function drawTabs() {
  $("tabs").replaceChildren(
    ...tabs.map((t) => {
      const term = terms.get(t.active);
      const text = term.label();
      const pick = el("button", { type: "button", className: "label", title: about(term), onclick: () => select(t) }, term.info.remote ? el("i", { className: term.over ? "dot off" : "dot" }) : icon("prompt"), term.info.proxy ? el("small", { textContent: tr("代理") }) : null, text);
      pick.setAttribute("role", "tab");
      pick.setAttribute("aria-selected", t === current);
      pick.ondblclick = () => rename(term);
      const shut = el("button", { type: "button", className: "shut", textContent: "✕", onclick: () => closeTab(t) });
      shut.setAttribute("aria-label", tr("关闭 · {0}", text));
      const box = el("div", { className: "tab", onauxclick: (e) => e.button === 1 && closeTab(t) }, pick, shut);
      if (t === current) box.dataset.current = "";
      if (t.bell) box.dataset.bell = "";
      return box;
    }),
  );
  drawTools();
  if (!current && !$("home").hidden) drawHome();
  $("tabs").querySelector("[data-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function drawTools() {
  const t = active();
  show("tools", !!t);
  show("files-open", canMove(t));
}
// 鼠标停在标签上时的说明。远程的只知道 ssh 还在不在，不知道有没有登录。
function about(term) {
  const { remote, address, kept } = term.info;
  if (!remote) return term.label();
  return [term.label(), address, kept && tr("保持会话 · {0}", kept), term.over && tr("已断开")].filter((x, i, all) => x && all.indexOf(x) === i).join("\n");
}

function select(tab) {
  current = tab;
  for (const t of tabs) t.box.toggleAttribute("data-away", t !== tab);
  $("home-open").toggleAttribute("data-current", !tab);
  if (tab) show("home", false);
  else openHome();
  if (tab) {
    tab.bell = false;
    activate(tab.active);
    for (const id of leaves(tab.root)) terms.get(id).fit();
    const t = active();
    if (t.over && !t.ended.hidden) t.ended.querySelector("button").focus();
    else t.x.focus();
  } else closeFind(true);
  drawTabs();
  watching();
  keep();
}

function activate(id) {
  const tab = tabs.find((t) => leaves(t.root).includes(id));
  if (!tab) return;
  const changed = tab.active !== id;
  tab.active = id;
  for (const x of leaves(tab.root)) terms.get(x).box.toggleAttribute("data-active", x === id);
  if (changed) drawTabs(), keep();
}

// 布局存在程序的内存里，页面回来时恢复。
let keeping;
function keep() {
  clearTimeout(keeping);
  keeping = setTimeout(() => {
    call("layout", { layout: { tabs: tabs.map((t) => ({ root: t.root, active: t.active })), current: tabs.indexOf(current) } }).catch(() => {});
  }, 50);
}

// 只认得出还在的会话；没有位置的会话自成一个标签。
function restore() {
  const left = new Set(state.sessions.map((s) => s.id));
  const read = (n, depth = 0) => {
    if (typeof n === "string") return left.delete(n) ? n : null;
    if (!n || typeof n !== "object" || depth > 20) return null;
    const a = read(n.a, depth + 1),
      b = read(n.b, depth + 1);
    if (a === null || b === null) return a ?? b;
    return { dir: n.dir === "col" ? "col" : "row", ratio: Number(n.ratio) || 0.5, a, b };
  };
  for (const s of state.sessions) terms.set(s.id, new Term(s, true));
  for (const t of state.layout?.tabs || []) {
    const root = read(t.root);
    if (root !== null) tabs.push({ root, active: leaves(root).includes(t.active) ? t.active : leaves(root)[0] });
  }
  for (const id of left) tabs.push({ root: id, active: id });
  for (const t of tabs) draw(t);
  // -1：离开时停在首页。
  select(state.layout?.current === -1 ? null : tabs[state.layout?.current] || tabs[0] || null);
}

const measure = () => {
  const x = active()?.x;
  return x ? { cols: x.cols, rows: x.rows } : { cols: 80, rows: 24 };
};

let opening = false;
async function start(options) {
  if (opening) return null;
  opening = true;
  try {
    const info = await call("open", { ...measure(), ...options });
    const term = new Term(info, false);
    terms.set(info.id, term);
    return term;
  } catch (e) {
    failed(e);
    return null;
  } finally {
    opening = false;
  }
}

async function openTab(options = {}) {
  const term = await start(options);
  if (!term) return;
  const tab = { root: term.info.id, active: term.info.id };
  tabs.splice(current ? tabs.indexOf(current) + 1 : tabs.length, 0, tab);
  draw(tab);
  select(tab);
}

async function split(dir) {
  const tab = current;
  const from = tab?.active;
  if (!from) return openTab();
  const term = await start({ from });
  if (!term) return;
  if (!terms.has(from)) return void addTab(term);
  tab.root = swap(tab.root, from, { dir, ratio: 0.5, a: from, b: term.info.id });
  tab.active = term.info.id;
  draw(tab);
  select(tab);
}
function addTab(term) {
  const tab = { root: term.info.id, active: term.info.id };
  tabs.push(tab);
  draw(tab);
  select(tab);
}
const splitItems = () => [
  { text: tr("向右分屏"), key: mac() ? "⌘D" : "Ctrl+Shift+D", run: () => split("row") },
  { text: tr("向下分屏"), key: mac() ? "⇧⌘D" : "Ctrl+Shift+E", run: () => split("col") },
];

async function reopen(old) {
  const term = await start({ again: old.info.id, shell: old.info.shell, dir: old.info.dir, proxy: old.info.proxy, name: old.info.name });
  if (!term) return;
  const tab = tabs.find((t) => leaves(t.root).includes(old.info.id));
  if (!tab) return addTab(term);
  tab.root = swap(tab.root, old.info.id, term.info.id);
  tab.active = term.info.id;
  forget(old.info.id);
  draw(tab);
  select(tab);
}

function forget(id) {
  terms.get(id)?.dispose();
  terms.delete(id);
  call("close", { id }).catch(() => {});
}

function removePane(id) {
  const tab = tabs.find((t) => leaves(t.root).includes(id));
  if (!tab) return forget(id);
  const root = swap(tab.root, id, null);
  if (root === null) {
    const i = tabs.indexOf(tab);
    tabs.splice(i, 1);
    tab.box.remove();
    forget(id);
    if (tab === current) select(tabs[Math.min(i, tabs.length - 1)] || null);
    else drawTabs(), keep();
    return;
  }
  tab.root = root;
  if (tab.active === id) tab.active = leaves(root)[0];
  forget(id);
  draw(tab);
  if (tab === current) select(tab);
  else drawTabs(), keep();
}

// 程序说没有这个会话了：设备程序重启过。
function lost(term) {
  if (!terms.has(term.info.id)) return;
  toast(tr("「{0}」已结束", term.label()), "error");
  removePane(term.info.id);
}

async function mayClose(ids) {
  const busy = await Promise.all(ids.map((id) => (terms.get(id)?.over ? { busy: false } : call("busy", { id }).catch(() => ({ busy: false })))));
  const n = busy.filter((b) => b.busy).length;
  if (busy.some((b) => b.moving)) return (await ask(tr("正在传文件，仍要关闭？"), tr("没有传完的文件会中断。"), tr("关闭"), { danger: true })) !== null;
  if (n === 1 && terms.get(ids[busy.findIndex((b) => b.busy)])?.info.remote)
    return (await ask(tr("断开与服务器的连接？"), tr("里面正在运行的命令可能会结束。"), tr("断开"), { danger: true })) !== null;
  return !n || (await ask(n > 1 ? tr("关闭 {0} 个正在运行命令的终端？", n) : tr("关闭正在运行命令的终端？"), tr("里面的命令会结束。"), tr("关闭"), { danger: true })) !== null;
}
async function closePane(id) {
  if (await mayClose([id])) removePane(id);
}
async function closeTab(tab) {
  const ids = leaves(tab.root);
  if (await mayClose(ids)) for (const id of ids) removePane(id);
}

async function rename(term) {
  const name = await ask(tr("终端名称"), "", tr("确定"), { value: term.info.name || "" });
  if (name === null) return term.x.focus();
  term.info.name = name.trim();
  drawTabs();
  call("rename", { id: term.info.id, name }).catch(failed);
  term.x.focus();
}

// ---- 搜索 ----

const marks = { matchOverviewRuler: "#00856f", activeMatchColorOverviewRuler: "#e08a00", matchBackground: "#7fbfae", activeMatchBackground: "#ffc04d" };
const find = (back, incremental) => {
  const text = $("find-text").value;
  const t = active();
  if (!t) return;
  if (!text) return t.finder.clearDecorations(), ($("find-count").textContent = "");
  t.finder[back ? "findPrevious" : "findNext"](text, { decorations: marks, incremental });
};
function openFind() {
  if (!active()) return;
  show("find", true);
  $("find-text").focus();
  $("find-text").select();
}
function closeFind(quiet) {
  show("find", false);
  for (const t of terms.values()) t.finder.clearDecorations();
  if (!quiet) active()?.x.focus();
}
$("find-text").oninput = () => find(false, true);
$("find-text").onkeydown = (e) => {
  if (e.key === "Enter" && !e.isComposing) find(e.shiftKey);
  else if (e.key === "Escape") closeFind();
};
$("find-up").onclick = () => find(true);
$("find-down").onclick = () => find(false);
$("find-close").onclick = () => closeFind();

// ---- 常用命令 ----

function useCommand(c) {
  if (c.mode === "tab") return openTab({ command: c.command, dir: c.dir || "", proxy: !!c.proxy, name: c.name });
  const t = active();
  if (!t || t.over) return toast(tr("请先打开一个终端"), "error");
  t.x.focus();
  t.x.paste(c.command);
  if (c.mode === "run") t.type("\r");
}

// ---- 首页 ----

const hostItems = () => [
  ...state.settings.hosts.map((h) => ({ name: h.name || h.address, more: [h.name && h.address, h.port && tr("端口 {0}", h.port)].filter(Boolean).join(" · "), shell: "host:" + h.id, saved: h })),
  // 配置里的主机，已经另外保存的不重复列。
  ...(state.known || []).filter((k) => !state.settings.hosts.some((h) => h.address === k)).map((k) => ({ name: k, more: tr("来自 ~/.ssh/config"), shell: "ssh:" + k })),
];
function shellItems() {
  const first = state.shells.find((s) => s.id === state.settings.shell) || state.shells[0];
  return [...state.shells].sort((a, b) => (b === first) - (a === first)).map((s) => ({ ...s, first: s === first }));
}
const sessionOf = (shell) => {
  const all = [...terms.values()].filter((t) => t.info.shell === shell);
  return all.find((t) => !t.over) || all[0];
};
// 已经打开的就过去，不再连一次。
function goHost(shell) {
  const t = sessionOf(shell);
  const tab = t && tabs.find((x) => leaves(x.root).includes(t.info.id));
  if (!tab) return openTab({ shell });
  tab.active = t.info.id;
  select(tab);
}
async function saveHosts(hosts) {
  state.settings = await call("settings", { settings: { ...state.settings, hosts } });
  if (!current) drawHome();
}
function hostMenu(b, h) {
  const rest = () => state.settings.hosts.filter((x) => x.id !== h.saved.id);
  under(b, [
    { text: sessionOf(h.shell) ? tr("再开一个") : tr("连接"), run: () => openTab({ shell: h.shell }) },
    ...(h.saved
      ? [
          { text: tr("修改…"), run: () => editHost(tr("保存"), (n) => saveHosts(state.settings.hosts.map((x) => (x.id === h.saved.id ? n : x))), h.saved) },
          {
            text: tr("删除"),
            run: async () => {
              if ((await ask(tr("删除「{0}」？", h.name), tr("只从列表里删除，已打开的连接不受影响。"), tr("删除"), { danger: true })) !== null) saveHosts(rest()).catch(failed);
            },
          },
        ]
      : [{ text: tr("保存到列表…"), run: () => editHost(tr("保存"), (n) => saveHosts([...state.settings.hosts, n]), { address: h.name }) }]),
  ]);
}

let homeShown = "";
function drawHome() {
  const hosts = hostItems().map((h) => ({ ...h, live: sessionOf(h.shell) ? (sessionOf(h.shell).over ? tr("已断开") : tr("已打开")) : "" }));
  const shells = shellItems();
  // 没有变化就不重画，免得换掉正要点的按钮。
  const now = JSON.stringify([hosts, shells]);
  if (now === homeShown) return;
  homeShown = now;
  const had = $("home").contains(document.activeElement) && document.activeElement !== $("go-text");
  const local = (name, pic, run, style, tag) => {
    const b = el("button", { type: "button", className: style, onclick: run }, icon(pic), el("span", { textContent: name }), tag ? el("span", { className: "tag", textContent: tag }) : null);
    b.setAttribute("aria-label", name);
    return b;
  };
  $("home-shells").replaceChildren(
    ...shells.map((s) => local(s.name, "prompt", () => openTab({ shell: s.id }), "", s.first && tr("默认"))),
    local(tr("指定目录…"), "folder", openIn, "minor"),
    local(tr("走代理"), "globe", () => openTab({ proxy: true }), "minor"),
  );
  $("home-hosts").replaceChildren(
    ...hosts.map((h) => {
      const tags = [h.live && el("span", { className: h.live === tr("已打开") ? "tag live" : "tag", textContent: h.live }), h.saved?.keep && el("span", { className: "tag plan", textContent: tr("保持会话") })].filter(Boolean);
      const open = hostButton(h.name, h.more, () => goHost(h.shell), ...tags);
      const more = el("button", { type: "button", className: "tool", onclick: () => hostMenu(more, h) }, icon("more"));
      more.setAttribute("aria-label", tr("更多 · {0}", h.name));
      return el("div", { className: "host" }, open, more);
    }),
    ...(hosts.length ? [] : [el("p", { className: "hint", textContent: tr("还没有服务器。添加后点一下就能连接。") })]),
  );
  filterHome();
  if (had) focusHome();
}
function hostButton(name, more, run, ...tags) {
  const mark = el("span", { className: "mark" }, icon("server"));
  const b = el("button", { type: "button", className: "open", onclick: run }, mark, el("span", { className: "about" }, el("strong", { textContent: name }), more ? el("small", { textContent: more }) : null), ...tags);
  b.setAttribute("aria-label", name);
  return b;
}

// 从别处复制来的整条命令也认得开头的 ssh。
const typedAddress = () => $("go-text").value.trim().replace(/^ssh\s+/, "");
function filterHome() {
  const text = typedAddress().toLowerCase();
  const list = $("home-hosts");
  list.querySelector(".direct")?.remove();
  for (const n of [...list.children, ...$("home-shells").children]) n.hidden = !!text && !n.textContent.toLowerCase().includes(text);
  // 没有保存过的地址：直接连接，不保存。
  if (text && !/\s/.test(text) && !hostItems().some((h) => h.name.toLowerCase() === text || h.saved?.address.toLowerCase() === text)) {
    const address = typedAddress();
    const row = el("div", { className: "host direct" }, hostButton(tr("连接 {0}", address), tr("不保存到列表"), () => openTab({ shell: "ssh:" + address })));
    if (text.includes("@")) list.prepend(row);
    else list.append(row);
  }
  const locals = [...$("home-shells").children].some((n) => !n.hidden);
  show("home-shells-box", locals);
  show("go-none", !locals && ![...list.children].some((n) => !n.hidden));
  show("go-key", text);
}
const homeButtons = () => [...$("home").querySelectorAll(".open, #home-shells button")].filter((b) => b.offsetParent);
$("go-text").oninput = filterHome;
$("home").onkeydown = (e) => {
  const list = [$("go-text"), ...homeButtons()];
  const at = list.indexOf(document.activeElement);
  if (e.isComposing || at < 0) return;
  if (e.key === "ArrowDown") list[Math.min(at + 1, list.length - 1)].focus();
  else if (e.key === "ArrowUp") list[Math.max(at - 1, 0)].focus();
  else if (e.key === "Escape" && $("go-text").value) {
    $("go-text").value = "";
    filterHome();
    $("go-text").focus();
  } else if (e.key === "Enter" && at === 0) {
    // 什么都没输入时打开默认终端。
    // 有匹配的先用匹配的，写了 @ 才当作新地址。
    if (typedAddress()) (list.find((b, i) => i && (typedAddress().includes("@") || !b.closest(".direct"))) || list[1])?.click();
    else openTab();
  } else return;
  e.preventDefault();
};
async function openHome() {
  $("go-text").value = "";
  drawHome();
  filterHome();
  show("home", true);
  focusHome();
  // 配置文件可能刚改过。
  const { known } = await call("known").catch(() => state);
  state.known = known;
  if (!$("home").hidden) drawHome();
}
const focusHome = () => covered() || $("go-text").focus();
async function openIn() {
  const dir = await anypath.pickDirectory().catch(failed);
  if (dir) openTab({ dir });
}

// ---- 按钮和快捷键 ----

$("home-open").onclick = () => select(null);
$("home-add").onclick = () => addHost();
$("find-open").onclick = () => openFind();
$("new").onclick = async () => {
  const { known } = await call("known").catch(() => state);
  state.known = known;
  const hosts = hostItems();
  const open = (h) => ({ text: h.name, key: h.saved?.keep ? tr("保持会话") : "", run: () => openTab({ shell: h.shell }) });
  const [saved, others] = [hosts.filter((h) => h.saved), hosts.filter((h) => !h.saved)];
  under($("new"), [
    ...shellItems().map((s) => ({ text: s.name, key: s.first ? (mac() ? "⌘T" : "Ctrl+Shift+T") : "", run: () => openTab({ shell: s.id }) })),
    { text: tr("走代理的终端"), run: () => openTab({ proxy: true }) },
    { text: tr("在指定目录打开…"), run: openIn },
    "-",
    ...(saved.length ? [tr("远程服务器"), ...saved.map(open)] : []),
    ...(others.length ? [tr("来自 ~/.ssh/config"), ...others.map(open)] : []),
    { text: tr("添加服务器…"), run: addHost },
    { text: tr("管理服务器"), run: () => openSettings("s-hosts") },
  ]);
};
$("commands").onclick = () =>
  under($("commands"), [
    ...state.settings.commands.map((c) => ({ text: c.name || c.command, key: { type: tr("填入"), tab: tr("新标签") }[c.mode] || "", run: () => useCommand(c) })),
    state.settings.commands.length ? "-" : tr("还没有常用命令。"),
    { text: tr("管理常用命令"), run: () => openSettings("s-commands") },
  ]);
$("split").onclick = () => under($("split"), splitItems());

const covered = () => !$("settings").hidden || $("ask").open || $("command").open || $("host").open || $("files").open;
document.addEventListener(
  "keydown",
  (e) => {
    if (covered() || e.isComposing) return;
    const k = e.key.toLowerCase();
    const m = mac() ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
    let run;
    if (e.ctrlKey && k === "tab" && tabs.length) {
      const i = tabs.indexOf(current) + (e.shiftKey ? -1 : 1);
      run = () => select(tabs[(i + tabs.length) % tabs.length]);
    } else if (m && k === "t") run = () => openTab();
    else if (m && k === "w") run = () => current && closePane(current.active);
    else if (m && k === "d") run = () => split(mac() && e.shiftKey ? "col" : "row");
    else if (m && !mac() && k === "e") run = () => split("col");
    else if (m && k === "f") run = openFind;
    else if (m && mac() && k === "k") run = () => active()?.x.clear();
    else if (m && mac() && k >= "1" && k <= "9") run = () => tabs[k - 1] && select(tabs[k - 1]);
    if (!run) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) run();
  },
  true,
);

// 告诉程序哪些终端正被看着，看着的不提醒。
function watching() {
  if (document.visibilityState === "visible" && document.hasFocus() && current && !covered()) call("watching", { ids: leaves(current.root) }).catch(() => {});
}
setInterval(watching, 3000);
addEventListener("focus", () => {
  // 宿主把键盘交给了这个页面。
  if (document.activeElement === document.body && !covered()) current ? active().x.focus() : focusHome();
  watching();
});

// 铺满到宿主的标题栏那一行，告诉它哪一段空着、可以拖动窗口。
let told = "";
function titleBar() {
  if (!anypath.titleBar || $("app").hidden) return;
  const r = $("settings").hidden && innerWidth > 640 ? document.querySelector(".space").getBoundingClientRect() : { left: 0, right: innerWidth };
  const now = [Math.ceil(r.left), Math.floor(r.right)];
  if (told === String(now)) return;
  told = String(now);
  anypath.titleBar(...now).catch(() => {});
}
const moved = new ResizeObserver(titleBar);
for (const n of [document.querySelector(".space"), $("tabs"), $("settings")]) moved.observe(n);

(async () => {
  const ready = await anypath.ready;
  platform = ready.platform || "";
  if (!ready.local) {
    $("unsupported").textContent = /windows|macos|linux/.test(platform)
      ? tr("插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。")
      : tr("「终端」只能在 Windows、macOS 或 Linux 电脑上使用。");
    return show("unsupported", true);
  }
  try {
    const r = await anypath.local("state");
    const s = JSON.parse(r.body);
    if (r.status !== 200) throw Error(said(s.error) || tr("读取失败"));
    state = s;
  } catch (e) {
    $("unsupported").textContent = said(e);
    return show("unsupported", true);
  }
  anypath.onTheme(paint);
  show("app", true);
  titleBar();
  paint();
  restore();
  refreshTransfers();
})();
