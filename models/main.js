// 模型价格：价格、算费用、收藏和详情。数据的整理和计算在 logic.js。
const DATA = "https://models.dev/api.json";
const RATES = "https://anypath.org/data/rates.json";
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
function copy(text) {
  const before = document.activeElement;
  const area = el("textarea", { value: text });
  document.body.append(area);
  area.select();
  const done = document.execCommand("copy");
  area.remove();
  before?.focus();
  toast(done ? "已复制" : "没能复制，请手动选中", done ? "ok" : "error");
}

// ---- 数据 ----

let models = new Map();
let read = { busy: true, error: "", cached: "" }; // cached 是正在显示的缓存的日期
let rate = 0; // 1 美元合多少人民币，0 为还没有
let currency = "CNY";
let usage = usageOf();
let saved = {}; // 本机保存的内容
let favorite = [];
let tab = "prices";
let opened = ""; // 详情页的模型编号
let order = "input"; // 详情里平台的排序
const shown = { prices: 50, costs: 50, offers: 15 };
const inYuan = () => (currency === "CNY" ? rate : 0);
const cash = (n) => price(n, inYuan());

let saving = Promise.resolve();
function save(change) {
  Object.assign(saved, change);
  const text = JSON.stringify(saved);
  saving = saving.then(() => anypath.storage.set(text)).catch(() => {});
}
const day = (t) => new Date(t).toLocaleDateString("sv-SE");

async function get(url) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 30000);
  try {
    const r = await fetch(url, { signal: stop.signal, credentials: "omit", referrerPolicy: "no-referrer" });
    if (!r.ok) throw Error("服务器返回 " + r.status);
    return await r.json();
  } catch (e) {
    throw Error(stop.signal.aborted ? "连接超时" : e instanceof TypeError ? "连不上，请检查网络" : e instanceof SyntaxError ? "返回的内容不完整" : e.message);
  } finally {
    clearTimeout(timer);
  }
}
async function readPrices() {
  read = { ...read, busy: true, error: "" };
  draw();
  try {
    const next = arrange(await get(DATA));
    if (!list(next).length) throw Error("价格数据的格式变了");
    models = next;
    read = { busy: false, error: "", cached: "" };
    save({ prices: pack(models, 50000), at: Date.now() });
  } catch (e) {
    read = { ...read, busy: false, error: e.message };
  }
  draw();
}
async function readRate() {
  try {
    const n = (await get(RATES)).rates?.CNY;
    if (!(n > 0)) throw Error();
    rate = n;
    save({ rate });
  } catch {
    // 有上次的汇率就继续用；没有时显示美元并说明。
  }
  draw();
}

// ---- 收藏：账号内同步 ----

anypath.sync.onChange((d) => {
  favorite = favorites(d.value);
  draw();
});
async function star(key) {
  const add = !favorite.includes(key);
  try {
    let d = await anypath.sync.get();
    if (d.offline) throw Error("连不上空间，收藏没有改变");
    for (let i = 0; ; i++) {
      const rest = favorites(d.value).filter((k) => k !== key);
      const next = add ? [...rest, key] : rest;
      if (next.length > 200) throw Error("最多收藏 200 个");
      const r = await anypath.sync.set(JSON.stringify({ favorites: next }), d.revision);
      if (r.ok) {
        favorite = next;
        return draw();
      }
      if (i === 4) throw Error("其他设备正在修改，请重试");
      d = r;
    }
  } catch (e) {
    toast(e.message || "收藏没有改变", "error");
  }
}
function starOf(m) {
  const on = favorite.includes(m.key);
  const b = button(on ? "★" : "☆", () => star(m.key), "icon star" + (on ? " on" : ""), (on ? "取消收藏 " : "收藏 ") + m.title);
  return b;
}

// ---- 列表 ----

