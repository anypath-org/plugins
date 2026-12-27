// 时间戳与日期。内部用纳秒（BigInt），显示到原来的精度。
const UNITS = { s: [tr("秒"), 1000000000n], ms: [tr("毫秒"), 1000000n], us: [tr("微秒"), 1000n], ns: [tr("纳秒"), 1n] };
const LIMIT = 8640000000000000n * 1000000n;

// 某一时刻在时区里的年月日时分秒，按 UTC 拼成毫秒，减去原值就是时差。
const formats = new Map();
function offsetOf(ms, zone) {
  if (!formats.has(zone)) formats.set(zone, new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", era: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }));
  const p = Object.fromEntries(formats.get(zone).formatToParts(ms).map((x) => [x.type, x.value]));
  const d = new Date(0);
  d.setUTCFullYear(p.era === "BC" ? 1 - p.year : +p.year, p.month - 1, +p.day);
  d.setUTCHours(+p.hour, +p.minute, +p.second);
  return d.getTime() - Math.floor(ms / 1000) * 1000;
}
// 时区里的“墙上时间”对应的时刻。夏令时跳过的时间顺延。
function fromWall(wall, zone) {
  const first = wall - offsetOf(wall, zone);
  const second = wall - offsetOf(first, zone);
  return offsetOf(second, zone) === wall - second ? second : first;
}

const two = (n) => String(n).padStart(2, "0");
function stamp(ms, offset) {
  const d = new Date(ms + offset);
  const y = d.getUTCFullYear();
  return `${y < 0 ? "-" + String(-y).padStart(4, "0") : String(y).padStart(4, "0")}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}
const zoneText = (offset) => {
  const m = Math.abs(Math.round(offset / 60000));
  return (offset < 0 ? "-" : "+") + two(Math.floor(m / 60)) + ":" + two(m % 60);
};

// 返回 { ns, unit }；unit 是识别出的时间戳单位，日期写法时为空。
function parseTime(text, zone, now = Date.now()) {
  const t = text.trim();
  if (!t) return null;
  if (/^(now|现在)$/i.test(t)) return { ns: BigInt(now) * 1000000n };
  let m = /^([+-]?)(\d+)(?:\.(\d{1,9})\d*)?$/.exec(t.replace(/[,_\s](?=\d)/g, (c) => (/^[\d,_\s.+-]+$/.test(t) && c !== " " ? "" : c)));
  if (m) {
    const n = BigInt(m[2]);
    const unit = n < 100000000000n ? "s" : n < 100000000000000n ? "ms" : n < 100000000000000000n ? "us" : "ns";
    if (m[3] && unit !== "s") throw Error(tr("只有以秒为单位时可以带小数"));
    let ns = n * UNITS[unit][1] + (m[3] ? BigInt(m[3].padEnd(9, "0")) : 0n);
    if (m[1] === "-") ns = -ns;
    if (ns > LIMIT || ns < -LIMIT) throw Error(tr("超出可以表示的时间范围"));
    return { ns, unit };
  }
  m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(\d{1,2})[:时](\d{1,2})分?(?::?(\d{1,2})(?:[.,](\d{1,9}))?秒?)?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i.exec(t);
  if (m) {
    const [y, mo, d, h, mi, s] = m.slice(1, 7).map((x) => Number(x || 0));
    const at = new Date(0);
    at.setUTCFullYear(y, mo - 1, d);
    if (at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) throw Error(tr("没有这个日期或时间"));
    at.setUTCHours(h, mi, s);
    let ms = at.getTime();
    if (!m[8]) ms = fromWall(ms, zone);
    else if (/^[+-]/.test(m[8])) {
      const z = m[8].replace(":", "");
      ms -= (z[0] === "-" ? -1 : 1) * (z.slice(1, 3) * 60 + +z.slice(3)) * 60000;
    }
    return { ns: BigInt(ms) * 1000000n + BigInt((m[7] || "").padEnd(9, "0")) };
  }
  // 其余的写法（如邮件头、HTTP 头）须带字母月份，免得把“12/11/10”一类猜错。
  const ms = /[a-z]{3}/i.test(t) && /\d{4}/.test(t) ? Date.parse(t) : NaN;
  if (Number.isNaN(ms)) throw Error(tr("认不出这个时间，可以写 2026-01-02 15:04:05 或时间戳"));
  return { ns: BigInt(ms) * 1000000n };
}

const floorDiv = (a, b) => (a % b < 0n ? a / b - 1n : a / b);
function describeTime(ns, zone, now = Date.now()) {
  const ms = Number(floorDiv(ns, 1000000n));
  const rest = ns - floorDiv(ns, 1000000000n) * 1000000000n;
  const fraction = rest ? "." + String(rest).padStart(9, "0").replace(/0+$/, "") : "";
  const offset = offsetOf(ms, zone);
  const day = new Date(ms + offset).toLocaleDateString(LOCALE, { weekday: "long", timeZone: "UTC" });
  const local = stamp(ms, offset) + fraction;
  return {
    local: tr("{0}（{1}）", local, day),
    utc: stamp(ms, 0) + fraction,
    iso: local.replace(" ", "T") + (offset ? zoneText(offset) : "Z"),
    zone: zoneText(offset),
    s: String(floorDiv(ns, 1000000000n)),
    ms: String(floorDiv(ns, 1000000n)),
    us: String(floorDiv(ns, 1000n)),
    ns: String(ns),
    relative: relative(ms - now),
  };
}
function relative(diff) {
  const s = Math.round(Math.abs(diff) / 1000);
  if (s < 1) return tr("就是现在");
  const past = diff < 0;
  if (s < 60) return past ? tr("{0} 秒前", s) : tr("{0} 秒后", s);
  if (s < 3600) return ((n) => (past ? tr("{0} 分钟前", n) : tr("{0} 分钟后", n)))(Math.floor(s / 60));
  if (s < 86400) return ((n) => (past ? tr("{0} 小时前", n) : tr("{0} 小时后", n)))(Math.floor(s / 3600));
  if (s < 86400 * 365) return ((n) => (past ? tr("{0} 天前", n) : tr("{0} 天后", n)))(Math.floor(s / 86400));
  const n = Number((s / 86400 / 365.2425).toFixed(1));
  return past ? tr("{0} 年前", n) : tr("{0} 年后", n);
}
if (typeof module !== "undefined") module.exports = { parseTime, describeTime, offsetOf, fromWall, UNITS };
