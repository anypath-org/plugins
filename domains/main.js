// 域名：查询、比价和收藏。全部经宿主的本机通道 anypath.local 到达本机程序
// ../domains-service，由它向注册局和价格服务查询。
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
  if (r.status !== 200) throw Error(said(body.error) || tr("操作失败"));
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

let state = { suffixes: [], favorites: [] };
let tab = "search";
let opened = null; // 详情页的域名
let found = []; // 这次查询的域名
const results = new Map(); // ascii → 结果；正在查的没有
const prices = new Map(); // 后缀 → { quotes, at, stale } 或 { error }；正在读的为 null

const favorite = (ascii) => state.favorites.find((f) => f.ascii === ascii);
const resultOf = (n) => results.get(n.ascii) || (favorite(n.ascii)?.result.at ? favorite(n.ascii).result : null);

async function load() {
  const r = await anypath.local("state");
  const next = JSON.parse(r.body);
  if (r.status !== 200 || next.error) throw Error(said(next.error) || tr("读取失败"));
  state = next;
}

async function readPrices(suffix, again) {
  if (prices.has(suffix) && !(again && prices.get(suffix)?.error)) return;
  prices.set(suffix, null);
  soon();
  prices.set(suffix, await call("prices", { suffix }).catch((e) => ({ error: said(e) })));
  soon();
}

// 同时最多查 8 个；有了新的一批，旧的就不再继续。
const rounds = { search: 0, favorites: 0 };
async function lookUp(kind, list, again) {
  const round = ++rounds[kind];
  const rest = [...list];
  const worker = async () => {
    for (let n; (n = rest.shift()) && round === rounds[kind];) {
      const r = await call("check", { text: n.ascii, again }).catch((e) => ({ status: "unknown", error: said(e), at: 0 }));
      // 收藏更新失败时保留上次的结果。
      if (r.status === "unknown" && favorite(n.ascii)?.result.at && favorite(n.ascii).result.status !== "unknown") (results.delete(n.ascii), missed.add(n.ascii));
      else (results.set(n.ascii, r), missed.delete(n.ascii));
      if (r.status !== "unknown" && favorite(n.ascii)) favorite(n.ascii).result = r;
      if (r.status !== "taken") readPrices(n.suffix);
      soon();
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}
const missed = new Set(); // 刚才没更新成功的收藏

async function search() {
  try {
    const list = await call("expand", { text: $("text").value });
    found = list;
    for (const n of list) (results.delete(n.ascii), missed.delete(n.ascii));
    $("only").checked = false;
    opened = null;
    draw();
    await lookUp("search", list);
  } catch (e) {
    failed(e);
  }
}

async function star(n, on) {
  try {
    await call("favorite", { text: n.ascii, on });
    await load();
    draw();
  } catch (e) {
    failed(e);
  }
}

// ---- 显示 ----

const yuan = (n) => "¥" + new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 2 }).format(n);
const pad = (n) => String(n).padStart(2, "0");
const clock = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const daysTo = (day) => Math.round((new Date(day + "T00:00:00") - new Date(new Date().toDateString())) / 86400000);
const until = (day) => {
  const n = daysTo(day);
  return n < 0 ? tr("已过期 {0} 天", -n) : n === 0 ? tr("今天到期") : n <= 90 ? tr("还有 {0} 天", n) : "";
};
const states = {
  redemptionperiod: tr("赎回期"),
  pendingdelete: tr("等待删除"),
  autorenewperiod: tr("到期宽限期"),
  clienthold: tr("已暂停解析"),
  serverhold: tr("已暂停解析"),
  clienttransferprohibited: tr("注册商禁止转移"),
  servertransferprohibited: tr("注册局禁止转移"),
  clientdeleteprohibited: tr("注册商禁止删除"),
  serverdeleteprohibited: tr("注册局禁止删除"),
  clientupdateprohibited: tr("注册商禁止修改"),
  serverupdateprohibited: tr("注册局禁止修改"),
  clientrenewprohibited: tr("注册商禁止续费"),
  serverrenewprohibited: tr("注册局禁止续费"),
  pendingtransfer: tr("正在转移"),
  addperiod: tr("刚注册"),
};
const stateNames = (r) => [...new Set((r.states || []).map((s) => states[s.replaceAll(" ", "").toLowerCase()]).filter(Boolean))];

