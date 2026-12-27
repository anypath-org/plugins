// RSS 阅读：界面。抓取由程序 ../rss-service 完成：电脑上用本机的（anypath.local），
// 手机和浏览器经账号内在线的一台（设备服务 rss）。订阅、已读和收藏在空间的同步数据里，
// 合并规则见 logic.js。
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
const failed = (e) => toast(e.message || "操作失败", "error");

function copy(text) {
  const before = document.activeElement;
  const area = el("textarea", { value: text });
  ($("box").open ? $("box") : document.body).append(area);
  area.select();
  const done = document.execCommand("copy");
  area.remove();
  before?.focus();
  toast(done ? "已复制" : "没能复制，请手动选中", done ? "ok" : "error");
}

// 对话框。draw(close) 返回内容；关闭后以 close 的参数完成。
// 点外面的空白也关闭；已经填了内容的不关，免得误点丢掉。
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
    const outside = (e) => {
      const r = box.getBoundingClientRect();
      return e.target === box && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    };
    // 按下和松开都在外面才算，在框里选文字拖到外面不算。
    let pressed = false,
      edited = false;
    // 不能返回 false，那会取消勾选框的点击。
    box.oninput = () => void (edited = true);
    box.onpointerdown = (e) => void (pressed = outside(e));
    box.onclick = (e) => {
      if (pressed && !edited && outside(e)) close();
    };
    box.showModal();
    box.querySelector("[data-first]")?.focus();
  });
}

// ---- 读取 ----

let local = false, // 本机有程序
  source = null; // 其他设备：{ id, name }

