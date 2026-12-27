// 经宿主访问账号内设备的文件类服务。服务名和文案在 product.js，本机设置页在 local.js；
// 「网盘」插件复用本文件。插件拿不到代理令牌和会话，宿主替它选路（直连、组网中继或经服务器转发）。
const $ = (id) => document.getElementById(id);
const state = {
  platform: "web",
  devices: [],
  drawn: "", // 上次画出的设备与共享
  device: null, // 当前设备
  share: null, // {name, mode}
  path: "",
  entries: [],
  status: "idle", // idle | loading | ready | offline | error
  error: "",
  filter: "",
  view: "devices", // 窄屏：devices | files
  local: "", // 右侧显示的本机设置页：左侧「本机」下按钮的 data-page
  hasLocal: false, // 本机运行着本插件的程序
  sort: { key: "name", desc: false },
  hidden: false, // 显示隐藏文件；对所有文件夹生效，关闭插件后恢复为不显示
  seq: 0, // 丢弃过期的目录结果
};
const readonly = () => state.platform === "android" || !state.share || state.share.mode !== "rw";
const decodeJSON = (r) => JSON.parse(new TextDecoder().decode(r.body));
function errorOf(r) {
  try {
    return said(decodeJSON(r).error) || tr("操作失败（{0}）", r.status);
  } catch {
    return tr("操作失败（{0}）", r.status);
  }
}
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "on") for (const [e, fn] of Object.entries(v)) node.addEventListener(e, fn);
    else if (k in node && k !== "ariaLabel") node[k] = v;
    else node.setAttribute(k === "ariaLabel" ? "aria-label" : k, v);
  }
  node.append(...children.filter(Boolean));
  return node;
}
const SVG = "http://www.w3.org/2000/svg";
function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", "#i-" + name);
  svg.append(use);
  return svg;
}
const iconButton = (name, label, click, className = "icon") =>
  el("button", { type: "button", className, ariaLabel: label, title: label, on: { click } }, icon(name));
for (const [id, name] of [["back", "back"], ["refresh", "refresh"], ["sort", "sort"], ["tray-chevron", "chevron"]])
  $(id).append(icon(name));

// ---- 提示 ----
function toast(text, kind = "ok") {
  const box = $("toasts");
  const node = el(
    "div",
    { className: "toast " + kind },
    icon(kind === "error" ? "alert" : "check"),
    el("span", { textContent: text }),
    iconButton("close", tr("关闭提示"), () => node.remove()),
  );
  node.setAttribute("role", kind === "error" ? "alert" : "status");
  box.append(node);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => node.remove(), kind === "error" ? 8000 : 4500);
}

// ---- 对话框与菜单 ----
function ask(title, text, buttons, input) {
  return new Promise((resolve) => {
    $("dialog-title").textContent = title;
    $("dialog-text").textContent = text || "";
    const field = $("dialog-input");
    field.hidden = input === undefined;
    if (input !== undefined) field.value = input;
    const nodes = buttons.map(([label, value, style], i) =>
      el("button", {
        type: "button",
        className: "btn" + (style ? " " + style : i === buttons.length - 1 ? " primary" : ""),
        textContent: label,
        on: {
          click: () => {
            $("dialog").hidden = true;
            resolve(input === undefined ? value : value && field.value.trim());
          },
        },
      }),
    );
    $("dialog-actions").replaceChildren(...nodes);
    field.onkeydown = (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      nodes[nodes.length - 1].click();
    };
    $("dialog").hidden = false;
    if (input === undefined) nodes[nodes.length - 1].focus();
    else {
      field.focus();
      const dot = input.lastIndexOf(".");
      field.setSelectionRange(0, dot > 0 ? dot : input.length);
    }
  });
}

