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
  toast(done ? tr("已复制") : tr("没能复制，请手动选中"), done ? "ok" : "error");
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
    if (!r.ok) throw Error(tr("服务器返回 {0}", r.status));
    return await r.json();
  } catch (e) {
    throw Error(stop.signal.aborted ? tr("连接超时") : e instanceof TypeError ? tr("连不上，请检查网络") : e instanceof SyntaxError ? tr("返回的内容不完整") : said(e));
  } finally {
    clearTimeout(timer);
  }
}
async function readPrices() {
  read = { ...read, busy: true, error: "" };
  draw();
  try {
    const next = arrange(await get(DATA));
    if (!list(next).length) throw Error(tr("价格数据的格式变了"));
    models = next;
    read = { busy: false, error: "", cached: "" };
    save({ prices: pack(models, 50000), at: Date.now() });
  } catch (e) {
    read = { ...read, busy: false, error: said(e) };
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
    if (d.offline) throw Error(tr("连不上空间，收藏没有改变"));
    for (let i = 0; ; i++) {
      const rest = favorites(d.value).filter((k) => k !== key);
      const next = add ? [...rest, key] : rest;
      if (next.length > 200) throw Error(tr("最多收藏 200 个"));
      const r = await anypath.sync.set(JSON.stringify({ favorites: next }), d.revision);
      if (r.ok) {
        favorite = next;
        return draw();
      }
      if (i === 4) throw Error(tr("其他设备正在修改，请重试"));
      d = r;
    }
  } catch (e) {
    toast(said(e) || tr("收藏没有改变"), "error");
  }
}
function starOf(m) {
  const on = favorite.includes(m.key);
  const b = button(on ? "★" : "☆", () => star(m.key), "icon star" + (on ? " on" : ""), on ? tr("取消收藏 {0}", m.title) : tr("收藏 {0}", m.title));
  return b;
}

// ---- 列表 ----

