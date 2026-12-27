// 同步数据：订阅、已读和收藏。空间上只有一段 64 KB 的文字，所以已读写得很短。
//
// 存储格式 { v: 1, o, f: [{ u, t, g }], r: { 键: [b, i, x] }, s: [...] }
//   键：订阅地址的 7 个字符；b：此时间（毫秒）及之前都已读；
//   i：之后单独读过的，每篇 10 个字符（文章标识 7 个 + 日期 3 个）；
//   x：之前但标回未读的，每篇 7 个字符；o：这一天及之前的一律已读。
const LIMIT = 60000; // 宿主最多 65,536，留出余量
const MAX_FEEDS = 200,
  MAX_STARS = 100;
const DAY = 86400000,
  START = Date.UTC(2020, 0, 1);
const dayOf = (ms) => Math.max(0, Math.min(46655, Math.floor((ms - START) / DAY)));
const day3 = (n) => n.toString(36).padStart(3, "0");

function keyOf(url) {
  let a = 0xdeadbeef,
    b = 0x41c6ce57;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return ((4294967296 * (2097151 & b) + (a >>> 0)) % 78364164096).toString(36).padStart(7, "0");
}

const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

// 读出来的内容可能来自别的版本或被改坏，逐项检查。
function load(text) {
  let raw = {};
  try {
    raw = JSON.parse(text || "{}") || {};
  } catch {}
  const doc = { floor: num(raw.o), feeds: [], read: new Map(), stars: [] };
  const seen = new Set();
  for (const f of Array.isArray(raw.f) ? raw.f : []) {
    const url = str(f?.u, 1000);
    if (!/^https?:\/\//.test(url) || seen.has(url) || doc.feeds.length >= MAX_FEEDS) continue;
    seen.add(url);
    doc.feeds.push({ url, key: keyOf(url), title: str(f.t, 100), group: str(f.g, 40) });
  }
  for (const f of doc.feeds) {
    const r = Array.isArray(raw.r?.[f.key]) ? raw.r[f.key] : [];
    const state = { before: num(r[0]), ids: new Map(), unread: new Set() };
    for (const p of str(r[1], 1e6).match(/[0-9a-z]{10}/g) || []) state.ids.set(p.slice(0, 7), parseInt(p.slice(7), 36));
    for (const p of str(r[2], 1e6).match(/[0-9a-z]{7}/g) || []) state.unread.add(p);
    doc.read.set(f.key, state);
  }
  for (const s of Array.isArray(raw.s) ? raw.s : []) {
    if (!/^[0-9a-z]{7}$/.test(s?.i) || !/^[0-9a-z]{7}$/.test(s?.k) || doc.stars.length >= MAX_STARS) continue;
    doc.stars.push({ key: s.k, id: s.i, title: str(s.t, 120), link: /^https?:\/\//.test(s.l) ? str(s.l, 500) : "", feed: str(s.f, 60), url: /^https?:\/\//.test(s.u) ? str(s.u, 1000) : "", time: num(s.d) });
  }
  return doc;
}

function write(doc) {
  const out = { v: 1, o: doc.floor || undefined, f: doc.feeds.map((f) => ({ u: f.url, t: f.title || undefined, g: f.group || undefined })), r: {}, s: doc.stars.map((s) => ({ k: s.key, i: s.id, t: s.title, l: s.link || undefined, f: s.feed || undefined, u: s.url || undefined, d: s.time || undefined })) };
  for (const [key, r] of doc.read) if (r.before || r.ids.size || r.unread.size) out.r[key] = [r.before, [...r.ids].map(([id, d]) => id + day3(d)).join(""), [...r.unread].join("")];
  return JSON.stringify(out);
}

// 写成文字；放不下时把最早读过的一批并入总的截止日期。订阅本身太多则报错。
function save(doc) {
  let text = write(doc);
  while (text.length > LIMIT) {
    const days = [...doc.read.values()].flatMap((r) => [...r.ids.values()]).sort((a, b) => a - b);
    if (!days.length) {
      const marks = [...doc.read.values()].filter((r) => r.unread.size);
      if (!marks.length) throw Object.assign(Error(tr("订阅和收藏太多，同步空间放不下，请先删掉一些")), { full: true });
      for (const r of marks) r.unread.clear();
    } else {
      doc.floor = Math.max(doc.floor, days[Math.floor(days.length / 4)]);
      for (const r of doc.read.values()) for (const [id, d] of r.ids) if (d <= doc.floor) r.ids.delete(id);
    }
    text = write(doc);
  }
  return text;
}

function isRead(doc, key, item) {
  const r = doc.read.get(key);
  if (!r) return true;
  if (r.unread.has(item.id)) return false;
  return r.ids.has(item.id) || item.time <= r.before || dayOf(item.time) <= doc.floor;
}

// 每次修改都是一个可以重做的操作：先用在本机，再对空间上的最新内容做一遍。
const OPS = {
  add(doc, url, title, group, before) {
    const old = doc.feeds.find((f) => f.url === url);
    if (old) return;
    if (doc.feeds.length >= MAX_FEEDS) throw Error(tr("最多 {0} 个订阅", MAX_FEEDS));
    const key = keyOf(url);
    doc.feeds.push({ url, key, title: str(title, 100), group: str(group, 40) });
    doc.read.set(key, { before, ids: new Map(), unread: new Set() });
  },
  remove(doc, url) {
    doc.feeds = doc.feeds.filter((f) => f.url !== url);
    doc.read.delete(keyOf(url));
  },
  edit(doc, url, title, group) {
    const f = doc.feeds.find((f) => f.url === url);
    if (f) ((f.title = str(title, 100)), (f.group = str(group, 40)));
  },
  // items：[[标识, 时间], …]
  read(doc, key, items) {
    const r = doc.read.get(key);
    if (!r) return;
    for (const [id, time] of items) {
      r.unread.delete(id);
      if (!isRead(doc, key, { id, time })) r.ids.set(id, dayOf(time));
    }
  },
  unread(doc, key, id, time) {
    const r = doc.read.get(key);
    if (!r) return;
    r.ids.delete(id);
    if (isRead(doc, key, { id, time })) r.unread.add(id);
  },
  // 到 before 为止全部已读；没有日期的文章在各台电脑上时间不同，另外记下。
  all(doc, key, before, undated) {
    const r = doc.read.get(key);
    if (!r) return;
    r.before = Math.max(r.before, before);
    r.unread.clear();
    const last = dayOf(r.before);
    for (const [id, d] of r.ids) if (d < last) r.ids.delete(id);
    for (const id of undated) r.ids.set(id, last);
  },
  star(doc, star) {
    if (doc.stars.some((s) => s.id === star.id && s.key === star.key)) return;
    if (doc.stars.length >= MAX_STARS) throw Error(tr("最多收藏 {0} 篇", MAX_STARS));
    doc.stars.unshift({ ...star, title: str(star.title, 120), feed: str(star.feed, 60) });
  },
  unstar(doc, key, id) {
    doc.stars = doc.stars.filter((s) => s.id !== id || s.key !== key);
  },
};
function apply(doc, [name, ...args]) {
  if (Object.hasOwn(OPS, name)) OPS[name](doc, ...args);
}

// OPML：分组是外层的 outline。
function writeOpml(feeds, titleOf) {
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const row = (f, pad) => `${pad}<outline type="rss" text="${esc(titleOf(f))}" title="${esc(titleOf(f))}" xmlUrl="${esc(f.url)}"/>\n`;
  let body = "";
  for (const f of feeds) if (!f.group) body += row(f, "    ");
  for (const g of new Set(feeds.map((f) => f.group).filter(Boolean))) body += `    <outline text="${esc(g)}" title="${esc(g)}">\n${feeds.filter((f) => f.group === g).map((f) => row(f, "      ")).join("")}    </outline>\n`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>AnyPath RSS</title></head>\n  <body>\n${body}  </body>\n</opml>\n`;
}
function readOpml(text) {
  const doc = new DOMParser().parseFromString(text.trim(), "text/xml");
  if (doc.querySelector("parsererror") || !doc.querySelector("opml, outline")) throw Error(tr("这不是 OPML 文件"));
  const out = [];
  for (const o of doc.querySelectorAll("outline")) {
    const url = (o.getAttribute("xmlUrl") || o.getAttribute("xmlurl") || "").trim();
    if (!/^https?:\/\//i.test(url)) continue;
    let clean;
    try {
      clean = new URL(url).href;
    } catch {
      continue;
    }
    const up = o.parentElement?.localName === "outline" ? o.parentElement : null;
    out.push({ url: clean, title: o.getAttribute("title") || o.getAttribute("text") || "", group: up ? up.getAttribute("title") || up.getAttribute("text") || "" : "" });
  }
  if (!out.length) throw Error(tr("文件里没有订阅"));
  return out;
}
if (typeof module !== "undefined") module.exports = { load, save, write, apply, isRead, keyOf, dayOf, writeOpml, readOpml, LIMIT };
