// 纯函数：整理 models.dev 的数据、比较和估算。main.js 和 test.mjs 使用。

// 主要厂商。owner 是统一编号的前缀，sites 是厂商自己的平台：cn 国内站，
// global 国际站，空为只有一个站。own 用于没有统一编号的条目：同一平台还
// 转售别家模型时，只有符合的才算自家的。
const VENDORS = [
  { id: "openai", name: "OpenAI", owner: "openai", sites: { openai: "" } },
  { id: "anthropic", name: "Anthropic", owner: "anthropic", sites: { anthropic: "" } },
  { id: "google", name: "Google", owner: "google", sites: { google: "" } },
  { id: "deepseek", name: "DeepSeek", owner: "deepseek", sites: { deepseek: "" } },
  { id: "alibaba", name: tr("通义千问"), owner: "alibaba", sites: { "alibaba-cn": "cn", alibaba: "global" }, own: /^(qwen|qwq|qvq|tongyi)/ },
  { id: "zhipu", name: tr("智谱"), owner: "zhipuai", sites: { zhipuai: "cn", zai: "global" } },
  { id: "moonshot", name: "Kimi", owner: "moonshotai", sites: { "moonshotai-cn": "cn", moonshotai: "global" } },
  { id: "bytedance", name: tr("豆包"), owner: "bytedance-seed", sites: { volcengine: "cn" }, own: /^(doubao|seed)/ },
  { id: "minimax", name: "MiniMax", owner: "minimax", sites: { "minimax-cn": "cn", minimax: "global" }, own: /^minimax/ },
  { id: "tencent", name: tr("腾讯混元"), owner: "tencent", sites: { "tencent-tokenhub": "cn" }, own: /^(hy|hunyuan)/ },
  { id: "xai", name: "xAI", owner: "xai", sites: { xai: "" } },
  { id: "meta", name: "Meta", owner: "meta", sites: { meta: "" } },
  { id: "mistral", name: "Mistral", owner: "mistral", sites: { mistral: "" }, own: /^(mistral|magistral|codestral|ministral|devstral|pixtral|open-mi)/ },
  { id: "stepfun", name: tr("阶跃星辰"), owner: "stepfun", sites: { stepfun: "cn", "stepfun-ai": "global" }, own: /^step/ },
  { id: "xiaomi", name: tr("小米"), owner: "xiaomi", sites: { xiaomi: "" } },
];
const siteNames = { cn: tr("国内站"), global: tr("国际站"), "": tr("官方") };
const vendorOf = (id) => VENDORS.find((v) => v.id === id);

const isPlan = (id, name) => /(^|[-\s])plan\b|copilot|subscription/i.test(id + " " + name);
const amount = (n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null);
const tail = (id) => id.split("/").pop().toLowerCase().replace(/@.*$/, "").replaceAll(".", "-");

function priceOf(cost) {
  if (!cost) return null;
  const p = { input: amount(cost.input), output: amount(cost.output), read: amount(cost.cache_read), write: amount(cost.cache_write) };
  // 两个都是 0 多半是没填价格，不当作免费。
  if (p.input === null || p.output === null || !(p.input + p.output > 0)) return null;
  // 0 元的缓存写入是“不另收费”，0 元的读取同样多半是没填。
  if (!p.read) p.read = null;
  if (!p.write) p.write = null;
  return p;
}