const cell = (label, value) => el("td", { className: "num" }, el("span", { className: "label", textContent: label }), value);
const head = (...names) => {
  const row = el("tr", {}, ...names.map((n, i) => Object.assign(el("th", { scope: "col", className: i ? "num" : "" }, n))));
  return el("thead", {}, row);
};
function nameOf(m) {
  const about = [vendorOf(m.vendor)?.name || tr("最低价：{0}", main(m).name), m.date.slice(0, 7), m.retired && tr("即将停用")].filter(Boolean).join(" · ");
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
const more = (kind, all) => (all > shown[kind] ? button(tr("再显示 {0} 个（共 {1} 个）", Math.min(50, all - shown[kind]), all), () => ((shown[kind] += 50), draw()), "more") : null);
const unit = () => tr("每百万 token{0}", (inYuan() ? tr("，人民币按汇率换算，为约数") : ""));
const source = () => hint(tr("数据来自社区维护的 models.dev，下单前请以厂商价格页为准。"));
const waiting = () => el("div", { className: "card" }, hint(read.busy ? tr("正在读取价格…") : tr("还没有价格数据")));

function drawPrices() {
  if (!models.size) return $("price-list").replaceChildren(waiting());
  const found = list(models, { query: $("query").value, vendor: $("vendor").value, sort: $("sort").value });
  if (!found.length) return $("price-list").replaceChildren(el("div", { className: "card" }, hint(read.cached ? tr("缓存里没有找到，读到最新数据后再试") : tr("没有找到"))));
  $("price-list").replaceChildren(
    el(
      "div",
      { className: "card" },
      hint(unit()),
      el(
        "table",
        {},
        head(tr("模型"), tr("输入"), tr("输出"), tr("缓存读取"), tr("上下文"), ""),
        el("tbody", {}, ...found.slice(0, shown.prices).map((m) => rowOf(m, cell(tr("输入"), el("b", {}, cash(main(m).input))), cell(tr("输出"), el("b", {}, cash(main(m).output))), cell(tr("缓存读取"), cash(main(m).read)), cell(tr("上下文"), tokens(m.context))))),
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
  if (!chosen.length) return $("cost-list").replaceChildren(el("div", { className: "card" }, hint(scope === "favorites" ? tr("还没有收藏。在价格或详情里点 ☆ 收藏模型。") : tr("没有符合的模型"))));
  const { rows, over } = ranking(chosen, usage);
  $("cost-list").replaceChildren(
    ...(rows.length
      ? [
          el(
            "div",
            { className: "card" },
            hint(tr("每月按 30 天，从低到高{0}", (inYuan() ? tr("，人民币为约数") : ""))),
            el(
              "table",
              { className: "ranked" },
              head(tr("模型"), tr("每次"), tr("每月"), ""),
              el(
                "tbody",
                {},
                ...rows.slice(0, shown.costs).map((r) => {
                  const row = rowOf(r.model, cell(tr("每次"), total(r.once, inYuan())), cell(tr("每月"), el("b", {}, total(r.month, inYuan()))));
                  if (r.tier) row.querySelector("small").append(tr(" · 按超过 {0}的价格", tokens(r.tier)));
                  return row;
                }),
              ),
            ),
            more("costs", rows.length),
          ),
        ]
      : []),
    ...(over.length ? [hint(tr("每次输入超过了上下文长度，没有列出：{0}{1}", over.slice(0, 8).map((m) => m.title).join(tr("、")), over.length > 8 ? tr(" 等 {0} 个", over.length) : ""))] : []),
    hint(tr("思考过程一般也算输出。不含缓存写入费；没有缓存价的按输入价算。")),
  );
}

function drawFavorites() {
  const known = fromFavorites();
  const gone = models.size ? favorite.filter((k) => !models.has(k)) : [];
  if (!favorite.length) return $("favorites").replaceChildren(el("div", { className: "card" }, hint(tr("还没有收藏。在价格或详情里点 ☆ 收藏模型，这里会并排比较，并同步到你的其他设备。"))));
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
              head(tr("模型"), tr("输入"), tr("输出"), tr("缓存读取"), tr("缓存写入"), tr("上下文"), tr("每月费用"), ""),
              el(
                "tbody",
                {},
                ...known.map((m) => {
                  const o = main(m), cost = estimate(o, usage);
                  return rowOf(m, cell(tr("输入"), el("b", {}, cash(o.input))), cell(tr("输出"), el("b", {}, cash(o.output))), cell(tr("缓存读取"), cash(o.read)), cell(tr("缓存写入"), cash(o.write)), cell(tr("上下文"), tokens(m.context)), cell(tr("每月费用"), cost ? total(cost.month, inYuan()) : tr("超出上下文")));
                }),
              ),
            ),
          ),
          hint(tr("每月费用按「算费用」里填的用量估算。")),
        ]
      : []),
    ...gone.map((k) => el("div", { className: "card row" }, el("span", { className: "grow hint", textContent: read.cached ? tr("{0}：读到最新数据后显示", k) : tr("{0}：数据里已经没有这个模型", k) }), read.cached ? null : button(tr("移除"), () => star(k)))),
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
  const back = button(tr("‹ 返回"), close, "quiet", tr("返回列表"));
  if (!m) return $("detail").replaceChildren(el("div", { className: "head" }, back), waiting());
  const own = officials(m);
  const floor = Math.min(...own.map((o) => o.input + o.output));
  const offers = [...m.offers].sort((a, b) => a[order] - b[order] || a.input + a.output - b.input - b.output);
  const facts = [
    [tr("厂商"), vendorOf(m.vendor)?.name || m.key.split("/")[0].replace("other", tr("未知"))],
    [tr("发布"), m.date || tr("未知")],
    [tr("上下文"), tokens(m.context) + (m.context ? " " + tr("token") : "")],
    [tr("最多输出"), tokens(m.max) + (m.max ? " " + tr("token") : "")],
    [tr("看图"), m.images ? tr("支持") : tr("不支持")],
  ];
  const line = (name, p) => el("tr", {}, el("td", { className: "who", textContent: name }), cell(tr("输入"), el("b", {}, cash(p.input))), cell(tr("输出"), el("b", {}, cash(p.output))), cell(tr("缓存读取"), cash(p.read)), cell(tr("缓存写入"), cash(p.write)));
  const choice = el(
    "div",
    { className: "seg" },
    ...[["input", tr("按输入价")], ["output", tr("按输出价")]].map(([k, t]) => el("label", {}, el("input", { type: "radio", name: "order", value: k, checked: k === order, onchange: () => ((order = k), draw(), document.querySelector(`[name=order][value=${k}]`).focus()) }), el("span", { textContent: t }))),
  );
  choice.setAttribute("role", "radiogroup");
  choice.setAttribute("aria-label", tr("平台排序"));
  $("detail").replaceChildren(
    el("div", { className: "head" }, back, el("h2", { tabIndex: -1, textContent: m.title }), m.retired ? el("span", { className: "status going", textContent: tr("即将停用") }) : null, starOf(m)),
    el("div", { className: "card facts" }, ...facts.map(([k, v]) => el("div", {}, el("span", { textContent: k }), el("div", {}, v)))),
    ...own.map((o) =>
      el(
        "div",
        { className: "card" },
        el("div", { className: "row between" }, el("h3", { textContent: tr("官方价{0}", (o.site ? " · " + siteNames[o.site] : "")) }), o.doc ? button(tr("复制价格页地址"), () => copy(o.doc), "link") : null),
        el("table", { className: "plain" }, head("", tr("输入"), tr("输出"), tr("缓存读取"), tr("缓存写入")), el("tbody", {}, line(o.tiers.length ? tr("每次输入不超过 {0}", tokens(o.tiers[0].size)) : tr("每百万 token"), o), ...o.tiers.map((t) => line(tr("超过 {0}", tokens(t.size)), t)))),
      ),
    ),
    read.cached
      ? el("div", { className: "card" }, hint(tr("各平台的报价要读到最新数据后显示。")))
      : el(
          "div",
          { className: "card" },
          el("div", { className: "row between" }, el("h3", { textContent: tr("各平台报价（{0}）", offers.length) }), choice),
          el(
            "table",
            { className: "offers" },
            head(tr("平台"), tr("输入"), tr("输出"), tr("缓存读取"), tr("上下文")),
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
                    o.site !== null ? el("span", { className: "status free", textContent: tr("官方") }) : o.input + o.output < floor / 2 ? el("span", { className: "status going", textContent: tr("远低于官方价") }) : null,
                    el("small", {}, o.id, o.tiers.length ? tr(" · 长上下文另计") : ""),
                  ),
                  cell(tr("输入"), el("b", {}, cash(o.input))),
                  cell(tr("输出"), el("b", {}, cash(o.output))),
                  cell(tr("缓存读取"), cash(o.read)),
                  cell(tr("上下文"), tokens(o.context)),
                ),
              ),
            ),
          ),
          more("offers", offers.length),
        ),
    hint(tr("{0}。只比较价格，不代表平台的质量和可靠性。", unit())),
    source(),
  );
}

