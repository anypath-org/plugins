// 端口转发：在本机使用其他设备开放的端口，和管理这台电脑开放的端口。连接由本机
// 程序 ../forward-service 转发，关掉页面也继续；页面只设置和显示。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const { dataset, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, dataset);
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
};
const button = (text, run, style = "", label) => {
  const b = el("button", { type: "button", className: "btn " + style, textContent: text, onclick: run });
  if (label) b.setAttribute("aria-label", label);
  return b;
};
const hint = (...c) => el("p", { className: "hint" }, ...c);

function toast(text, type = "ok") {
  const node = el("div", { className: "toast " + type }, text);
  node.setAttribute("role", type === "error" ? "alert" : "status");
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" ? 9000 : 4000);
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
  if (r.status !== 200) throw Error(body.error || tr("操作失败"));
  return body;
}

function copy(text) {
  const before = document.activeElement;
  const area = el("textarea", { value: text });
  ($("box").open ? $("box") : document.body).append(area);
  area.select();
  const done = document.execCommand("copy");
  area.remove();
  before?.focus();
  toast(done ? tr("已复制") : tr("没能复制，请手动选中"), done ? "ok" : "error");
}

// 对话框。draw(close) 返回内容；关闭后以 close 的参数完成。
function dialog(title, draw) {
  return new Promise((done) => {
    const box = $("box");
    const close = (value) => {
      box.close();
      box.replaceChildren();
      done(value);
    };
    box.replaceChildren(el("h3", { id: "box-title", textContent: title }), draw(close));
    box.oncancel = () => done();
    box.showModal();
    box.querySelector("[data-first]")?.focus();
  });
}


// ---- 数据 ----

let state = { offers: [], uses: [] };
let devices = []; // 有这个服务的其他设备
const theirs = new Map(); // 设备 → { offers, route } 或 { error }
let mesh = true;

async function load() {
  state = await call("state");
}
async function loadDevices() {
  devices = (await anypath.devices()).filter((d) => !d.self && d.services.includes("forward"));
  draw();
  await Promise.all(
    devices
      .filter((d) => d.online)
      .map(async (d) => {
        theirs.set(d.id, await call("theirs", { use: { device: d.id } }).catch((e) => ({ error: e.message })));
        draw();
      }),
  );
}
async function refresh() {
  $("again").disabled = true;
  try {
    await Promise.all([load(), loadDevices()]);
  } catch (e) {
    failed(e);
  }
  $("again").disabled = false;
  draw();
}

// ---- 其他设备 ----

const web = (kind) => kind === "http" || kind === "https";
const routeName = { direct: tr("直连"), relay: tr("加密中继"), local: tr("本机"), server: tr("经空间服务器，速度和流量受限") };
const size = (n) => (n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(0) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(1) + " MB" : (n / 1073741824).toFixed(2) + " GB");

async function start(device, offer) {
  // 先试与对方相同的端口，被占用时程序会换一个。
  const u = await call("use", { use: { device: device.id, deviceName: device.name, offer: offer.id, name: offer.name, kind: offer.kind, port: offer.port } });
  await load();
  draw();
  if (web(offer.kind)) await browse(u);
  else toast(tr("已可使用：127.0.0.1:{0}", u.port));
}
const browse = (u) => call("browse", { use: { device: u.device, offer: u.offer } });
async function end(u) {
  await call("stop", { use: { device: u.device, offer: u.offer } });
  await load();
  draw();
}
// 按下后到完成前不能再按。
const act = (text, run, style, label) => {
  const b = button(text, async () => {
    b.disabled = true;
    await run().catch(failed);
    b.disabled = false;
  }, style, label);
  return b;
};