const cell = (label, value) => el("td", { className: "num" }, el("span", { className: "label", textContent: label }), value);
const head = (...names) => {
  const row = el("tr", {}, ...names.map((n, i) => Object.assign(el("th", { scope: "col", className: i ? "num" : "" }, n))));
  return el("thead", {}, row);
};
function nameOf(m) {
  const about = [vendorOf(m.vendor)?.name || "最低价：" + main(m).name, m.date.slice(0, 7), m.retired && "即将停用"].filter(Boolean).join(" · ");
  return el("td", { className: "who" }, el("button", { type: "button", className: "name", textContent: m.title, onclick: () => open(m.key) }), el("small", { textContent: about }));
}
const rowOf = (m, ...cells) => {
  const row = el("tr", { dataset: { key: m.key } }, nameOf(m), ...cells, el("td", { className: "end" }, starOf(m)));
  // 点整行也打开；行里的按钮各做各的。
  row.onclick = (e) => {
    if (!e.target.closest("button")) open(m.key);
  };
  return row;
};
const more = (kind, all) => (all > shown[kind] ? button(`再显示 ${Math.min(50, all - shown[kind])} 个（共 ${all} 个）`, () => ((shown[kind] += 50), draw()), "more") : null);
const unit = () => "每百万 token" + (inYuan() ? "，人民币按汇率换算，为约数" : "");
const source = () => hint("数据来自社区维护的 models.dev，下单前请以厂商价格页为准。");
const waiting = () => el("div", { className: "card" }, hint(read.busy ? "正在读取价格…" : "还没有价格数据"));

function drawPrices() {
  if (!models.size) return $("price-list").replaceChildren(waiting());
  const found = list(models, { query: $("query").value, vendor: $("vendor").value, sort: $("sort").value });
  if (!found.length) return $("price-list").replaceChildren(el("div", { className: "card" }, hint(read.cached ? "缓存里没有找到，读到最新数据后再试" : "没有找到")));
  $("price-list").replaceChildren(
    el(
      "div",
      { className: "card" },
      hint(unit()),
      el(
        "table",
        {},
        head("模型", "输入", "输出", "缓存读取", "上下文", ""),
        el("tbody", {}, ...found.slice(0, shown.prices).map((m) => rowOf(m, cell("输入", el("b", {}, cash(main(m).input))), cell("输出", el("b", {}, cash(main(m).output))), cell("缓存读取", cash(main(m).read)), cell("上下文", tokens(m.context))))),
      ),
      more("prices", found.length),
    ),
    source(),
  );
}

const fromFavorites = () => favorite.map((k) => models.get(k)).filter(Boolean);
function drawCosts() {
  if (!models.size) return $("cost-list").replaceChildren(waiting());
  const scope = document.querySelector("[name=scope]:checked").value;
  const since = day(Date.now() - 183 * 86400000);
  const chosen = scope === "favorites" ? fromFavorites() : list(models).filter((m) => scope === "all" || m.date >= since);
  if (!chosen.length) return $("cost-list").replaceChildren(el("div", { className: "card" }, hint(scope === "favorites" ? "还没有收藏。在价格或详情里点 ☆ 收藏模型。" : "没有符合的模型")));
  const { rows, over } = ranking(chosen, usage);
  $("cost-list").replaceChildren(
    ...(rows.length
      ? [
          el(
            "div",
            { className: "card" },
            hint("每月按 30 天，从低到高" + (inYuan() ? "，人民币为约数" : "")),
            el(
              "table",
              { className: "ranked" },
              head("模型", "每次", "每月", ""),
              el(
                "tbody",
                {},
                ...rows.slice(0, shown.costs).map((r) => {
                  const row = rowOf(r.model, cell("每次", total(r.once, inYuan())), cell("每月", el("b", {}, total(r.month, inYuan()))));
                  if (r.tier) row.querySelector("small").append(` · 按超过 ${tokens(r.tier)}的价格`);
                  return row;
                }),
              ),
            ),
            more("costs", rows.length),
          ),
        ]
      : []),
    ...(over.length ? [hint(`每次输入超过了上下文长度，没有列出：${over.slice(0, 8).map((m) => m.title).join("、")}${over.length > 8 ? ` 等 ${over.length} 个` : ""}`)] : []),
    hint("思考过程一般也算输出。不含缓存写入费；没有缓存价的按输入价算。"),
  );
}