// 整理成 { 编号: 模型 }。模型：key、title、vendor（主要厂商的 id 或 ""）、date、
// context、max、images、retired、offers。报价：provider、name、doc、id、site（官方
// 才有，否则 null）、价格、tiers（从小到大）、context、retired。
function arrange(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error(tr("价格数据的格式变了"));
  const found = [];
  for (const [provider, v] of Object.entries(data)) {
    if (!v || typeof v.models !== "object" || isPlan(provider, String(v.name || ""))) continue;
    for (const m of Object.values(v.models || {})) {
      const price = priceOf(m?.cost);
      if (!price || typeof m.id !== "string" || /embed|rerank/i.test(m.id)) continue;
      if (String(m.modalities?.output || "text") !== "text") continue;
      found.push({ provider, v, m, price, vendor: VENDORS.find((x) => provider in x.sites) });
    }
  }
  const same = new Map(); // 没有统一编号的官方条目：简化后的 ID → 编号
  for (const f of found) {
    const canonical = typeof f.m.canonical_model_id === "string" ? f.m.canonical_model_id : "";
    f.key = canonical;
    f.official = !!f.vendor && (canonical ? canonical.startsWith(f.vendor.owner + "/") : !f.vendor.own || f.vendor.own.test(tail(f.m.id)));
    if (!canonical && f.official) same.set(tail(f.m.id), (f.key = f.vendor.owner + "/" + tail(f.m.id)));
  }
  const models = new Map();
  for (const f of found) {
    const { m, v } = f;
    f.key ||= same.get(tail(m.id)) || "other/" + tail(m.id);
    if (!models.has(f.key)) models.set(f.key, { key: f.key, offers: [] });
    const tiers = (Array.isArray(m.cost.tiers) ? m.cost.tiers : [])
      .filter((t) => t?.tier?.type === "context" && t.tier.size > 0 && priceOf(t))
      .map((t) => ({ size: t.tier.size, ...priceOf(t) }))
      .sort((a, b) => a.size - b.size);
    models.get(f.key).offers.push({
      provider: f.provider,
      name: String(v.name || f.provider),
      doc: /^https:\/\//.test(v.doc) ? v.doc : "",
      id: m.id,
      site: f.official ? f.vendor.sites[f.provider] : null,
      ...f.price,
      tiers,
      context: m.limit?.context > 0 ? m.limit.context : 0,
      max: m.limit?.output > 0 ? m.limit.output : 0,
      retired: m.status === "deprecated",
      title: String(m.name || m.id),
      date: /^\d{4}-\d\d/.test(m.release_date) ? m.release_date : "",
      images: !!m.modalities?.input?.includes?.("image"),
    });
  }
  for (const m of models.values()) finish(m);
  return models;
}

const signature = (o) => JSON.stringify([o.provider, o.input, o.output, o.read, o.write, o.tiers]);
function finish(m) {
  const name = tail(m.key);
  // 编号与模型一致的在前，然后是没停用的、ID 短的；同一平台同价的只留第一个。
  const rank = (o) => [tail(o.id) === name ? 0 : 1, o.retired ? 1 : 0, o.id.length];
  m.offers.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[1] - y[1] || x[0] - y[0] || x[2] - y[2];
  });
  const seen = new Set();
  m.offers = m.offers.filter((o) => !seen.has(signature(o)) && seen.add(signature(o)));
  const best = main(m);
  const about = m.offers.find((o) => o.site !== null) || best;
  Object.assign(m, {
    title: about.title.replace(/^[\w.-]+\/(?=\S)/, ""),
    vendor: best.site === null ? "" : VENDORS.find((v) => best.provider in v.sites).id,
    date: about.date,
    context: about.context,
    max: about.max,
    images: about.images,
    retired: m.offers.filter((o) => best.site === null || o.site !== null).every((o) => o.retired),
  });
}

// 列表里显示的那个报价：国内站、国际站，没有官方价时是输入最便宜的。
function main(m) {
  const official = m.offers.filter((o) => o.site !== null);
  if (official.length) return official.find((o) => o.site === "cn") || official[0];
  return m.offers.reduce((a, b) => (b.input < a.input || (b.input === a.input && b.output < a.output) ? b : a));
}
// 每个站点一个官方报价。
const officials = (m) => m.offers.filter((o, i) => o.site !== null && m.offers.findIndex((x) => x.provider === o.provider) === i).sort((a, b) => (a.site === "cn" ? -1 : 0) - (b.site === "cn" ? -1 : 0));

const words = (s) => s.toLowerCase().split(/[\s,，]+/).filter(Boolean);
const plain = (s) => s.toLowerCase().replaceAll(/[\s._-]+/g, "");
function matches(m, query) {
  const v = vendorOf(m.vendor);
  const text = [m.title, m.key, v?.name || "", v?.id || ""].join(" ").toLowerCase();
  return words(query).every((w) => text.includes(w) || plain(text).includes(plain(w) || w));
}

const sorts = {
  date: (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0),
  input: (a, b) => main(a).input - main(b).input,
  output: (a, b) => main(a).output - main(b).output,
};
// 不搜索时只列在售的官方模型；搜索时也找停用的和其他厂商的，排在后面。
function list(models, { query = "", vendor = "", sort = "date" } = {}) {
  const q = query.trim();
  const group = (m) => (m.vendor ? 0 : 2) + (m.retired ? 1 : 0);
  return [...models.values()]
    .filter((m) => (q ? matches(m, q) : m.vendor && !m.retired) && (!vendor || m.vendor === vendor))
    .sort((a, b) => group(a) - group(b) || sorts[sort](a, b) || (a.title < b.title ? -1 : 1));
}

