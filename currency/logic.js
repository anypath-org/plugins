// 换算与搜索，不碰界面，供浏览器和 Node 测试共用。
const DEFAULTS = ["CNY", "USD", "EUR", "JPY", "HKD"];
const MAX_AGE = 6 * 3600 * 1000;

// rates 以同一种货币为基准（1 基准 = rates[代码]）。
function convert(amount, from, to, rates) {
  const a = rates[from],
    b = rates[to];
  if (!(a > 0) || !(b > 0) || !Number.isFinite(amount)) return null;
  return (amount * b) / a;
}
// 接受 1,234.5、１００ 这样的输入，无法识别时返回 null。
function parseAmount(text) {
  const clean = String(text)
    .normalize("NFKC")
    .replace(/[,\s，]/g, "")
    .replace(/。/g, ".");
  if (!/^\d*\.?\d*$/.test(clean) || !/\d/.test(clean)) return null;
  return Number(clean);
}
function format(value) {
  if (value === null) return "—";
  return value.toLocaleString(LOCALE, {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits(value),
  });
}
// 按代码、中文名或国家搜索，代码前缀匹配优先。
function search(query, currencies, exclude) {
  const q = query.trim().toLowerCase();
  const pool = currencies.filter((c) => !exclude.includes(c.code));
  if (!q) return pool;
  const rank = (c) =>
    c.code.toLowerCase().startsWith(q)
      ? 0
      : c.name.toLowerCase().includes(q)
        ? 1
        : c.places.toLowerCase().includes(q) || c.code.toLowerCase().includes(q)
          ? 2
          : 3;
  return pool
    .map((c) => [rank(c), c])
    .filter(([r]) => r < 3)
    .sort((x, y) => x[0] - y[0])
    .map(([, c]) => c);
}
// 把接口返回值整理成 { date, rates }，代码统一大写，丢弃非正数。
function normalize(data) {
  const source = data && typeof data === "object" ? data.rates : null;
  if (!source || typeof source !== "object") return null;
  const rates = {};
  for (const [code, value] of Object.entries(source))
    if (/^[A-Za-z]{3}$/.test(code) && typeof value === "number" && value > 0)
      rates[code.toUpperCase()] = value;
  if (Object.keys(rates).length < 2) return null;
  const date = typeof data.date === "string" ? data.date.slice(0, 10) : "";
  return { date, rates };
}
// 读出保存的状态，损坏或缺字段时回到默认值。
function restore(text, known) {
  let saved = {};
  try {
    saved = JSON.parse(text) || {};
  } catch {}
  const valid = (code) => known.includes(code);
  let list = Array.isArray(saved.list) ? saved.list.filter(valid) : [];
  list = [...new Set(list)];
  if (!list.length) list = DEFAULTS.filter(valid);
  const base = list.includes(saved.base) ? saved.base : list[0];
  // 旧版本可能存下 100.000004 这类换算尾数，按显示精度收拢。
  const typed = typeof saved.amount === "string" ? saved.amount.slice(0, 20) : "100";
  const parsed = parseAmount(typed);
  const amount = parsed === null ? typed : plain(parsed);
  const quote = saved.quote && normalize(saved.quote);
  return {
    list,
    base,
    amount,
    quote: quote || null,
    fetched: quote && typeof saved.fetched === "number" ? saved.fetched : 0,
  };
}
const stale = (fetched, now) => !(now - fetched < MAX_AGE);
// 卡片上的货币符号。优先用带地区的符号（HK$、NT$），过长时退回窄符号或代码。
function symbol(code) {
  const part = (display) => {
    try {
      return new Intl.NumberFormat(LOCALE, {
        style: "currency",
        currency: code,
        currencyDisplay: display,
      })
        .formatToParts(0)
        .find((p) => p.type === "currency").value;
    } catch {
      return code;
    }
  };
  for (const display of ["symbol", "narrowSymbol"]) {
    const s = part(display);
    if (s !== code && s.length <= 3) return s;
  }
  return code;
}
// 每种货币一个固定色相。
function hue(code) {
  let h = 0;
  for (const c of code) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}
// 小数位与 format 一致：大于等于 1 保留两位，更小的数多留几位。
const digits = (value) => {
  const abs = Math.abs(value);
  return abs >= 1 || abs === 0 ? 2 : abs >= 0.01 ? 4 : 6;
};
// 输入框和复制用的数字：不带千分位，去掉多余的 0。
function plain(value) {
  if (value === null || !Number.isFinite(value)) return "";
  return String(Number(value.toFixed(digits(value))));
}
// 按新顺序移动一项，越界时不动。
function move(list, from, to) {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) return list;
  const next = list.slice();
  next.splice(to, 0, next.splice(from, 1)[0]);
  return next;
}

if (typeof module !== "undefined")
  module.exports = { convert, parseAmount, format, search, normalize, restore, stale, symbol, hue, plain, move, DEFAULTS };