function useRow(u, gone) {
  const at = "127.0.0.1:" + u.port;
  const facts = [u.open ? tr("{0} 个连接", u.open) : "", u.moved ? tr("已传输 {0}", size(u.moved)) : ""].filter(Boolean).join(tr("，"));
  return el(
    "div",
    { className: "item" },
    el("div", {}, u.name, el("small", {}, tr("在本机使用 "), el("code", { textContent: at }), facts && tr("，") + facts), (gone || u.error) && el("span", { className: "warn", textContent: gone || said(u.error) })),
    el(
      "div",
      { className: "row" },
      web(u.kind) && act(tr("打开网页"), () => browse(u), "primary", tr("打开网页 {0}", u.name)),
      button(tr("复制地址"), () => copy(web(u.kind) ? u.kind + "://" + at : at), "", tr("复制地址 {0}", u.name)),
      act(tr("停止"), () => end(u), "quiet", tr("停止 {0}", u.name)),
    ),
  );
}
function offerRow(d, o) {
  return el(
    "div",
    { className: "item" },
    el("div", {}, o.name, String(o.port) !== o.name && el("small", { textContent: tr("端口 {0}", o.port) })),
    act(web(o.kind) ? tr("打开网页") : tr("使用"), () => start(d, o), "", web(o.kind) ? tr("打开网页 {0}", o.name) : tr("使用 {0}", o.name)),
  );
}
function drawTheirs() {
  const cards = [];
  const left = new Map(state.uses.map((u) => [u.device + "/" + u.offer, u]));
  for (const d of devices) {
    const got = d.online ? theirs.get(d.id) : { error: tr("设备离线") };
    const rows = [];
    for (const o of got?.offers || []) {
      const u = left.get(d.id + "/" + o.id);
      left.delete(d.id + "/" + o.id);
      rows.push(u ? useRow(u) : offerRow(d, o));
    }
    // 正在使用、但对方没有列出的
    for (const [key, u] of left)
      if (u.device === d.id) {
        left.delete(key);
        rows.push(useRow(u, got?.offers ? tr("对方已不再开放这个端口") : ""));
      }
    const note = !got ? tr("读取中…") : said(got.error) || (rows.length ? "" : tr("这台设备还没有开放端口。在那台设备上打开「端口转发」来开放。"));
    cards.push(el("div", { className: "card list" }, el("h3", {}, d.name, got?.route && el("small", { textContent: routeName[got.route] || "" })), note && el("p", { className: "hint", textContent: note }), ...rows));
  }
  // 设备已不在账号里，或卸载了插件
  const lost = Map.groupBy(left.values(), (u) => u.device);
  for (const [, list] of lost) cards.push(el("div", { className: "card list" }, el("h3", { textContent: list[0].deviceName || tr("未知设备") }), el("p", { className: "hint", textContent: tr("找不到这台设备，或它没有启用「端口转发」。") }), ...list.map((u) => useRow(u))));
  if (!cards.length)
    cards.push(
      el("div", { className: "card empty" }, mesh ? tr("还没有可以使用的设备。在另一台电脑或服务器上也安装「端口转发」，并开放要用的端口。") : tr("这个空间没有启用设备组网，设备之间不能互相访问。")),
    );
  $("theirs").replaceChildren(...cards);
}

// ---- 本机 ----

const kinds = [["http", tr("网页（http）")], ["https", tr("网页（https）")], ["tcp", tr("其他")]];