// items: [图标, 文字, 动作, {danger, tick}]
function sheet(title, sub, items) {
  $("sheet-title").textContent = title;
  $("sheet-sub").textContent = sub || "";
  $("sheet-items").replaceChildren(
    ...items.map(([name, label, run, opt = {}]) =>
      el(
        "button",
        {
          type: "button",
          className: "option" + (opt.danger ? " danger" : ""),
          on: {
            click: () => {
              $("sheet").hidden = true;
              run();
            },
          },
        },
        icon(name),
        el("span", { textContent: label }),
        opt.tick ? el("span", { className: "tick" }, icon("check")) : null,
      ),
    ),
  );
  $("sheet").hidden = false;
}
$("sheet").addEventListener("click", (e) => {
  if (e.target === $("sheet")) $("sheet").hidden = true;
});
const busy = () => [...document.querySelectorAll(".overlay")].some((o) => !o.hidden);

// ---- 设备与共享 ----
async function loadDevices(quiet) {
  const info = await anypath.ready;
  state.platform = info.platform || "web";
  state.hasLocal = info.local === true;
  $("local-nav").hidden = !state.hasLocal;
  const hint = $("no-devices");
  if (product.own && !state.hasLocal) {
    hint.textContent = product.noDevices(false);
    hint.hidden = false;
    return;
  }
  if (info.mesh === false) {
    hint.textContent = product.noMesh || tr("此空间未启用设备组网，无法使用「{0}」。", product.name);
    hint.hidden = false;
    return;
  }
  let list;
  try {
    list = await anypath.devices();
    if (product.own) list = await product.own(list);
  } catch (e) {
    if (quiet) return;
    hint.textContent = tr("{0}：{1}", product.offline || tr("无法读取设备"), said(e));
    hint.hidden = false;
    return;
  }
  // 同一台设备沿用原对象，进行中的传输和当前位置仍指向它。
  const known = new Map(state.devices.map((d) => [d.id, d]));
  // 本机的共享在「我共享的」里设置，设备列表只列其他设备；网盘（own）只有本机。
  state.devices = list
    .filter((d) => d.services.includes(product.service) && (product.own || !d.self))
    .map((d) => {
      const old = known.get(d.id);
      return Object.assign(old || {}, d, { shares: d.online ? (old ? old.shares : undefined) : undefined });
    });
  if (!quiet) drawDevices();
  await Promise.all(
    state.devices
      .filter((d) => d.online)
      .map((d) => loadShares(d).then(() => quiet || drawDevices())),
  );
  drawDevices();
  follow();
}

async function loadShares(device) {
  try {
    const r = await anypath.call(device.id, product.service, serviceRoot);
    if (r.status !== 200) throw Error(errorOf(r));
    device.shares = decodeJSON(r);
    device.route = r.headers["x-anypath-route"] || device.route;
  } catch {
    device.online = false;
    device.shares = undefined;
  }
}

function drawDevices() {
  const hint = $("no-devices");
  hint.hidden = state.devices.length > 0;
  hint.textContent = product.noDevices(state.hasLocal);
  // 在线设备在前，离线设备排在最后；同组内保持宿主给出的顺序。
  const devices = [...state.devices].sort((a, b) => Number(!a.online) - Number(!b.online));
  // 内容没变就不重画，保住焦点和滚动位置。
  const drawn = JSON.stringify([
    devices.map((d) => [d.id, d.name, d.self, d.online, d.route, d.shares]),
    state.device?.id,
    state.share?.name,
  ]);
  if (drawn === state.drawn) return;
  state.drawn = drawn;
  $("devices").replaceChildren(
    ...devices.map((d) =>
      el(
        "li",
        {},
        product.own
          ? null
          : el(
              "div",
              { className: "device" + (d.online ? "" : " off") },
              el("span", { className: "name", textContent: d.name }),
              // 与本体「我的设备」一致：直连绿点，组网中继或经服务器转发黄点，离线灰点。
              el("small", {
                className: "state " + (!d.online ? "off" : d.route === "relay" || d.route === "server" ? "slow" : "on"),
                textContent: d.online ? routeText(d.route) || tr("在线") : tr("离线"),
                title: d.online && (d.route === "relay" || d.route === "server") ? tr("未能直连，速度可能较慢") : "",
              }),
            ),
        ...(d.online && d.shares
          ? d.shares.length
            ? d.shares.map((s) =>
                el(
                  "button",
                  {
                    type: "button",
                    className: "share" + (state.device === d && state.share?.name === s.name ? " on" : ""),
                    ariaLabel: s.name + (s.mode === "rw" ? tr(" · 读写") : tr(" · 只读")),
                    on: { click: () => open(d, s, "") },
                  },
                  icon(product.icon),
                  el("span", { className: "label", textContent: s.name }),
                  // 只读是默认，不另标；读写才标出。
                  s.mode === "rw" ? el("small", { className: "mode", textContent: tr("读写") }) : null,
                ),
              )
            : [el("small", { className: "hint", textContent: product.noShares })]
          : d.online
            ? [el("small", { className: "hint", textContent: tr("读取中…") })]
            : product.own
              ? [el("small", { className: "hint", textContent: product.offline })]
              : []),
      ),
    ),
  );
}