function statusOf(r) {
  if (!r) return el("span", { className: "status busy", textContent: tr("查询中…") });
  const going = r.status === "taken" && stateNames(r).find((s) => [tr("赎回期"), tr("等待删除")].includes(s));
  const text = going || { free: tr("可注册"), taken: tr("已注册"), reserved: tr("不能直接注册"), unknown: tr("没查到") }[r.status];
  return el("span", { className: "status " + (going ? "going" : r.status), textContent: text });
}
const cheapest = (quotes, kind) => quotes.filter((q) => q[kind].cny != null).sort((a, b) => a[kind].cny - b[kind].cny)[0];
const couponOf = (quotes, kind) => quotes.filter((q) => q[kind].coupon != null).sort((a, b) => a[kind].coupon - b[kind].coupon)[0];

function priceCells(n) {
  const p = prices.get(n.suffix);
  if (!p) return [el("div", { className: "cell wide hint", textContent: tr("正在读价格…") })];
  if (p.error)
    return [
      el(
        "div",
        { className: "cell wide hint" },
        p.error + " ",
        button(tr("重试"), () => readPrices(n.suffix, true), "link", tr("重新读取 .{0} 的价格", n.suffix)),
      ),
    ];
  const first = cheapest(p.quotes, "register"),
    renew = cheapest(p.quotes, "renew");
  if (!first && !renew) return [el("div", { className: "cell wide hint", textContent: tr("没有收录价格") })];
  const coupon = couponOf(p.quotes, "register");
  const steep = first && first.renew.cny >= 2 * first.register.cny;
  return [
    el(
      "div",
      { className: "cell" },
      el("span", { className: "label", textContent: tr("首年最低") }),
      first ? el("b", { textContent: yuan(first.register.cny) }) : "—",
      coupon && first && coupon.register.coupon < first.register.cny && el("span", { className: "coupon", textContent: tr("用券 {0}", yuan(coupon.register.coupon)) }),
      first && el("small", {}, first.name, steep && el("span", { className: "warn", textContent: tr("，续费 {0}", yuan(first.renew.cny)) })),
    ),
    el("div", { className: "cell" }, el("span", { className: "label", textContent: tr("续费最低") }), renew ? el("b", { textContent: yuan(renew.renew.cny) }) : "—", renew && el("small", { textContent: renew.name })),
  ];
}

function starButton(n) {
  const on = !!favorite(n.ascii);
  const b = button(on ? "★" : "☆", () => star(n, !on), "icon star" + (on ? " on" : ""), on ? tr("取消收藏 {0}", n.domain) : tr("收藏 {0}", n.domain));
  b.setAttribute("aria-pressed", on);
  return b;
}

function row(n) {
  const r = resultOf(n);
  let middle;
  if (!r) middle = [el("div", { className: "cell wide" })];
  else if (r.status === "taken")
    middle = [
      el(
        "div",
        { className: "cell wide" },
        r.expires
          ? el("span", {}, tr("{0} 到期", r.expires), until(r.expires) && el("span", { className: daysTo(r.expires) <= 30 ? "warn" : "hint", textContent: tr("，") + until(r.expires) }))
          : el("span", { className: "hint", textContent: tr("注册局不公开到期时间") }),
        r.registrar && el("small", { textContent: r.registrar }),
      ),
    ];
  else if (r.status === "unknown")
    middle = [
      el(
        "div",
        { className: "cell wide hint" },
        (said(r.error) || tr("还没有查过")) + " ",
        button(tr("重试"), () => (results.delete(n.ascii), draw(), lookOne(n)), "link", tr("重新查询 {0}", n.domain)),
      ),
    ];
  else if (r.status === "reserved") middle = [el("div", { className: "cell wide hint", textContent: tr("注册局保留，要向注册商咨询") })];
  else middle = priceCells(n);
  const name = el("button", { type: "button", className: "name", onclick: () => show(n) }, n.label, el("span", { textContent: "." + n.suffix }));
  return el(
    "li",
    { className: "item", onclick: (e) => !e.target.closest("button") && getSelection().isCollapsed && show(n) },
    el("div", { className: "title" }, name, statusOf(r), missed.has(n.ascii) && r?.at ? el("small", { textContent: tr("没能更新，这是 {0} 的结果", clock(r.at)) }) : null),
    ...middle,
    starButton(n),
  );
}
async function lookOne(n) {
  const r = await call("check", { text: n.ascii, again: true }).catch((e) => ({ status: "unknown", error: said(e), at: 0 }));
  results.set(n.ascii, r);
  missed.delete(n.ascii);
  if (favorite(n.ascii) && r.status !== "unknown") favorite(n.ascii).result = r;
  if (r.status !== "taken") readPrices(n.suffix);
  draw();
}