function drawFavorites() {
  const known = fromFavorites();
  const gone = models.size ? favorite.filter((k) => !models.has(k)) : [];
  if (!favorite.length) return $("favorites").replaceChildren(el("div", { className: "card" }, hint("还没有收藏。在价格或详情里点 ☆ 收藏模型，这里会并排比较，并同步到你的其他设备。")));
  if (!models.size) return $("favorites").replaceChildren(waiting());
  $("favorites").replaceChildren(
    ...(known.length
      ? [
          el(
            "div",
            { className: "card" },
            hint(unit()),
            el(
              "table",
              {},
              head("模型", "输入", "输出", "缓存读取", "缓存写入", "上下文", "每月费用", ""),
              el(
                "tbody",
                {},
                ...known.map((m) => {
                  const o = main(m), cost = estimate(o, usage);
                  return rowOf(m, cell("输入", el("b", {}, cash(o.input))), cell("输出", el("b", {}, cash(o.output))), cell("缓存读取", cash(o.read)), cell("缓存写入", cash(o.write)), cell("上下文", tokens(m.context)), cell("每月费用", cost ? total(cost.month, inYuan()) : "超出上下文"));
                }),
              ),
            ),
          ),
          hint("每月费用按「算费用」里填的用量估算。"),
        ]
      : []),
    ...gone.map((k) => el("div", { className: "card row" }, el("span", { className: "grow hint", textContent: k + (read.cached ? "：读到最新数据后显示" : "：数据里已经没有这个模型") }), read.cached ? null : button("移除", () => star(k)))),
    source(),
  );
}

// ---- 详情 ----

let before = 0;
let shownFrom = "";
function open(key) {
  before = scrollY;
  shownFrom = key;
  opened = key;
  shown.offers = 15;
  draw();
  scrollTo(0, 0);
  $("detail").querySelector("h2")?.focus();
}
function close() {
  opened = "";
  draw();
  scrollTo(0, before);
  [...document.querySelectorAll("section:not([hidden]) tr[data-key]")].find((r) => r.dataset.key === shownFrom)?.querySelector(".name").focus({ preventScroll: true });
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.isComposing && opened) close();
});