// 设备列表更新后，当前位置跟着变：共享被停止或设备被移除就回到设备列表。
function follow() {
  if (!state.device) return;
  if (!state.devices.includes(state.device)) return leave(tr("设备已不在账号内"));
  if (!state.device.online) {
    if (state.status !== "offline") {
      state.entries = [];
      state.status = "offline";
      show();
    }
    return;
  }
  const share = (state.device.shares || []).find((s) => s.name === state.share.name);
  if (!share) return leave(product.gone(state.share.name));
  const changed = share.mode !== state.share.mode;
  state.share = share;
  if (state.status === "offline") load("open");
  else if (changed) show();
}
function leave(reason) {
  state.device = state.share = null;
  state.path = "";
  state.entries = [];
  state.status = "idle";
  state.view = "devices";
  state.seq++;
  show();
  drawDevices();
  toast(reason, "error");
}

// ---- 目录 ----
function open(device, share, path) {
  state.local = "";
  state.device = device;
  state.share = share;
  state.path = path;
  state.view = "files";
  state.filter = $("filter").value = "";
  $("scroll").scrollTop = 0;
  drawDevices();
  load("open");
}

// mode：open 进入文件夹（先清空），manual 用户点刷新，quiet 后台刷新。
// 后两种保留已显示的列表，内容没变时不重画。
async function load(mode = "open") {
  if (!state.device || !state.share) return;
  const quiet = mode === "quiet";
  const seq = mode === "open" ? ++state.seq : state.seq;
  if (mode === "open") {
    state.entries = [];
    state.status = state.device.online ? "loading" : "offline";
    show();
  }
  if (!state.device.online) return;
  const device = state.device;
  try {
    const r = await anypath.call(device.id, product.service, servicePath(state.share.name, state.path ? state.path + "/" : ""), {
      method: "GET",
    });
    if (seq !== state.seq) return;
    const route = r.headers["x-anypath-route"];
    const rerouted = route && route !== device.route;
    if (route) device.route = route;
    if (r.status === 503 || r.status === 502) {
      device.online = false;
      state.entries = [];
      state.status = "offline";
      show();
      return drawDevices();
    }
    if (r.status !== 200) {
      if (quiet) return;
      if (mode === "manual") return toast(errorOf(r), "error");
      state.status = "error";
      state.error = errorOf(r);
      return show();
    }
    const list = decodeJSON(r);
    if (rerouted) drawDevices();
    if (mode !== "open" && state.status === "ready" && !rerouted && sameEntries(list, state.entries)) return;
    state.entries = list;
    state.status = "ready";
    show();
  } catch (e) {
    if (seq !== state.seq || quiet) return;
    if (mode === "manual") return toast(tr("刷新失败：{0}", said(e)), "error");
    // 不显示过期内容。
    state.entries = [];
    state.status = "error";
    state.error = tr("{0}：{1}", product.offline || tr("设备离线或无法访问"), said(e));
    show();
  }
}