function drawSearch() {
  $("suffixes").textContent = tr("后缀（{0}）", state.suffixes.length);
  $("bar").hidden = !found.length;
  const known = found.map((n) => results.get(n.ascii));
  const waiting = known.filter((r) => !r).length;
  const free = known.filter((r) => r?.status === "free").length;
  $("progress").textContent = waiting ? tr("已查 {0} / {1}", found.length - waiting, found.length) : tr("{0} 个中 {1} 个可注册", found.length, free);
  const list = $("only").checked ? found.filter((n) => results.get(n.ascii)?.status === "free") : found;
  $("results").replaceChildren(!found.length ? hint(tr("输入一个名字，按回车，一次查完所选的后缀。")) : list.length ? el("ul", { className: "card items" }, ...list.map(row)) : hint(waiting ? tr("还没有查到可注册的") : tr("没有可注册的")));
}

function drawFavorites() {
  // 能注册的在前，其余按到期先后。
  const rank = (f) => {
    const r = resultOf(f);
    return r?.status === "free" ? "0" : r?.expires || "9";
  };
  const list = state.favorites.toSorted((a, b) => rank(a).localeCompare(rank(b)) || a.ascii.localeCompare(b.ascii));
  $("favorites").replaceChildren(list.length ? el("ul", { className: "card items" }, ...list.map(row)) : hint(tr("还没有收藏。查询后点域名右侧的 ☆，以后在这里看它的状态和到期时间。")));
}

// ---- 详情 ----

let order = "register";
let all = false;
function show(n) {
  opened = n;
  all = false;
  readPrices(n.suffix, true);
  draw();
  scrollTo(0, 0);
  $("detail-title").focus();
}
function back() {
  const from = opened;
  opened = null;
  draw();
  [...document.querySelectorAll("section:not([hidden]) .name")].find((b) => b.textContent === from.domain)?.focus();
}

function drawDetail() {
  const n = opened,
    r = resultOf(n);
  const focus = document.activeElement?.getAttribute?.("data-key");
  const title = el("h2", { id: "detail-title", tabIndex: -1, textContent: n.domain });
  const facts = [];
  if (r?.status === "taken") {
    const line = (k, v, note) => v && facts.push(el("div", {}, el("span", { textContent: k }), el("div", {}, v, note && el("span", { className: "hint", textContent: tr("，") + note }))));
    line(tr("注册商"), r.registrar);
    line(tr("注册时间"), r.created);
    line(tr("到期时间"), r.expires || tr("注册局不公开"), r.expires && until(r.expires));
    line(tr("状态"), stateNames(r).join(tr("、")));
  }
  const note = {
    reserved: tr("注册局保留了这个域名，不能在网上直接注册，要向注册商咨询。"),
    unknown: said(r?.error),
    free: tr("热门词可能是溢价域名，价格会比下面高得多，下单前看清注册商结算页。"),
  }[r?.status];
  $("detail").replaceChildren(
    el(
      "div",
      { className: "head" },
      button("‹", back, "icon", tr("返回")),
      title,
      statusOf(r),
      el("span", { className: "grow" }),
      button(tr("复制"), () => copy(n.domain)),
      starButton(n),
    ),
    ...(facts.length ? [el("div", { className: "card facts" }, ...facts)] : []),
    ...(note ? [hint(note)] : []),
    drawPrices(n),
  );
  if (focus)
    $("detail")
      .querySelector(`[data-key="${CSS.escape(focus)}"]`)
      ?.focus();
}