function drawDetail() {
  const m = models.get(opened);
  const back = button("‹ 返回", close, "quiet", "返回列表");
  if (!m) return $("detail").replaceChildren(el("div", { className: "head" }, back), waiting());
  const own = officials(m);
  const floor = Math.min(...own.map((o) => o.input + o.output));
  const offers = [...m.offers].sort((a, b) => a[order] - b[order] || a.input + a.output - b.input - b.output);
  const facts = [
    ["厂商", vendorOf(m.vendor)?.name || m.key.split("/")[0].replace("other", "未知")],
    ["发布", m.date || "未知"],
    ["上下文", tokens(m.context) + (m.context ? " token" : "")],
    ["最多输出", tokens(m.max) + (m.max ? " token" : "")],
    ["看图", m.images ? "支持" : "不支持"],
  ];
  const line = (name, p) => el("tr", {}, el("td", { className: "who", textContent: name }), cell("输入", el("b", {}, cash(p.input))), cell("输出", el("b", {}, cash(p.output))), cell("缓存读取", cash(p.read)), cell("缓存写入", cash(p.write)));
  const choice = el(
    "div",
    { className: "seg" },
    ...[["input", "按输入价"], ["output", "按输出价"]].map(([k, t]) => el("label", {}, el("input", { type: "radio", name: "order", value: k, checked: k === order, onchange: () => ((order = k), draw(), document.querySelector(`[name=order][value=${k}]`).focus()) }), el("span", { textContent: t }))),
  );
  choice.setAttribute("role", "radiogroup");
  choice.setAttribute("aria-label", "平台排序");
  $("detail").replaceChildren(
    el("div", { className: "head" }, back, el("h2", { tabIndex: -1, textContent: m.title }), m.retired ? el("span", { className: "status going", textContent: "即将停用" }) : null, starOf(m)),
    el("div", { className: "card facts" }, ...facts.map(([k, v]) => el("div", {}, el("span", { textContent: k }), el("div", {}, v)))),
    ...own.map((o) =>
      el(
        "div",
        { className: "card" },
        el("div", { className: "row between" }, el("h3", { textContent: "官方价" + (o.site ? " · " + siteNames[o.site] : "") }), o.doc ? button("复制价格页地址", () => copy(o.doc), "link") : null),
        el("table", { className: "plain" }, head("", "输入", "输出", "缓存读取", "缓存写入"), el("tbody", {}, line(o.tiers.length ? `每次输入不超过 ${tokens(o.tiers[0].size)}` : "每百万 token", o), ...o.tiers.map((t) => line(`超过 ${tokens(t.size)}`, t)))),
      ),
    ),
    read.cached
      ? el("div", { className: "card" }, hint("各平台的报价要读到最新数据后显示。"))
      : el(
          "div",
          { className: "card" },
          el("div", { className: "row between" }, el("h3", { textContent: `各平台报价（${offers.length}）` }), choice),
          el(
            "table",
            { className: "offers" },
            head("平台", "输入", "输出", "缓存读取", "上下文"),
            el(
              "tbody",
              {},
              ...offers.slice(0, shown.offers).map((o) =>
                el(
                  "tr",
                  {},
                  el(
                    "td",
                    { className: "who" },
                    el("span", { className: "by", textContent: o.name }),
                    o.site !== null ? el("span", { className: "status free", textContent: "官方" }) : o.input + o.output < floor / 2 ? el("span", { className: "status going", textContent: "远低于官方价" }) : null,
                    el("small", {}, o.id, o.tiers.length ? " · 长上下文另计" : ""),
                  ),
                  cell("输入", el("b", {}, cash(o.input))),
                  cell("输出", el("b", {}, cash(o.output))),
                  cell("缓存读取", cash(o.read)),
                  cell("上下文", tokens(o.context)),
                ),
              ),
            ),
          ),
          more("offers", offers.length),
        ),
    hint(unit() + "。只比较价格，不代表平台的质量和可靠性。"),
    source(),
  );
}

// ---- 页面 ----