// 本机设置页，只在本机运行本插件程序时出现。左侧「本机」下每个按钮是一页，
// 页面内容是 #local 中 data-local 相同的部分，没有 data-local 的部分各页都显示。
const localPages = () => [...document.querySelectorAll("#local-nav .local-page")];
function openLocal(page = "shares") {
  state.device = state.share = null;
  state.path = "";
  state.entries = [];
  state.status = "idle";
  state.local = page;
  state.view = "files";
  state.seq++;
  $("local").scrollTop = 0;
  drawDevices();
  show();
  window.localPage?.load();
}
for (const b of localPages()) b.onclick = () => openLocal(b.dataset.page);

function show() {
  const has = !!state.device && !!state.share;
  const online = has && state.device.online && state.status !== "offline";
  $("app").dataset.view = (has || state.local) && state.view === "files" ? "files" : "devices";
  const page = localPages().find((b) => b.dataset.page === state.local);
  for (const b of localPages()) b.classList.toggle("on", b === page);
  for (const part of document.querySelectorAll("#local [data-local]")) part.hidden = part.dataset.local !== state.local;
  $("local").hidden = !state.local;
  $("scroll").hidden = !!state.local;
  if (state.local) {
    const name = page ? page.querySelector(".label").textContent : "";
    $("crumbs").replaceChildren(
      el("span", { textContent: document.querySelector("#local-nav h2").textContent + "\u00a0/\u00a0" }),
      el("b", { className: "here", textContent: name }),
    );
    $("title").textContent = name;
    for (const id of ["route", "mode", "actions", "head"]) $(id).hidden = true;
    window.afterShow?.();
    return;
  }
  const nav = $("crumbs");
  nav.replaceChildren();
  if (has) {
    nav.append(
      product.own ? "" : el("span", { textContent: state.device.name + " / " }),
      el("button", { type: "button", textContent: state.share.name, on: { click: () => open(state.device, state.share, "") } }),
    );
    for (const c of crumbs(state.path))
      nav.append(
        el("span", { textContent: " / " }),
        el("button", { type: "button", textContent: c.name, on: { click: () => open(state.device, state.share, c.path) } }),
      );
    $("title").textContent = state.path ? state.path.split("/").pop() : state.share.name;
  } else {
    nav.append(el("span", { textContent: product.name }));
    $("title").textContent = "";
  }
  const route = $("route");
  const via = online && !product.own ? state.device.route : "";
  route.hidden = !via;
  route.textContent = via === "server" ? tr("当前经服务器转发") : routeText(via);
  route.className = "badge" + (via === "server" ? " server" : "");
  $("mode").hidden = !has;
  $("mode").textContent = has ? (state.share.mode === "rw" ? tr("读写") : tr("只读")) : "";
  $("mode").className = "badge" + (has && state.share.mode === "rw" ? " rw" : "");
  $("actions").hidden = !has;
  $("tools").hidden = !has || readonly() || !online;
  $("head").hidden = !online;
  for (const b of document.querySelectorAll("#head button")) {
    const on = b.dataset.sort === state.sort.key;
    b.setAttribute("aria-pressed", String(on));
    b.textContent = b.textContent.replace(/ [↑↓]$/, "") + (on ? (state.sort.desc ? " ↓" : " ↑") : "");
  }
  const visible = state.hidden ? state.entries : state.entries.filter((e) => !hiddenName(e.name));
  const list = online ? filterEntries(visible, state.filter) : [];
  const hiddenCount = state.entries.length - state.entries.filter((e) => !hiddenName(e.name)).length;
  $("message").textContent = !has
    ? product.choose
    : !online
      ? product.offline || tr("设备离线")
      : state.status === "loading"
        ? tr("读取中…")
        : state.status === "error"
          ? state.error
          : !state.entries.length
            ? tr("文件夹为空")
            : !visible.length
              ? tr("只有隐藏文件")
              : !list.length
              ? tr("没有匹配的文件")
              : "";
  $("entries").replaceChildren(...sortEntries(list, state.sort.key, state.sort.desc).map(row));
  const note = $("hidden-note");
  note.hidden = !online || state.status !== "ready" || !hiddenCount;
  note.firstChild.textContent = state.hidden ? tr("{0} 个隐藏文件已显示", hiddenCount) : tr("{0} 个隐藏文件未显示", hiddenCount);
  note.lastChild.textContent = state.hidden ? tr("不显示隐藏文件") : tr("显示隐藏文件");
  // 「文件」的 sync.js 在这里更新「同步到本机」。
  window.afterShow?.();
}