const orders = { register: tr("首年"), renew: tr("续费"), transfer: tr("转入") };
function drawPrices(n) {
  const p = prices.get(n.suffix);
  const title = el("h3", { textContent: tr(".{0} 各家价格", n.suffix) });
  if (!p) return el("div", { className: "card" }, title, hint(tr("正在读价格…")));
  if (p.error)
    return el(
      "div",
      { className: "card" },
      title,
      hint(
        p.error + " ",
        button(tr("重试"), () => readPrices(n.suffix, true).then(soon), "link"),
      ),
    );
  const quotes = p.quotes.filter((q) => Object.keys(orders).some((k) => q[k].cny != null)).sort((a, b) => (a[order].cny ?? Infinity) - (b[order].cny ?? Infinity) || a.name.localeCompare(b.name));
  if (!quotes.length) return el("div", { className: "card" }, title, hint(tr("没有收录这个后缀的价格")));
  const seg = el(
    "div",
    { className: "seg" },
    ...Object.entries(orders).map(([k, text]) => el("label", {}, el("input", { type: "radio", name: "order", checked: k === order, dataset: { key: k }, onchange: () => ((order = k), draw()) }), el("span", { textContent: text }))),
  );
  seg.setAttribute("role", "radiogroup");
  seg.setAttribute("aria-label", tr("按哪种价格排序"));
  const cell = (q, k) =>
    el(
      "td",
      { className: "num" + (k === order ? " by" : "") },
      el("span", { className: "label", textContent: orders[k] }),
      q[k].cny == null ? "—" : el("span", { textContent: yuan(q[k].cny) }),
      q[k].coupon != null && button(tr("券 {0}", yuan(q[k].coupon)), () => coupons(n, q, k), "coupon", tr("{0} {1}优惠，用券后 {2}", q.name, orders[k], yuan(q[k].coupon))),
      q[k].text && el("small", { textContent: q[k].text }),
    );
  const shown = all ? quotes : quotes.slice(0, 15);
  const updated = quotes
    .map((q) => q.updated)
    .sort()
    .at(-1);
  return el(
    "div",
    { className: "card" },
    el("div", { className: "row between" }, title, seg),
    p.stale && el("p", { className: "warn", textContent: tr("{0}，这是 {1} 读到的价格", p.stale, clock(p.at)) }),
    el(
      "table",
      { className: "prices" },
      el("thead", {}, el("tr", {}, el("th", { textContent: tr("注册商") }), ...Object.values(orders).map((t) => el("th", { className: "num", textContent: t })), el("th"))),
      el(
        "tbody",
        {},
        ...shown.map((q) =>
          el(
            "tr",
            {},
            el("td", { textContent: q.name }),
            ...Object.keys(orders).map((k) => cell(q, k)),
            el(
              "td",
              { className: "go" },
              button(tr("官网"), () => call("open", { suffix: n.suffix, registrar: q.key }).catch(failed), "", tr("打开{0}官网", q.name)),
            ),
          ),
        ),
      ),
    ),
    shown.length < quotes.length && button(tr("显示全部 {0} 家", quotes.length), () => ((all = true), draw()), "more"),
    el("p", { className: "hint source", textContent: tr("按一年计，外币已折成人民币。价格和官网链接来自哪煮米（nazhumi.com），链接可能是推广链接；价格更新于 {0}，以注册商结算页为准。", updated) }),
  );
}

async function coupons(n, q, kind) {
  let list;
  try {
    list = await call("coupons", { suffix: n.suffix, registrar: q.key, order: kind });
  } catch (e) {
    return failed(e);
  }
  dialog(tr("{0} · .{1} {2}优惠", q.name, n.suffix, orders[kind]), (close) =>
    el(
      "div",
      { className: "body" },
      list.length
        ? el(
            "ul",
            { className: "coupons" },
            // 有的注册商没有优惠码，把说明写在了码的位置。
            ...list
              .map((c) => (/^[!-~]*$/.test(c.code) ? c : { ...c, code: "", note: [c.code, c.note].filter(Boolean).join(tr("；")) }))
              .map((c) =>
                el(
                  "li",
                  {},
                  el(
                    "div",
                    { className: "row" },
                    el("b", { textContent: yuan(c.cny) }),
                    c.code ? el("code", { textContent: c.code }) : el("span", { className: "hint", textContent: tr("不需要优惠码") }),
                    c.code && button(tr("复制"), () => copy(c.code), "", tr("复制优惠码 {0}", c.code)),
                  ),
                  el("small", { textContent: [c.newUser && tr("仅限新用户"), c.limit > 0 && tr("限用 {0} 次", c.limit), c.until && tr("截止 {0}", c.until), c.note].filter(Boolean).join(tr("；")) }),
                ),
              ),
          )
        : hint(tr("优惠已经没有了")),
      el(
        "div",
        { className: "row end" },
        button(tr("关闭"), () => close(), "primary"),
      ),
    ),
  );
}

// ---- 后缀 ----