function drawMine() {
  $("mine").replaceChildren(
    state.offers.length
      ? el(
          "div",
          { className: "card list" },
          ...state.offers.map((o) =>
            el(
              "div",
              { className: "item" },
              el("div", {}, o.name, el("small", {}, el("code", { textContent: o.target }), o.open ? tr("，{0} 个连接正在使用", o.open) : "")),
              act(tr("取消开放"), () => withdraw(o), "", tr("取消开放 {0}", o.name)),
            ),
          ),
        )
      : el("div", { className: "card empty" }, tr("没有开放任何端口，其他设备连不进来。")),
  );
}
async function withdraw(o) {
  await call("withdraw", { id: o.id });
  await load();
  draw();
}
function add() {
  return dialog(tr("开放端口"), (close) => {
    const error = el("p", { className: "error", hidden: true });
    error.setAttribute("role", "alert");
    const target = el("input", { type: "text", id: "target", placeholder: tr("如 8080，或 192.168.1.1:80"), autocomplete: "off", spellcheck: false });
    target.dataset.first = "";
    const name = el("input", { type: "text", id: "name", maxLength: 40, placeholder: tr("可不填"), autocomplete: "off" });
    const kind = el("div", { className: "seg" }, ...kinds.map(([value, text]) => el("label", {}, el("input", { type: "radio", name: "kind", value, checked: value === "http" }), el("span", { textContent: text }))));
    kind.setAttribute("role", "radiogroup");
    kind.setAttribute("aria-label", tr("类型"));
    const save = button(tr("开放"), submit, "primary");
    const form = el(
      "div",
      { className: "body" },
      el("label", { className: "field" }, tr("端口"), target),
      el("label", { className: "field" }, tr("名称"), name),
      kind,
      hint(tr("账号里的其他设备都能连接它。写上局域网地址，可以开放路由器、NAS 等其他机器的端口。")),
      error,
      el("div", { className: "row end" }, button(tr("取消"), () => close()), save),
    );
    // 沙箱里不能提交表单，自己处理回车。
    form.onkeydown = (e) => {
      if (e.key !== "Enter" || e.isComposing || e.target.type !== "text") return;
      e.preventDefault();
      if (!save.disabled) submit();
    };
    async function submit() {
      save.disabled = true;
      try {
        await call("offer", { target: target.value, name: name.value, kind: form.querySelector("[name=kind]:checked").value });
        await load();
        close();
        draw();
      } catch (e) {
        error.textContent = said(e);
        error.hidden = false;
        save.disabled = false;
      }
    }
    return form;
  });
}

// ---- 页面 ----

// 内容没变就不重画，免得正要按的按钮被换掉。
let drawn = "";
function draw() {
  const now = JSON.stringify([state, devices, [...theirs]]);
  if (now === drawn) return;
  drawn = now;
  const focus = document.activeElement?.getAttribute("aria-label");
  drawTheirs();
  drawMine();
  if (focus && document.activeElement === document.body) [...document.querySelectorAll("main button")].find((b) => b.getAttribute("aria-label") === focus)?.focus();
}
$("again").onclick = refresh;
$("add").onclick = add;

// 铺到宿主的标题栏那一行，告诉它哪一段空着、可以拖动窗口。宿主自己显示标题栏时
// （给出的高度为 0），这里不再重复名称。
let told = "";
function titleBar() {
  if (!anypath.titleBar || $("app").hidden) return;
  document.body.classList.toggle("titled", parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--anypath-title-height")) > 0);
  const r = $("space").getBoundingClientRect();
  const now = [Math.ceil(r.left), Math.floor(r.right)];
  if (told === String(now)) return;
  told = String(now);
  anypath.titleBar(...now).catch(() => {});
}
const moved = new ResizeObserver(titleBar);
for (const n of [document.documentElement, $("space")]) moved.observe(n);
new MutationObserver(titleBar).observe(document.documentElement, { attributeFilter: ["style"] });


async function begin() {
  const ready = await anypath.ready;
  mesh = ready.mesh !== false;
  let problem = "";
  if (!ready.local) problem = /windows|macos|linux/.test(ready.platform || "") ? tr("插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。") : tr("「端口转发」只能在 Windows、macOS 或 Linux 电脑上使用。");
  else
    try {
      await load();
    } catch (e) {
      problem = said(e);
    }
  $("unsupported").textContent = problem;
  $("unsupported").hidden = !problem;
  $("app").hidden = !!problem;
  titleBar();
  if (problem) return;
  draw();
  refresh();
  // 连接数和错误随时会变；对方开放了什么隔久一点再问。
  let turn = 0;
  setInterval(async () => {
    if (document.hidden || $("again").disabled) return;
    await (++turn % 10 ? load() : Promise.all([load(), loadDevices()])).catch(() => {});
    draw();
  }, 2000);
}
begin();