function actionsOf(e) {
  const items = [];
  if (!e.dir && canPlay(e)) items.push(["play", tr("播放"), () => play(e)]);
  if (!e.dir) items.push(["download", tr("下载"), () => download(e)]);
  if (!e.dir && kind(e.name) && e.size <= PREVIEW_LIMIT) items.push(["eye", tr("预览"), () => preview(e)]);
  if (!readonly()) items.push(["edit", tr("改名"), () => rename(e)], ["trash", tr("删除"), () => remove(e), { danger: true }]);
  return items;
}

function row(e) {
  const path = joinPath(state.path, e.name);
  const size = e.dir ? "" : formatSize(e.size);
  const time = shortTime(e.modified);
  const acts = actionsOf(e);
  return el(
    "li",
    { className: "row" },
    el(
      "button",
      {
        type: "button",
        className: "name",
        ariaLabel: e.name,
        title: e.name,
        on: { click: () => (e.dir ? open(state.device, state.share, path) : preview(e)) },
      },
      el("span", { className: "kind " + iconOf(e) }, icon(iconOf(e))),
      el(
        "span",
        { className: "text" },
        el("span", { className: "label", textContent: e.name }),
        el("small", { className: "sub", textContent: [e.dir ? tr("文件夹") : size, time].filter(Boolean).join(" · ") }),
      ),
    ),
    el("span", { className: "meta", textContent: size }),
    el("span", { className: "meta", textContent: time, title: formatTime(e.modified) }),
    el(
      "div",
      { className: "acts" },
      ...acts.filter(([name]) => name !== "eye" && name !== "play").map(([name, label, run]) => iconButton(name, label + " " + e.name, run)),
    ),
    acts.length
      ? iconButton(
          "more",
          tr("更多 {0}", e.name),
          () => sheet(e.name, [e.dir ? tr("文件夹") : size, formatTime(e.modified)].filter(Boolean).join(" · "), acts),
          "icon more",
        )
      : el("span", { className: "more" }),
  );
}

const sorts = [["name", tr("名称")], ["size", tr("大小")], ["modified", tr("修改时间")]];
function sortBy(key) {
  state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : false };
  show();
}
for (const b of document.querySelectorAll("#head button")) b.addEventListener("click", () => sortBy(b.dataset.sort));
$("sort").onclick = () =>
  sheet(
    tr("排序"),
    tr("再点一次当前项可反转顺序"),
    sorts.map(([key, label]) => [
      "sort",
      label + (state.sort.key === key ? (state.sort.desc ? " ↓" : " ↑") : ""),
      () => sortBy(key),
      { tick: state.sort.key === key },
    ]),
  );
$("hidden-note").lastChild.onclick = () => {
  state.hidden = !state.hidden;
  show();
};
$("filter").addEventListener("input", (e) => {
  state.filter = e.target.value;
  show();
});
$("back").onclick = () => {
  if (state.path) return open(state.device, state.share, parentPath(state.path));
  state.view = "devices";
  show();
};

