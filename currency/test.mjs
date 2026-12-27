import assert from "node:assert/strict";
import { createRequire } from "node:module";
import "../language.js";
const require = createRequire(import.meta.url);
const { CURRENCIES } = require("./currencies.js");
const { convert, parseAmount, format, search, normalize, restore, stale, symbol, hue, plain, move } =
  require("./logic.js");

const rates = { USD: 1, CNY: 7, JPY: 150, EUR: 0.9 };
assert.equal(convert(100, "CNY", "USD", rates), 100 / 7);
assert.equal(convert(100, "USD", "JPY", rates), 15000);
assert.equal(convert(100, "CNY", "CNY", rates), 100);
assert.equal(convert(100, "CNY", "XXX", rates), null);
assert.equal(convert(NaN, "CNY", "USD", rates), null);

assert.equal(parseAmount("1,234.5"), 1234.5);
assert.equal(parseAmount("１００"), 100);
assert.equal(parseAmount(".5"), 0.5);
assert.equal(parseAmount(""), null);
assert.equal(parseAmount("."), null);
assert.equal(parseAmount("1e3"), null);
assert.equal(parseAmount("-5"), null);

assert.equal(format(1234.567), "1,234.57");
assert.equal(format(100), "100.00");
assert.equal(format(0.01234567), "0.0123");
assert.equal(format(0.9), "0.90");
assert.equal(format(0.000123456), "0.000123");
assert.equal(format(null), "—");

const codes = (list) => list.map((c) => c.code);
assert.deepEqual(codes(search("泰", CURRENCIES, [])), ["THB"]);
assert.equal(codes(search("usd", CURRENCIES, []))[0], "USD");
assert.deepEqual(codes(search("日本", CURRENCIES, [])), ["JPY"]);
assert(!codes(search("", CURRENCIES, ["CNY"])).includes("CNY"));
assert.deepEqual(search("不存在", CURRENCIES, []), []);
// 代码唯一，且都是三个大写字母。
assert.equal(new Set(codes(CURRENCIES)).size, CURRENCIES.length);
assert(CURRENCIES.every((c) => /^[A-Z]{3}$/.test(c.code) && c.name && c.places));

assert.deepEqual(normalize({ date: "2026-12-14T00:00", rates: { usd: 1, CNY: 7, BAD: -1, x: 2 } }), {
  date: "2026-12-14",
  rates: { USD: 1, CNY: 7 },
});
assert.equal(normalize({ rates: { USD: 1 } }), null);
assert.equal(normalize("<html>"), null);

const known = codes(CURRENCIES);
const fresh = restore("", known);
assert.deepEqual(fresh.list, ["CNY", "USD", "EUR", "JPY", "HKD"]);
assert.equal(fresh.base, "CNY");
assert.equal(fresh.amount, "100");
assert.equal(fresh.quote, null);
const kept = restore(
  JSON.stringify({ list: ["USD", "THB", "THB", "???"], base: "THB", amount: "5", quote: { date: "2026-12-14", rates }, fetched: 5 }),
  known,
);
assert.deepEqual(kept.list, ["USD", "THB"]);
assert.equal(kept.base, "THB");
assert.equal(kept.fetched, 5);
assert.equal(restore("{broken", known).base, "CNY");
assert.equal(restore(JSON.stringify({ amount: "100.000004" }), known).amount, "100");
assert.equal(restore(JSON.stringify({ amount: "1,234.5" }), known).amount, "1234.5");
assert.equal(restore(JSON.stringify({ amount: "abc" }), known).amount, "abc");
assert.equal(restore(JSON.stringify({ list: ["USD"], base: "CNY" }), known).base, "USD");

assert.equal(stale(0, 1e12), true);
assert.equal(stale(1e12 - 1000, 1e12), false);
assert.equal(stale(1e12 - 7 * 3600 * 1000, 1e12), true);
assert.equal(symbol("USD"), "US$");
assert.equal(symbol("CNY"), "¥");
assert.equal(symbol("JPY"), "JP¥");
assert.equal(symbol("HKD"), "HK$");
assert.equal(symbol("EUR"), "€");
assert.equal(symbol("THB"), "฿");
for (const c of CURRENCIES) assert(symbol(c.code).length <= 3, c.code);
// 国旗：每种货币一面，没有对应国旗的（非洲法郎）和新台币用符号。
const { FLAGS } = require("./flags.js");
for (const c of CURRENCIES)
  if (["XOF", "XAF", "TWD"].includes(c.code)) assert(!FLAGS[c.code], c.code);
  else assert.match(FLAGS[c.code] ?? "", /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, c.code);
assert.deepEqual(Object.keys(FLAGS).sort(), CURRENCIES.map((c) => c.code).filter((c) => FLAGS[c]).sort());
assert(!/<script|on\w+=|href=/i.test(Object.values(FLAGS).join("")), "flags are plain drawings");
assert.equal(hue("USD"), hue("USD"));
assert(hue("USD") >= 0 && hue("USD") < 360);
assert.equal(plain(14.285714285), "14.29");
assert.equal(plain(100.0000004), "100");
assert.equal(plain(0.0123456), "0.0123");
assert.equal(plain(2419.2), "2419.2");
assert.deepEqual(move(["A", "B", "C"], 0, 2), ["B", "C", "A"]);
assert.deepEqual(move(["A", "B", "C"], 2, 0), ["C", "A", "B"]);
assert.deepEqual(move(["A", "B"], 0, 5), ["A", "B"]);
assert.equal(plain(100), "100");
assert.equal(plain(null), "");
console.log("currency logic ok");