// ---- 估算 ----

const usageOf = (u) => {
  const n = (v, low, high, or) => (Number.isFinite(v) && v >= low && v <= high ? v : or);
  return { input: Math.round(n(u?.input, 0, 1e8, 10000)), output: Math.round(n(u?.output, 0, 1e8, 1000)), hit: n(u?.hit, 0, 100, 0), calls: n(u?.calls, 0, 1e9, 100) };
};
// 每次输入超过某档大小时，整次按那一档计价。
const tierFor = (offer, input) => offer.tiers.findLast((t) => input > t.size) || offer;
// 一次和一个月（30 天）的美元费用；超出上下文时为 null。
function estimate(offer, u) {
  if (offer.context && u.input > offer.context) return null;
  const p = tierFor(offer, u.input);
  const hit = u.input * (u.hit / 100);
  const once = ((u.input - hit) * p.input + hit * (p.read ?? p.input) + u.output * p.output) / 1e6;
  return { once, month: once * u.calls * 30, tier: p.size || 0 };
}
function ranking(models, u) {
  const rows = [], over = [];
  for (const m of models) {
    const cost = estimate(main(m), u);
    if (cost) rows.push({ model: m, ...cost });
    else over.push(m);
  }
  return { rows: rows.sort((a, b) => a.once - b.once), over };
}

// ---- 显示 ----

// 美元照原数显示；人民币是换算的约数，留三位有效数字。
function price(usd, rate) {
  if (usd === null || usd === undefined) return "—";
  if (!rate) return "$" + trim(usd >= 0.1 ? usd.toFixed(3) : usd.toPrecision(3));
  return "¥" + trim(three(usd * rate));
}
const three = (n) => (n >= 100 ? n.toFixed(0) : n > 0 ? Number(n.toPrecision(3)).toFixed(Math.min(8, Math.max(0, 2 - Math.floor(Math.log10(n))))) : "0");
const trim = (s) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);
function total(usd, rate) {
  const n = usd * (rate || 1), sign = rate ? "¥" : "$";
  if (n === 0) return sign + "0";
  if (n < 1) return sign + trim(three(n));
  return sign + n.toLocaleString("en-US", n < 1000 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumFractionDigits: 0 });
}
function tokens(n) {
  if (!n) return "—";
  // 1048576 和 1000000 都叫 100 万。
  if (LANG !== "zh") return n >= 1e6 ? trim((n / (n % 1024 ? 1e6 : 1048576)).toFixed(1)) + "M" : n >= 10000 ? trim((n / 1000).toFixed(1)) + "K" : n.toLocaleString("en-US");
  if (n >= 1e6) return Math.round((n / (n % 1024 ? 1e6 : 1048576)) * 100) + " 万"; // 原文
  return n >= 10000 ? trim((n / 10000).toFixed(1)) + " 万" : n.toLocaleString("en-US"); // 原文
}

// ---- 本机缓存：只留官方报价 ----

const fields = ["provider", "name", "doc", "id", "site", "input", "output", "read", "write", "tiers", "context", "max", "retired", "title", "date", "images"];
function pack(models, limit = 60000) {
  const out = [];
  let size = 2;
  for (const m of list(models)) {
    const text = [m.key, ...officials(m).map((o) => fields.map((f) => o[f]))];
    size += JSON.stringify(text).length + 1;
    if (size > limit) break;
    out.push(text);
  }
  return out;
}
function unpack(packed) {
  const models = new Map();
  if (!Array.isArray(packed)) return models;
  for (const [key, ...offers] of packed) {
    const m = { key, offers: offers.map((o) => Object.fromEntries(fields.map((f, i) => [f, o[i]]))) };
    if (!m.offers.length) continue;
    finish(m);
    models.set(key, m);
  }
  return models;
}

function favorites(value) {
  try {
    const v = JSON.parse(value || "{}").favorites;
    return Array.isArray(v) ? [...new Set(v.filter((k) => typeof k === "string" && k.length <= 200))].slice(0, 200) : [];
  } catch {
    return [];
  }
}

if (typeof module !== "undefined") module.exports = { VENDORS, arrange, main, officials, list, matches, estimate, ranking, usageOf, price, total, tokens, pack, unpack, favorites };