// ---- 刷新 ----
let refreshing = false;
async function refresh(mode) {
  if (refreshing) return;
  refreshing = true;
  $("refresh").classList.add("spin");
  try {
    await Promise.all([loadDevices(true), load(mode)]);
  } finally {
    refreshing = false;
    $("refresh").classList.remove("spin");
  }
}
$("refresh").onclick = () => refresh("manual");
// 回到页面时刷新；不定时刷新，免得共享设备上休眠的硬盘被反复唤醒。
const quietly = () => document.hidden || busy() || refresh("quiet");
document.addEventListener("visibilitychange", quietly);
addEventListener("focus", quietly);

// 窄屏在列表顶部下拉刷新。
{
  const box = $("scroll");
  let from = null,
    pulled = 0;
  box.addEventListener(
    "touchstart",
    (e) => {
      from = box.scrollTop <= 0 && e.touches.length === 1 ? e.touches[0].clientY : null;
      pulled = 0;
    },
    { passive: true },
  );
  box.addEventListener(
    "touchmove",
    (e) => {
      if (from === null) return;
      pulled = e.touches[0].clientY - from;
      const far = pulled > 90 && box.scrollTop <= 0;
      $("pull").hidden = !far;
    },
    { passive: true },
  );
  box.addEventListener("touchend", () => {
    const go = from !== null && pulled > 90 && box.scrollTop <= 0;
    from = null;
    $("pull").hidden = true;
    if (go) refresh("manual");
  });
}

// ---- 预览 ----
// The host plays audio and video in its own player; older hosts download.
const canPlay = (e) => playable(e.name) && typeof anypath.play === "function";
async function play(e) {
  try {
    await anypath.play(state.device.id, product.service, servicePath(state.share.name, joinPath(state.path, e.name)), e.name);
  } catch (err) {
    toast(tr("无法播放：{0}", said(err)), "error");
  }
}
async function preview(e) {
  if (canPlay(e)) return play(e);
  const type = kind(e.name);
  if (!type || e.size > PREVIEW_LIMIT) return download(e);
  const device = state.device;
  try {
    const r = await anypath.call(device.id, product.service, servicePath(state.share.name, joinPath(state.path, e.name)), {
      method: "GET",
    });
    if (r.status !== 200) return toast(errorOf(r), "error");
    const body = $("preview-body");
    if (type === "image") {
      const url = URL.createObjectURL(new Blob([r.body], { type: r.headers["content-type"] || "" }));
      body.replaceChildren(el("img", { src: url, alt: e.name }));
    } else body.replaceChildren(el("pre", { textContent: new TextDecoder().decode(r.body) }));
    $("preview-name").textContent = e.name;
    $("preview").hidden = false;
  } catch (err) {
    toast(tr("无法预览：{0}", said(err)), "error");
  }
}
$("preview-close").onclick = () => {
  const img = $("preview-body").querySelector("img");
  if (img) URL.revokeObjectURL(img.src);
  $("preview").hidden = true;
};

// ---- 传输 ----
const jobs = new Set();
function tray() {
  const all = [...jobs];
  const running = all.filter((j) => j.state === "run");
  const failed = all.filter((j) => j.state === "failed");
  const box = $("tray");
  if (box.hidden && all.length) box.classList.toggle("open", !matchMedia("(max-width: 719px)").matches);
  box.hidden = !all.length;
  document.body.classList.toggle("has-tray", all.length > 0);
  $("tray-toggle").setAttribute("aria-expanded", String(box.classList.contains("open")));
  $("tray-summary").textContent = running.length
    ? tr("正在传输 {0} 项", running.length)
    : failed.length
      ? tr("{0} 项失败", failed.length)
      : tr("传输完成 · {0} 项", all.length);
  const bar = $("tray-progress");
  bar.hidden = !running.length;
  if (running.length) bar.value = running.reduce((n, j) => n + j.done, 0) / running.length;
  $("tray-clear").hidden = running.length > 0 || !all.length;
}
$("tray-toggle").onclick = () => {
  $("tray").classList.toggle("open");
  tray();
};
$("tray-clear").onclick = () => {
  for (const j of [...jobs]) if (j.state !== "run") j.drop();
};