// ---- 页面 ----

function drawNotice() {
  const lines = [];
  if (read.error) lines.push(el("div", { className: "row between" }, el("span", { className: "warn", textContent: tr("没能读取最新价格：{0}{1}", read.error, read.cached ? tr("。显示的是 {0} 的官方价", read.cached) : "") }), button(tr("重试"), readPrices)));
  if (currency === "CNY" && !rate) lines.push(hint(tr("还没有汇率，暂时显示美元。")));
  $("notice").replaceChildren(...lines);
  $("notice").hidden = !lines.length;
}
// 收藏按钮按过以后名称会变，比较时去掉「收藏」「取消收藏」。
const bare = (label) => [tr("取消收藏 {0}", ""), tr("收藏 {0}", "")].reduce((s, word) => (s.startsWith(word) ? s.slice(word.length) : s), label);
function draw() {
  for (const t of ["prices", "costs", "favorites"]) {
    $(t).hidden = !!opened || tab !== t;
    $("tab-" + t).setAttribute("aria-selected", t === tab);
    $("tab-" + t).tabIndex = t === tab ? 0 : -1;
  }
  $("detail").hidden = !opened;
  // 重画时保留键盘所在的按钮。
  const at = document.activeElement?.closest?.("table, .head") && document.activeElement;
  const label = at && bare(at.getAttribute("aria-label") || at.textContent);
  const kind = at?.className;
  drawNotice();
  if (opened) drawDetail();
  else ({ prices: drawPrices, costs: drawCosts, favorites: drawFavorites })[tab]();
  if (label && document.activeElement === document.body)
    [...document.querySelectorAll("section:not([hidden]) table button, .head button, .head h2")]
      .find((b) => bare(b.getAttribute("aria-label") || b.textContent) === label && b.classList[0] === kind.split(" ")[0])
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
$("vendor").append(el("option", { value: "", textContent: tr("全部厂商") }), ...VENDORS.map((v) => el("option", { value: v.id, textContent: v.name })));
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
    toast(said(e) || tr("没能读取收藏"), "error");
  }
}
begin();