function drawNotice() {
  const lines = [];
  if (read.error) lines.push(el("div", { className: "row between" }, el("span", { className: "warn", textContent: `没能读取最新价格：${read.error}${read.cached ? `。显示的是 ${read.cached} 的官方价` : ""}` }), button("重试", readPrices)));
  if (currency === "CNY" && !rate) lines.push(hint("还没有汇率，暂时显示美元。"));
  $("notice").replaceChildren(...lines);
  $("notice").hidden = !lines.length;
}
function draw() {
  for (const t of ["prices", "costs", "favorites"]) {
    $(t).hidden = !!opened || tab !== t;
    $("tab-" + t).setAttribute("aria-selected", t === tab);
    $("tab-" + t).tabIndex = t === tab ? 0 : -1;
  }
  $("detail").hidden = !opened;
  // 重画时保留键盘所在的按钮。
  const at = document.activeElement?.closest?.("table, .head") && document.activeElement;
  const label = at && (at.getAttribute("aria-label") || at.textContent).replace(/^(取消)?收藏 /, "");
  const kind = at?.className;
  drawNotice();
  if (opened) drawDetail();
  else ({ prices: drawPrices, costs: drawCosts, favorites: drawFavorites })[tab]();
  if (label && document.activeElement === document.body)
    [...document.querySelectorAll("section:not([hidden]) table button, .head button, .head h2")]
      .find((b) => (b.getAttribute("aria-label") || b.textContent).replace(/^(取消)?收藏 /, "") === label && b.classList[0] === kind.split(" ")[0])
      ?.focus({ preventScroll: true });
}
for (const t of ["prices", "costs", "favorites"]) {
  $("tab-" + t).onclick = () => {
    tab = t;
    opened = "";
    draw();
    scrollTo(0, 0);
  };
}
$("tabs").onkeydown = (e) => {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const all = [...$("tabs").children];
  const next = all[(all.indexOf(document.activeElement) + step + all.length) % all.length];
  next.click();
  next.focus();
};
$("vendor").append(el("option", { value: "", textContent: "全部厂商" }), ...VENDORS.map((v) => el("option", { value: v.id, textContent: v.name })));
const again = () => {
  shown.prices = 50;
  drawPrices();
};
$("query").oninput = $("vendor").onchange = $("sort").onchange = again;
for (const r of document.querySelectorAll("[name=scope]")) r.onchange = () => ((shown.costs = 50), drawCosts());
for (const r of document.querySelectorAll("[name=currency]"))
  r.onchange = () => {
    currency = r.value;
    save({ currency });
    draw();
  };
const boxes = { input: $("use-input"), output: $("use-output"), hit: $("use-hit"), calls: $("use-calls") };
const show = (n) => n.toLocaleString("en-US");
for (const [k, box] of Object.entries(boxes)) {
  const value = () => (box.value.trim() ? Number(box.value.replaceAll(/[,，\s]/g, "")) : NaN);
  box.oninput = () => {
    const n = value();
    const ok = usageOf({ ...usage, [k]: n })[k] === (k === "hit" || k === "calls" ? n : Math.round(n));
    box.setAttribute("aria-invalid", !ok);
    if (!ok) return;
    usage = usageOf({ ...usage, [k]: n });
    save({ usage });
    drawCosts();
  };
  box.onfocus = () => box.select();
  // 离开时写回正在用的数，填错的也恢复。
  box.onblur = () => {
    box.value = show(usage[k]);
    box.setAttribute("aria-invalid", false);
  };
}

// 铺到标题栏那一行，告诉宿主哪一段空着可以拖动窗口。宿主需要自己的标题栏时
// （给出的高度为 0），这里不再重复名称。
let told = "";
function titleBar() {
  if (!anypath.titleBar) return;
  document.body.classList.toggle("titled", parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--anypath-title-height")) > 0);
  const r = $("space").getBoundingClientRect();
  const now = [Math.ceil(r.left), Math.floor(r.right)];
  if (told === String(now)) return;
  told = String(now);
  anypath.titleBar(...now).catch(() => {});
}
const moved = new ResizeObserver(titleBar);
for (const n of [document.documentElement, $("space"), $("tabs")]) moved.observe(n);
new MutationObserver(titleBar).observe(document.documentElement, { attributeFilter: ["style"] });

async function begin() {
  await anypath.ready;
  try {
    saved = JSON.parse((await anypath.storage.get()) || "{}") || {};
    usage = usageOf(saved.usage);
    if (saved.currency === "USD") currency = "USD";
    if (saved.rate > 0) rate = saved.rate;
    models = unpack(saved.prices);
    if (models.size) read.cached = day(saved.at);
  } catch {
    saved = {}; // 读不出来就从头开始
    models = new Map();
  }
  document.querySelector(`[name=currency][value=${currency}]`).checked = true;
  for (const [k, box] of Object.entries(boxes)) box.value = show(usage[k]);
  titleBar();
  draw();
  readRate();
  readPrices();
  try {
    favorite = favorites((await anypath.sync.get()).value);
    draw();
  } catch (e) {
    toast(e.message || "没能读取收藏", "error");
  }
}
begin();