function job(label, direction) {
  const bar = el("progress", { max: 1, value: 0 });
  const text = el("small", { textContent: tr("等待") });
  const mark = el("span", { className: "mark" }, icon(direction));
  const li = el(
    "li",
    { className: "job" },
    el("div", { className: "line" }, mark, el("span", { className: "label", textContent: label, title: label })),
    bar,
    text,
  );
  $("jobs").prepend(li);
  const j = {
    li,
    state: "run",
    done: 0,
    progress(done, total, written) {
      if (written !== undefined) {
        bar.max = total || 1;
        bar.value = written;
        j.done = total ? written / total : 1;
        text.textContent = tr("正在写入网盘 {0} / {1}", formatSize(written), formatSize(total));
      } else if (total) {
        bar.max = total;
        bar.value = done;
        j.done = done / total;
        text.textContent = formatSize(done) + " / " + formatSize(total);
      } else {
        bar.removeAttribute("value");
        text.textContent = formatSize(done);
      }
      tray();
    },
    end(message) {
      j.state = "done";
      bar.remove();
      li.classList.add("done");
      mark.replaceChildren(icon("check"));
      text.textContent = message;
      tray();
    },
    fail(message, retry) {
      j.state = "failed";
      bar.remove();
      li.classList.add("failed");
      mark.replaceChildren(icon("alert"));
      text.textContent = message;
      if (retry)
        li.append(
          el("button", {
            type: "button",
            className: "btn",
            textContent: tr("续传"),
            on: {
              click: () => {
                j.drop();
                retry();
              },
            },
          }),
        );
      tray();
    },
    drop() {
      li.remove();
      jobs.delete(j);
      tray();
    },
  };
  jobs.add(j);
  tray();
  return j;
}

async function download(e) {
  // 传输期间用户可能已经换了文件夹。
  const device = state.device,
    path = servicePath(state.share.name, joinPath(state.path, e.name));
  const j = job(e.name, "download");
  try {
    const saved = await anypath.save(device.id, product.service, path, e.name, (p) => j.progress(p.received, p.total ?? e.size));
    if (!saved) return j.drop();
    const where =
      state.platform === "android"
        ? tr("已保存到手机的「下载」文件夹")
        : state.platform === "web"
          ? tr("已交给浏览器下载")
          : tr("已保存");
    j.end(saved.name === e.name ? where : tr("{0}：{1}", where, saved.name));
    toast(tr("{0}：{1}", where, saved.name));
  } catch (err) {
    j.fail(tr("下载失败：{0}", said(err)));
    toast(tr("下载失败：{0}（{1}）", e.name, said(err)), "error");
  }
}

// ---- 写操作（读写共享，Android 除外） ----
// 服务回答 202：还没做完，正在后台继续。
const SLOW = tr("需要较长时间，正在后台继续，稍后刷新查看");
const call = (path, init) => anypath.call(state.device.id, product.service, path, init);
async function upload(files) {
  if (readonly() || !files.length) return;
  const where = { device: state.device, share: state.share, path: state.path };
  const taken = new Set(state.entries.map((x) => x.name));
  let done = 0,
    failed = 0;
  for (const file of files) {
    const result = await uploadOne(where, file, taken, false, false);
    if (result === "done") done++;
    else if (result === "failed") failed++;
  }
  if (done) toast(done === 1 && files.length === 1 ? tr("已上传 {0}", files[0].name) : tr("已上传 {0} 个文件", done));
  if (failed) toast(tr("{0} 个文件上传失败，可在传输面板续传", failed), "error");
  if (state.device === where.device && state.share === where.share && state.path === where.path) load("manual");
}