async function ask(name, value) {
  if (local) return anypath.local(name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  const r = await anypath.call(source.id, "rss", name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  return { status: r.status, body: new TextDecoder().decode(r.body) };
}
class Unreachable extends Error {}
async function call(name, value = {}) {
  if (!local && !source && !(await findSource())) throw new Unreachable(noSource);
  let r, body;
  for (let again = false; ; again = true) {
    try {
      r = await ask(name, value);
      body = JSON.parse(r.body);
      break;
    } catch {
      // 那台电脑可能刚离线，换一台再试一次。
      const failedOne = source?.id;
      if (local || again || !(await findSource(failedOne))) throw new Unreachable(local ? "插件程序没有回答，请稍后再试" : noSource);
    }
  }
  if (body.error === "没有这个操作") throw Error("电脑上的「RSS 阅读」版本太旧，请先更新那台电脑上的插件");
  if (r.status !== 200) throw Error(body.error || "操作失败");
  return body;
}
const noSource = "没有在线的电脑可以读取文章。文章由安装了「RSS 阅读」的电脑或服务器抓取，请让其中一台保持在线。";
async function findSource(except) {
  const list = await anypath.devices().catch(() => []);
  const good = list.filter((d) => d.online && d.id !== except && d.services.includes("rss"));
  // 服务器一直在线，优先用它。
  const next = good.find((d) => d.platform === "server") || good[0] || null;
  if (next?.id !== source?.id) for (const c of content.values()) c.rev = 0; // 版本号各台不同
  source = next && { id: next.id, name: next.name };
  return source;
}

// ---- 同步 ----

let base = load(""), // 空间上的内容
  doc = base, // 加上还没同步的修改
  revision = 0,
  queue = [], // 还没同步的修改
  shared = true, // 空间支持同步；否则只存本机
  offline = false;
const OLD = 7 * 86400000; // 新订阅里比这更早的不算未读

const keep = () => anypath.storage.set(JSON.stringify(shared ? { queue } : { doc: write(base) })).catch(() => {});
function rebuild() {
  doc = load(write(base));
  queue = queue.filter((op) => {
    try {
      apply(doc, op);
      return true;
    } catch {
      return false; // 例如别的设备已经加满
    }
  });
}
function change(...ops) {
  for (const op of ops) apply(doc, op); // 不允许的修改在这里报错
  queue.push(...ops);
  keep();
  later();
}
let timer = 0,
  flushing = null;
function later(ms = 1200) {
  clearTimeout(timer);
  timer = setTimeout(flush, ms);
}
function flush() {
  clearTimeout(timer);
  return (flushing ||= push().finally(() => (flushing = null)));
}
async function push() {
  if (!queue.length) return;
  try {
    if (!shared) {
      for (const op of queue) apply(base, op);
      save(base);
      queue = [];
      return keep();
    }
    // 版本不符时对方的内容随回答一起返回，重做一遍再写。
    for (let tries = 0; tries < 6; tries++) {
      const sent = new Set(queue);
      const next = load(write(base));
      for (const op of queue) {
        try {
          apply(next, op);
        } catch {}
      }
      const text = save(next);
      const r = await anypath.sync.set(text, revision);
      revision = r.revision;
      base = load(r.ok ? text : r.value);
      if (r.ok) {
        queue = queue.filter((op) => !sent.has(op));
        offline = false;
        keep();
        rebuild();
        soon();
        if (queue.length) later();
        return;
      }
    }
    later(5000);
  } catch (e) {
    if (/放不下/.test(e.message)) {
      queue = [];
      rebuild();
      keep();
      failed(e);
      return soon();
    }
    offline = true;
    soon();
    later(30000);
  }
}
async function pull() {
  try {
    const d = await anypath.sync.get();
    offline = !!d.offline;
    if (d.revision >= revision || !d.value) take(d); // 晚到的旧内容不要
  } catch (e) {
    if (/不支持/.test(e.message)) shared = false;
    else offline = true;
  }
}
function take(d) {
  base = load(d.value);
  revision = d.revision;
  rebuild();
}

// ---- 内容 ----

const content = new Map(); // 地址 → { title, site, at, error, rev, items, pending }
let loading = false,
  wanted = false, // 读取途中又有新的要读
  trouble = ""; // 读取整体失败的原因
async function readFeeds(force) {
  if (loading) return void (wanted = true);
  loading = true;
  wanted = false;
  soon();
  try {
    for (let round = 0; ; round++) {
      const urls = doc.feeds.map((f) => f.url);
      if (!urls.length) break;
      const have = {};
      for (const u of urls) if (content.get(u)?.rev) have[u] = content.get(u).rev;
      const { feeds } = await call("feeds", { urls, have, force: !!force && round === 0 });
      trouble = "";
      let wait = false,
        more = false;
      for (const f of feeds) {
        const c = content.get(f.url) || { items: [] };
        content.set(f.url, { ...f, items: f.items || c.items, rev: f.more ? c.rev || 0 : f.rev });
        wait ||= f.pending;
        more ||= f.more;
      }
      soon();
      if ((!wait && !more) || round > 60) break;
      if (!more) await new Promise((r) => setTimeout(r, round < 3 ? 700 : 2000));
    }
  } catch (e) {
    trouble = e.message;
  }
  loading = false;
  soon();
  if (wanted) readFeeds();
}

const nameOf = (f) => f.title || content.get(f.url)?.title || new URL(f.url).host;
const itemsOf = (f) => content.get(f.url)?.items || [];
const unreadOf = (f) => itemsOf(f).filter((i) => !isRead(doc, f.key, i)).length;

// ---- 选择 ----

let view = { kind: "unread" }; // unread、all、star、group（name）、feed（url）、discover
let current = null; // 打开的文章 { key, id }
let sticky = new Set(); // 在「未读」里读过的，离开前仍留在列表里
let shown = 60;
const same = (a, b) => a.kind === b.kind && a.name === b.name && a.url === b.url;
const pane = (name) => ($("app").dataset.pane = name);

function choose(next) {
  if (!same(next, view)) ((shown = 60), ($("list").scrollTop = 0));
  view = next;
  sticky = new Set();
  pane(next.kind === "discover" ? "discover" : "list");
  delete $("app").dataset.peek;
  draw();
}
function feedsIn(v) {
  return v.kind === "feed" ? doc.feeds.filter((f) => f.url === v.url) : v.kind === "group" ? doc.feeds.filter((f) => f.group === v.name) : doc.feeds;
}
function rows() {
  if (view.kind === "discover") return [];
  if (view.kind === "star") {
    return doc.stars.map((s) => {
      const f = doc.feeds.find((f) => f.key === s.key);
      const item = f && itemsOf(f).find((i) => i.id === s.id);
      return { key: s.key, url: f?.url || s.url, feed: s.feed || (f && nameOf(f)) || "", item: item || { id: s.id, title: s.title, link: s.link, time: s.time }, gone: !item };
    });
  }
  const out = [];
  for (const f of feedsIn(view)) {
    const feed = nameOf(f);
    for (const item of itemsOf(f)) if (view.kind !== "unread" || sticky.has(f.key + item.id) || !isRead(doc, f.key, item)) out.push({ key: f.key, url: f.url, feed, item });
  }
  return out.sort((a, b) => b.item.time - a.item.time);
}

const pad = (n) => String(n).padStart(2, "0");
function when(ms, full) {
  if (!ms) return "";
  const d = new Date(ms),
    past = Date.now() - ms;
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
  if (full) return `${d.getFullYear()} 年 ${day} ${clock}`;
  if (past < 3600000) return past < 60000 ? "刚刚" : `${Math.floor(past / 60000)} 分钟前`;
  if (d.toDateString() === new Date().toDateString()) return clock;
  return d.getFullYear() === new Date().getFullYear() ? day : `${d.getFullYear()} 年 ${day}`;
}

// ---- 显示 ----

function drawFeeds() {
  const at = document.activeElement?.closest?.("#tabs, #feeds") && document.activeElement.dataset.id;
  const entry = (text, v, count, bad) => {
    const b = el("button", { type: "button", onclick: () => choose(v), dataset: { id: JSON.stringify(v) } }, el("span", { textContent: text, className: bad ? "bad" : "" }), count ? el("i", { textContent: count > 999 ? "999+" : count }) : null);
    b.setAttribute("aria-current", same(v, view));
    if (bad) b.title = bad;
    return b;
  };
  const total = doc.feeds.reduce((n, f) => n + unreadOf(f), 0);
  const list = (feeds) => feeds.toSorted((a, b) => nameOf(a).localeCompare(nameOf(b), "zh")).map((f) => entry(nameOf(f), { kind: "feed", url: f.url }, unreadOf(f), content.get(f.url)?.error));
  const groups = [...new Set(doc.feeds.map((f) => f.group).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh"));
  $("app").classList.toggle("bare", !doc.feeds.length); // 没有订阅就没有左栏
  $("tabs").replaceChildren(entry("未读", { kind: "unread" }, total), entry("全部", { kind: "all" }), entry("收藏", { kind: "star" }, doc.stars.length), entry("发现", { kind: "discover" }));
  $("feeds").replaceChildren(
    ...groups.flatMap((g) => {
      const feeds = doc.feeds.filter((f) => f.group === g);
      const head = entry(g, { kind: "group", name: g });
      head.classList.add("group");
      return [head, ...list(feeds)];
    }),
    ...(groups.length && doc.feeds.some((f) => !f.group) ? [el("h3", { textContent: "未分组" })] : groups.length ? [] : [el("h3", { textContent: "订阅" })]),
    ...list(doc.feeds.filter((f) => !f.group)),
    ...(!local && source ? [el("small", { textContent: `经「${source.name}」读取` })] : []),
  );
  if (at) [...$("app").querySelectorAll("#tabs button, #feeds button")].find((b) => b.dataset.id === at)?.focus();
}

function drawList() {
  if (view.kind === "discover") return drawDiscover();
  const feed = view.kind === "feed" && doc.feeds.find((f) => f.url === view.url);
  if (view.kind === "feed" && !feed) view = { kind: "unread" };
  const list = rows();
  $("list-title").textContent = feed ? nameOf(feed) : view.kind === "group" ? view.name : { unread: "未读", all: "全部", star: "收藏" }[view.kind];
  $("feed-edit").hidden = !feed;
  $("read-all").hidden = view.kind === "star" || !list.some((r) => !isRead(doc, r.key, r.item));
  const bad = feed && content.get(feed.url)?.error;
  $("feed-error").hidden = !bad;
  $("feed-error").textContent = bad ? `没能更新：${bad}` : "";
  const at = document.activeElement?.closest?.("#items") && document.activeElement.dataset.id;
  const top = $("list").scrollTop;
  const waiting = loading && doc.feeds.some((f) => !content.get(f.url)?.at && !content.get(f.url)?.error);
  const nothing = !doc.feeds.length ? "还没有订阅。在「发现」里选几个，或点「添加订阅」输入网站地址。" : waiting ? "正在读取…" : trouble && view.kind !== "star" ? "暂时读不到文章" : { unread: "都读完了", star: "还没有收藏" }[view.kind] || "还没有文章";
  $("items").replaceChildren(
    ...list.slice(0, shown).map((r) => {
      const b = el("button", { type: "button", className: view.kind === "star" || isRead(doc, r.key, r.item) ? "read" : "", dataset: { id: r.key + r.item.id }, onclick: () => show(r) }, el("b", { textContent: r.item.title }), el("small", { textContent: [feed ? "" : r.feed, when(r.item.time)].filter(Boolean).join(" · ") }));
      b.setAttribute("aria-current", current?.key === r.key && current?.id === r.item.id);
      return el("li", {}, b);
    }),
    ...(list.length > shown ? [el("li", { className: "more" }, button("显示更多", () => ((shown += 100), drawList()), "quiet"))] : []),
    ...(!list.length ? [el("li", { className: "hint", textContent: nothing })] : []),
  );
  $("list").scrollTop = top;
  if (at) [...$("items").querySelectorAll("button")].find((b) => b.dataset.id === at)?.focus({ preventScroll: true });
}

function draw() {
  drawFeeds();
  drawList();
  const text = [trouble, offline && queue.length ? "连不上空间，已读和收藏会在恢复后同步" : ""].filter(Boolean).join("；");
  $("notice").hidden = !text;
  $("notice").textContent = text;
  $("refresh").disabled = loading;
  $("refresh").textContent = loading ? "正在更新" : "刷新";
}
// 陆续到达时每帧最多重画一次；鼠标按着时等松开，否则那次点击会落空。
let frame = 0,
  pressed = false;
function soon() {
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    if (!pressed) draw();
  });
}
addEventListener("pointerdown", () => (pressed = true), true);
for (const name of ["pointerup", "pointercancel"]) addEventListener(name, () => setTimeout(() => ((pressed = false), soon())), true);

function visit(address) {
  if (!local) return copy(address);
  call("open", { url: address }).catch(failed);
}
const starred = (r) => doc.stars.some((s) => s.key === r.key && s.id === r.item.id);

function show(r) {
  current = { key: r.key, id: r.item.id, row: r };
  if (doc.read.has(r.key) && !isRead(doc, r.key, r.item)) {
    if (view.kind === "unread") sticky.add(r.key + r.item.id);
    change(["read", r.key, [[r.item.id, r.item.time]]]);
  }
  pane("article");
  draw();
  const body = el("div", { className: "content" }, hint("正在读取…"));
  drawHead(r, body);
  $("article").scrollTop = 0;
  $("article").focus({ preventScroll: true });
  if (r.gone || !r.url) return body.replaceChildren(hint("这篇已经不在订阅源里，请看原文。"));
  call("item", { url: r.url, id: r.item.id }).then(
    ({ html, base }) => {
      if (current?.row !== r) return;
      const content = articleBody(html, base);
      body.replaceChildren(content.textContent.trim() || content.querySelector("img, video, audio, a") ? content : hint("订阅源没有提供正文，请看原文。"));
    },
    (e) => current?.row === r && body.replaceChildren(hint(e.message)),
  );
}
function drawHead(r, body) {
  const on = starred(r);
  const star = button(on ? "★ 已收藏" : "☆ 收藏", () => {
    try {
      if (starred(r)) change(["unstar", r.key, r.item.id]);
      else change(["star", { key: r.key, id: r.item.id, title: r.item.title, link: r.item.link || "", feed: r.feed, url: r.url, time: r.item.time }]);
    } catch (e) {
      failed(e);
    }
    drawHead(r, body);
    $("article").querySelector("[aria-pressed]")?.focus();
    draw();
  });
  star.setAttribute("aria-pressed", on);
  star.title = "快捷键 S";
  const actions = [
    button("‹ 返回", back, "back"),
    star,
    doc.read.has(r.key) &&
      button("标为未读", () => {
        change(["unread", r.key, r.item.id, r.item.time]);
        toast("已标为未读");
        draw();
      }),
    r.item.link && button(local ? "打开原文" : "复制原文地址", () => visit(r.item.link)),
  ];
  $("article").replaceChildren(el("div", { className: "row" }, ...actions.filter(Boolean)), el("h2", { textContent: r.item.title }), el("p", { className: "meta", textContent: [r.feed, r.item.author, when(r.item.time, true)].filter(Boolean).join(" · ") }), body);
}
function noArticle() {
  current = null;
  $("article").replaceChildren(el("p", { className: "empty", textContent: "选一篇文章阅读" }));
}
function back() {
  const id = current && current.key + current.id;
  pane("list");
  draw();
  [...$("items").querySelectorAll("button")].find((b) => b.dataset.id === id)?.focus();
}
$("article").onclick = (e) => {
  const a = e.target.closest(".content a");
  if (!a) return;
  e.preventDefault();
  if (a.href) visit(a.href);
};
$("article").addEventListener("auxclick", (e) => e.target.closest("a") && e.preventDefault());
// 图片读不到时去掉破图标。
$("article").addEventListener("error", (e) => e.target.localName === "img" && e.target.remove(), true);

$("read-all").onclick = () => {
  const ops = feedsIn(view)
    .map((f) => {
      const list = itemsOf(f);
      if (!list.some((i) => !isRead(doc, f.key, i))) return null;
      return ["all", f.key, Math.max(...list.map((i) => i.time)), list.filter((i) => i.undated).map((i) => i.id)];
    })
    .filter(Boolean);
  sticky = new Set();
  change(...ops);
  draw();
};
$("to-feeds").onclick = () => pane("feeds");
$("refresh").onclick = () => pull().then(() => readFeeds(true));

// ---- 添加和管理 ----

const field = (name, input) => el("label", { className: "field" }, el("span", { textContent: name }), input);
function groupInput(value) {
  const input = el("input", { type: "text", value, placeholder: "不分组", autocomplete: "off" });
  const list = el("datalist", { id: "groups" }, ...[...new Set(doc.feeds.map((f) => f.group).filter(Boolean))].map((g) => el("option", { value: g })));
  input.setAttribute("list", "groups");
  return [input, list];
}
function subscribe(list, group) {
  const fresh = list.filter((x) => !doc.feeds.some((f) => f.url === x.url));
  const before = Date.now() - OLD;
  let added = 0;
  try {
    for (const x of fresh) (change(["add", x.url, x.title || "", x.group ?? group ?? "", before]), added++);
  } catch (e) {
    failed(e);
  }
  readFeeds();
  draw();
  return { added, had: list.length - fresh.length };
}
$("add").onclick = () => addFeed("");
const addFeed = (text) =>
  dialog("添加订阅", (close) => {
    const input = el("input", { type: "text", value: text, placeholder: "网站或订阅地址，如 sspai.com", autocomplete: "off", autocapitalize: "off", spellcheck: false });
    input.setAttribute("aria-label", "网站或订阅地址");
    input.dataset.first = "";
    const [group, groups] = groupInput(view.kind === "group" ? view.name : "");
    const error = el("p", { className: "error", hidden: true });
    const found = el("ul", { hidden: true });
    let offers = null;
    const go = button("添加", () => run(), "primary");
    const finish = (list) => {
      const r = subscribe(list, group.value.trim());
      close();
      if (list.length === 1 && doc.feeds.some((f) => f.url === list[0].url)) choose({ kind: "feed", url: list[0].url });
      toast(r.added ? "已添加" + (r.added > 1 ? ` ${r.added} 个订阅` : "") : "已经订阅过了");
    };
    const run = async () => {
      error.hidden = true;
      if (offers) {
        const list = offers.filter((x) => x.box.checked);
        if (list.length) finish(list.map((x) => ({ url: x.url }))); // 名称用订阅源自己的
        return;
      }
      if (!input.value.trim()) return input.focus();
      go.disabled = true;
      go.textContent = "正在查找…";
      try {
        const list = await call("find", { url: input.value });
        if (list.length === 1) return finish([{ url: list[0].url }]);
        offers = list.map((x, i) => ({ url: x.url, box: el("input", { type: "checkbox", checked: i === 0 }), title: x.title }));
        found.replaceChildren(...offers.map((x) => el("li", {}, el("label", { className: "tick" }, x.box, el("span", {}, x.title, el("small", { textContent: x.url }))))));
        found.hidden = false;
        found.before(hint("这个网站有多个订阅源："));
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
      }
      go.disabled = false;
      go.textContent = "添加";
    };
    input.oninput = () => {
      if (!offers) return;
      offers = null;
      found.hidden = true;
      found.previousElementSibling.remove();
    };
    for (const x of [input, group]) x.onkeydown = (e) => e.key === "Enter" && !e.isComposing && (e.preventDefault(), run());
    return el("div", { className: "body" }, input, field("分组", group), groups, found, error, el("div", { className: "row end" }, button("取消", () => close()), go));
  });

// ---- 发现 ----

const catalog = []; // { name, url, about, perWeek, foreign, full, first, topic }
for (const x of CATALOG) {
  if (typeof x === "string") catalog.topic = x;
  else catalog.push({ topic: catalog.topic, name: x[0], url: x[1], about: x[2], perWeek: x[3], foreign: !!(x[4] & 1), full: !!(x[4] & 2), first: !!(x[4] & 4) });
}
const topics = ["精选", ...new Set(catalog.map((c) => c.topic))];
let topic = topics[0],
  elsewhere = null, // Feedly 的结果：{ words, list } 或 { words, error }，查询中只有 words
  drawnOffers = "";
function pace(n) {
  if (!n) return "";
  return n >= 14 ? `每天约 ${Math.round(n / 7)} 篇` : n >= 1 ? `每周约 ${Math.round(n)} 篇` : n >= 0.25 ? `每月约 ${Math.round(n * 4.3)} 篇` : "很少更新";
}
const words = () => $("words").value.trim();
function matches() {
  const parts = words().toLowerCase().split(/\s+/).filter(Boolean);
  if (!parts.length) return catalog.filter((c) => (topic === topics[0] ? c.first : c.topic === topic));
  return catalog.filter((c) => {
    const text = [c.name, c.about, c.topic, c.url].join(" ").toLowerCase();
    return parts.every((p) => text.includes(p));
  });
}
// 从目录订阅时，名称和分组用目录里的。
function follow(c) {
  const { added } = subscribe([{ url: c.url, title: c.topic ? c.name : "", group: c.topic || "" }]);
  if (added) toast(c.topic ? `已订阅，放在「${c.topic}」分组` : "已订阅");
}
const followed = (c) => doc.feeds.some((f) => f.url === c.url);
const read = (c) => choose({ kind: "feed", url: c.url });
// 一行：点名称在旁边预览，点加号订阅。
function offer(c) {
  const about = [c.subscribers && `${c.subscribers.toLocaleString("zh-CN")} 人订阅`, c.about].filter(Boolean).join(" · ");
  const row = button("", () => pick(c), "pick", "预览 " + c.name);
  row.append(el("b", { textContent: c.name }), el("span", { textContent: about }));
  row.title = about;
  row.setAttribute("aria-current", picked?.url === c.url);
  const had = followed(c);
  const add = button(had ? "✓" : "+", () => (had ? read(c) : follow(c)), had ? "follow had" : "follow", (had ? "查看 " : "订阅 ") + c.name);
  add.title = had ? "已订阅，点击查看" : "订阅";
  return el("li", { dataset: { url: c.url } }, row, add);
}
const offerList = (list) => el("ul", { className: "offers" }, ...list.map(offer));
function drawDiscover() {
  const now = JSON.stringify([words(), topic, picked?.url, elsewhere, doc.feeds.map((f) => f.url)]);
  if (now === drawnOffers) return;
  drawnOffers = now;
  const at = document.activeElement?.closest?.("#picks li") && [document.activeElement.parentElement.dataset.url, document.activeElement.classList.contains("pick") ? ".pick" : ".follow"];
  const top = $("topics").scrollLeft;
  $("topics").hidden = !!words();
  $("topics").replaceChildren(
    ...topics.map((t) => el("label", {}, el("input", { type: "radio", name: "topic", checked: t === topic, onchange: () => ((topic = t), draw(), ($("picks").querySelector(".scroll").scrollTop = 0), $("topics").querySelector(":checked").focus()) }), el("span", { textContent: t }))),
  );
  $("topics").scrollLeft = top;
  const list = matches();
  const part = (name, some) => (some.length ? [el("h3", { textContent: name }), offerList(some)] : []);
  $("offers").replaceChildren(
    ...part(
      "中文",
      list.filter((c) => !c.foreign),
    ),
    ...part(
      "外文",
      list.filter((c) => c.foreign),
    ),
  );
  drawElsewhere(list.length);
  drawPeek();
  if (at) [...$("picks").querySelectorAll("li")].find((li) => li.dataset.url === at[0])?.querySelector(at[1]).focus({ preventScroll: true });
}

// 预览：标题和订阅按钮固定，只有文章列表滚动。
let picked = null,
  drawnPeek = "";
const peeks = new Map(); // 地址 → 读取结果，看过的不再读
function pick(c) {
  picked = c;
  $("app").dataset.peek = "";
  draw();
  if (getComputedStyle($("picks")).display === "none") $("peek").focus();
}
function unpick() {
  delete $("app").dataset.peek;
  [...$("picks").querySelectorAll("li")].find((li) => li.dataset.url === picked?.url)?.querySelector(".pick").focus();
}
function peek(url) {
  if (!peeks.has(url)) {
    const reading = call("peek", { url });
    peeks.set(url, reading);
    reading.catch(() => peeks.delete(url)); // 下次再试
  }
  return peeks.get(url);
}
function drawPeek() {
  const c = picked;
  if (!c) return $("peek").replaceChildren(el("p", { className: "empty", textContent: "选一个订阅源，看看最近的文章" }));
  const had = followed(c);
  const ok = had ? button("已订阅", () => read(c), "", "查看 " + c.name) : button("订阅", () => follow(c), "primary", "订阅 " + c.name);
  if (drawnPeek === c.url) {
    const old = $("peek").querySelector("header > :last-child"),
      focused = old === document.activeElement;
    old.replaceWith(ok);
    return focused && ok.focus();
  }
  drawnPeek = c.url;
  const facts = el("small", { textContent: [pace(c.perWeek), c.full && "有全文"].filter(Boolean).join(" · ") });
  const list = el("div", { className: "scroll", tabIndex: 0 }, hint("正在读取…"));
  list.setAttribute("role", "region");
  list.setAttribute("aria-label", "最近的文章");
  const load = () =>
    peek(c.url).then(
      (r) => {
        facts.textContent = [pace(r.perWeek), r.full ? "有全文" : "只有摘要，要去网站看全文"].filter(Boolean).join(" · ");
        list.replaceChildren(
          el("ul", {}, ...r.items.map((i) => el("li", {}, el("b", { textContent: i.title }), i.time && !i.undated && el("small", { textContent: when(i.time) }), i.summary && i.summary !== i.title && el("p", { textContent: i.summary })))),
        );
      },
      (e) => list.replaceChildren(el("p", { className: "error", textContent: e.message }), button("再试一次", () => (list.replaceChildren(hint("正在读取…")), load()))),
    );
  load();
  $("peek").replaceChildren(el("header", {}, button("‹", unpick, "quiet back", "返回"), el("div", {}, el("h2", { textContent: c.name }), c.about && el("p", { textContent: c.about }), facts), ok), list);
}
function drawElsewhere(found) {
  const text = words();
  if (!text) return $("elsewhere").replaceChildren();
  const site = /^(https?:\/\/)?[^\s/]+\.[^\s/]{2,}(\/\S*)?$/.test(text);
  const mine = elsewhere?.words === text ? elsewhere : null;
  const listed = new Set(matches().map((c) => c.url));
  const more = mine?.list?.filter((c) => !listed.has(c.url));
  $("elsewhere").replaceChildren(
    ...(site ? [el("p", {}, button("添加 " + text, () => addFeed(text), "primary"))] : []),
    ...(!found && !site ? [hint("目录里没有。")] : []),
    ...(mine
      ? mine.error
        ? [el("p", { className: "warn", textContent: mine.error }), button("再试一次", searchElsewhere)]
        : more
          ? [el("h3", { textContent: "Feedly 的结果" }), more.length ? offerList(more) : hint("Feedly 也没有找到。")]
          : [hint("正在 Feedly 查找…")]
      : [el("div", { className: "row" }, button("在 Feedly 搜索", searchElsewhere), el("small", { textContent: "会把搜索的文字发给 Feedly" }))]),
  );
}
async function searchElsewhere() {
  const text = words();
  if (!text) return;
  const mine = (elsewhere = { words: text });
  draw();
  try {
    mine.list = (await call("search", { words: text })).map((x) => ({ name: x.title, url: x.url, about: x.about, perWeek: x.perWeek, subscribers: x.subscribers }));
  } catch (e) {
    mine.error = e.message;
  }
  if (elsewhere === mine) draw();
}
$("words").oninput = () => draw();
$("words").onkeydown = (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  e.preventDefault();
  $("elsewhere").querySelector("button")?.click();
};

$("feed-edit").onclick = () => {
  const f = doc.feeds.find((f) => f.url === view.url);
  if (!f) return;
  dialog("修改订阅", (close) => {
    const title = el("input", { type: "text", value: f.title, placeholder: content.get(f.url)?.title || "", autocomplete: "off" });
    title.dataset.first = "";
    const [group, groups] = groupInput(f.group);
    const ok = () => {
      change(["edit", f.url, title.value.trim(), group.value.trim()]);
      close();
      draw();
    };
    for (const x of [title, group]) x.onkeydown = (e) => e.key === "Enter" && !e.isComposing && (e.preventDefault(), ok());
    let sure = false;
    const remove = button("取消订阅", () => {
      if (!sure) return ((sure = true), (remove.textContent = "确定取消订阅"), remove.classList.add("danger"));
      change(["remove", f.url]);
      close();
      noArticle();
      choose({ kind: "unread" });
    });
    return el(
      "div",
      { className: "body" },
      field("名称", title),
      field("分组", group),
      groups,
      el("p", { className: "hint" }, "地址 ", el("code", { textContent: f.url })),
      el("div", { className: "row" }, remove, el("span", { className: "grow" }), button("取消", () => close()), button("保存", ok, "primary")),
    );
  });
};

$("more").onclick = () =>
  dialog("导入和导出", (close) => {
    const area = el("textarea", { rows: 6, placeholder: "粘贴 OPML 的内容，或选择文件", spellcheck: false });
    area.setAttribute("aria-label", "OPML");
    const file = el("input", { type: "file", accept: ".opml,.xml,text/xml", hidden: true });
    file.onchange = async () => file.files[0] && (area.value = await file.files[0].text());
    const error = el("p", { className: "error", hidden: true });
    const run = () => {
      try {
        const list = readOpml(area.value);
        close();
        const r = subscribe(list);
        toast(`添加了 ${r.added} 个订阅${r.had ? `，${r.had} 个已经有了` : ""}`);
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
      }
    };
    return el(
      "div",
      { className: "body" },
      hint("OPML 是各个 RSS 阅读器通用的订阅列表。"),
      area,
      file,
      error,
      el(
        "div",
        { className: "row" },
        button("选择文件", () => file.click()),
        button("导出全部订阅", () => (doc.feeds.length ? (area.value = writeOpml(doc.feeds, nameOf), copy(area.value)) : toast("还没有订阅", "error"))),
        el("span", { className: "grow" }),
        button("关闭", () => close()),
        button("导入", run, "primary"),
      ),
    );
  });

addEventListener("keydown", (e) => {
  if ($("box").open || e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.("input, textarea, select")) return;
  const list = rows();
  const at = list.findIndex((r) => r.key === current?.key && r.item.id === current?.id);
  const step = { j: 1, k: -1 }[e.key];
  if (step) {
    const next = list[at < 0 ? 0 : at + step];
    if (next) {
      if (at + step >= shown) shown += 100;
      show(next);
      [...$("items").querySelectorAll("button")].find((b) => b.dataset.id === next.key + next.item.id)?.scrollIntoView({ block: "nearest" });
    }
  } else if (e.key === "s" && current) $("article").querySelector("[aria-pressed]")?.click();
  else if (e.key === "o" && current?.row.item.link) visit(current.row.item.link);
  else if (e.key === "Escape" && $("app").dataset.pane === "article") back();
  else if (e.key === "Escape" && "peek" in $("app").dataset) unpick();
  else return;
  e.preventDefault();
});

// ---- 页面 ----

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
for (const n of [document.documentElement, $("space"), $("add")]) moved.observe(n);
new MutationObserver(titleBar).observe(document.documentElement, { attributeFilter: ["style"] });

async function begin() {
  const ready = await anypath.ready;
  local = !!ready.local;
  if (!local && /windows|macos|linux/.test(ready.platform || "")) {
    // 电脑上程序可能还在下载，这时也可以先经别的电脑读。
    if (!(await findSource())) {
      $("unsupported").textContent = "插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。";
      $("unsupported").hidden = false;
      return;
    }
  }
  try {
    const saved = JSON.parse((await anypath.storage.get()) || "{}");
    if (Array.isArray(saved.queue)) queue = saved.queue.filter(Array.isArray);
    await pull();
    if (!shared) ((base = load(saved.doc)), rebuild());
  } catch {
    await pull();
  }
  rebuild();
  anypath.sync.onChange((d) => {
    if (d.revision && d.revision <= revision) return;
    const before = String(doc.feeds.map((f) => f.url));
    take(d);
    soon();
    if (before !== String(doc.feeds.map((f) => f.url))) readFeeds();
  });
  $("app").hidden = false;
  titleBar();
  noArticle();
  if (!doc.feeds.length && !offline) choose({ kind: "discover" });
  if (queue.length) later(0);
  readFeeds();
  draw();
  setInterval(() => !document.hidden && readFeeds(), 5 * 60000);
  let last = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return void flush();
    if (Date.now() - last > 60000) ((last = Date.now()), pull().then(() => readFeeds()));
  });
}
begin();