const common = [
  "com",
  "cn",
  "com.cn",
  "net",
  "org",
  "net.cn",
  "中国", // 原文
  "ai",
  "io",
  "dev",
  "app",
  "co",
  "me",
  "cc",
  "tv",
  "xyz",
  "top",
  "vip",
  "shop",
  "store",
  "tech",
  "online",
  "site",
  "club",
  "info",
  "biz",
  "pro",
  "so",
  "sh",
  "gg",
  "us",
  "uk",
  "de",
  "jp",
  "hk",
];
function chooseSuffixes() {
  const chosen = new Set(state.suffixes);
  const offered = [...new Set([...state.suffixes, ...common])];
  dialog(tr("要查的后缀"), (close) => {
    const chips = el("div", { className: "chips" });
    const error = el("p", { className: "error", hidden: true });
    const chip = (s) => {
      const box = el("input", { type: "checkbox", checked: chosen.has(s), onchange: () => (box.checked ? chosen.add(s) : chosen.delete(s)) });
      return el("label", {}, box, el("span", { textContent: "." + s }));
    };
    chips.append(...offered.map(chip));
    const other = el("input", { type: "text", placeholder: tr("其他后缀，如 co.uk"), autocomplete: "off", spellcheck: false });
    other.setAttribute("aria-label", tr("其他后缀"));
    const add = () => {
      const list = other.value
        .split(/[\s,，、]+/)
        .map((s) => s.replace(/^\.+/, "").toLowerCase())
        .filter(Boolean);
      for (const s of list) {
        chosen.add(s);
        if (!offered.includes(s)) (offered.push(s), chips.append(chip(s)));
        else chips.children[offered.indexOf(s)].firstChild.checked = true;
      }
      other.value = "";
    };
    other.onkeydown = (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      add();
    };
    const save = async () => {
      add();
      try {
        await call("suffixes", { suffixes: offered.filter((s) => chosen.has(s)) });
        await load();
        close();
        draw();
      } catch (e) {
        error.textContent = said(e);
        error.hidden = false;
      }
    };
    return el(
      "div",
      { className: "body" },
      chips,
      el("div", { className: "row" }, other, button(tr("添加"), add)),
      error,
      el(
        "div",
        { className: "row end" },
        button(tr("取消"), () => close()),
        button(tr("保存"), save, "primary"),
      ),
    );
  });
}

// ---- 页面 ----

// 收藏按钮按过以后名称会变，比较时去掉「收藏」「取消收藏」。
const bare = (label) => [tr("取消收藏 {0}", ""), tr("收藏 {0}", "")].reduce((s, word) => (s.startsWith(word) ? s.slice(word.length) : s), label);
function draw() {
  $("search").hidden = !!opened || tab !== "search";
  $("favorites").hidden = !!opened || tab !== "favorites";
  $("detail").hidden = !opened;
  for (const t of ["search", "favorites"]) $("tab-" + t).setAttribute("aria-selected", t === tab);
  // 重画时保留键盘所在的按钮。
  const label = document.activeElement?.closest?.("li, .head") && (document.activeElement.getAttribute("aria-label") || document.activeElement.textContent);
  if (opened) drawDetail();
  else (tab === "search" ? drawSearch : drawFavorites)();
  if (label && document.activeElement === document.body)
    [...document.querySelectorAll("section:not([hidden]) li button, .head button, .head h2")]
      .find((b) => bare(b.getAttribute("aria-label") || b.textContent) === bare(label))
      ?.focus();
}
// 结果陆续到达时每帧最多重画一次；鼠标按着时等松开，否则那次点击会落空。
let waiting = 0,
  pressed = false;
function soon() {
  waiting ||= requestAnimationFrame(() => {
    waiting = 0;
    if (!pressed) draw();
  });
}
addEventListener("pointerdown", () => (pressed = true), true);
for (const name of ["pointerup", "pointercancel"]) addEventListener(name, () => setTimeout(() => ((pressed = false), soon())), true);

function go(name) {
  tab = name;
  opened = null;
  draw();
  if (name === "favorites") {
    for (const f of state.favorites) if (resultOf(f)?.status === "free") readPrices(f.suffix);
    lookUp("favorites", state.favorites);
  } else $("text").focus();
}
$("tab-search").onclick = () => go("search");
$("tab-favorites").onclick = () => go("favorites");
$("go").onclick = search;
$("suffixes").onclick = chooseSuffixes;
$("only").onchange = draw;
$("text").oninput = () => {
  $("text").style.height = "auto";
  $("text").style.height = Math.min($("text").scrollHeight + 2, 160) + "px";
};
$("text").onkeydown = (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  search();
};
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && opened && !$("box").open) back();
});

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
for (const n of [document.documentElement, $("space"), $("tabs")]) moved.observe(n);
new MutationObserver(titleBar).observe(document.documentElement, { attributeFilter: ["style"] });

async function begin() {
  const ready = await anypath.ready;
  let problem = "";
  if (!ready.local) problem = /windows|macos|linux/.test(ready.platform || "") ? tr("插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。") : tr("「域名」只能在 Windows、macOS 或 Linux 电脑上使用。");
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
}
begin();