async function uploadOne(where, file, taken, overwrite, resume, name = file.name) {
  if (!validName(name)) {
    job(name, "upload").fail(tr("文件名无效：不能含有 \\ / : * ? \" < > | 等字符"));
    return "failed";
  }
  const j = job(name, "upload");
  const send = (path, init) => anypath.call(where.device.id, product.service, path, init);
  try {
    const result = await uploadFile(send, {
      share: where.share.name,
      path: joinPath(where.path, name),
      file,
      overwrite,
      resume,
      progress: (...at) => j.progress(...at),
    });
    if (result === "exists") {
      j.drop();
      const choice = await ask(tr("「{0}」已存在", name), product.overwrite(where.share), [
        [tr("跳过"), "skip", "plain"],
        [tr("保留两者"), "both", "plain"],
        [tr("覆盖"), "overwrite"],
      ]);
      if (choice === "overwrite") return uploadOne(where, file, taken, true, false, name);
      if (choice === "both") {
        const next = keepBoth(name, taken);
        taken.add(next);
        return uploadOne(where, file, taken, false, false, next);
      }
      return "skipped";
    }
    taken.add(name);
    j.end(where.device.route === "server" ? tr("已上传（经服务器转发）") : tr("已上传"));
    return "done";
  } catch (err) {
    j.fail(tr("上传中断：{0}", said(err)), async () => {
      const again = await uploadOne(where, file, taken, overwrite, true, name);
      if (again === "done") {
        toast(tr("已上传 {0}", name));
        if (state.device === where.device && state.share === where.share && state.path === where.path) load("manual");
      }
    });
    return "failed";
  }
}

$("upload").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  upload(files);
});
const main = document.querySelector("main");
main.addEventListener("dragover", (e) => {
  if (readonly() || !state.device?.online) return;
  e.preventDefault();
  main.classList.add("drop");
});
main.addEventListener("dragleave", () => main.classList.remove("drop"));
main.addEventListener("drop", (e) => {
  main.classList.remove("drop");
  if (readonly() || !state.device?.online) return;
  e.preventDefault();
  // 只上传文件，文件夹整体上传不在首版内。
  upload([...e.dataTransfer.files].filter((f) => f.size > 0 || f.type));
});

$("mkdir").onclick = async () => {
  const name = await ask(tr("新建文件夹"), "", [[tr("取消"), "", "plain"], [tr("新建"), "ok"]], tr("新建文件夹"));
  if (!name) return;
  if (!validName(name)) return toast(tr("文件夹名称无效"), "error");
  const r = await call(servicePath(state.share.name, joinPath(state.path, name), "op=mkdir"), { method: "POST" });
  if (r.status === 412) return toast(tr("已有同名文件或文件夹"), "error");
  if (r.status >= 400) return toast(errorOf(r), "error");
  load("manual");
};

async function rename(e) {
  const name = await ask(tr("改名"), "", [[tr("取消"), "", "plain"], [tr("确定"), "ok"]], e.name);
  if (!name || name === e.name) return;
  if (!validName(name)) return toast(tr("名称无效：不能含有 \\ / : * ? \" < > | 等字符"), "error");
  const to = encodeURIComponent(joinPath(state.path, name));
  const r = await call(servicePath(state.share.name, joinPath(state.path, e.name), "op=move&to=" + to), { method: "POST" });
  if (r.status === 412) return toast(tr("已有同名文件或文件夹"), "error");
  if (r.status >= 400) return toast(errorOf(r), "error");
  if (r.status === 202) return toast(SLOW);
  load("manual");
}

async function remove(e) {
  const { device, share } = state;
  const ok = await ask(
    tr("删除「{0}」？", e.name),
    product.remove(e, share, device),
    [[tr("取消"), false, "plain"], [tr("删除"), true, "danger"]],
  );
  if (!ok) return;
  const r = await call(servicePath(state.share.name, joinPath(state.path, e.name)), { method: "DELETE" });
  if (r.status >= 400) return toast(errorOf(r), "error");
  if (r.status === 202) return toast(SLOW);
  await load("manual");
  toast(product.removed(share, device));
}

anypath.ready.then(() => {
  show();
  loadDevices(false);
});
