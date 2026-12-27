// 计算部分的测试：正则对照浏览器引擎，摘要对照 Node，二维码用 jsQR 读回。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import "../language.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { parseJson, writeJson, unwrapJson } = require("./json.js");
const { parseTime, describeTime, fromWall } = require("./time.js");
const { CODECS, readJwt, digests } = require("./codec.js");
const { compileRegex, runRegex, replaceAll } = require("./regex.js");
const { qrCode, qrLimit, qrData } = require("./qr.js");

// JSON
const pretty = (t, o) => writeJson(parseJson(t), o);
assert.equal(pretty('{"b":12345678901234567890,"a":[1.0,{"x":"\\u4f60"}],"b":1e400,"e":{},"f":[]}'), '{\n  "b": 12345678901234567890,\n  "a": [\n    1.0,\n    {\n      "x": "\\u4f60"\n    }\n  ],\n  "b": 1e400,\n  "e": {},\n  "f": []\n}');
assert.equal(pretty(' { "b" : 1 , "a" : [ true , null ] } ', { indent: "" }), '{"b":1,"a":[true,null]}');
assert.equal(pretty('{"b":{"d":1,"c":2},"a":0}', { indent: "", sort: true }), '{"a":0,"b":{"c":2,"d":1}}');
const samples = [{ a: [1, -2.5, "x\ny", null, true, { 中: "文😀" }], b: {}, c: [] }, "s", 3, [[[]]], [{ "": 0 }]];
for (const s of samples) for (const ind of ["  ", "    ", "\t", ""]) assert.equal(pretty(JSON.stringify(s), { indent: ind }), JSON.stringify(s, null, ind));
for (const [t, at, why] of [
  ['{\n  "a": 1,\n  "b": 2,\n}', "第 4 行第 1 列", "多了一个逗号"],
  ["[1,2,]", "第 1 行第 6 列", "多了一个逗号"],
  ["{'a':1}", "第 1 行第 2 列", "双引号"],
  ['{"a" 1}', "第 1 行第 6 列", "冒号"],
  ['["a]', "第 1 行第 2 列", "没有结束"],
  ["[01]", "第 1 行第 3 列", "数字"],
  ["[1", "第 1 行第 3 列", "缺少 ]"],
  ["[1] x", "第 1 行第 5 列", "多余"],
  ["[1 // x\n]", "第 1 行第 4 列", "逗号"],
  ["[// x\n1]", "第 1 行第 2 列", "注释"],
  ['["\\q"]', "第 1 行第 3 列", "转义"],
  ["", "第 1 行第 1 列", "不完整"],
]) assert.throws(() => parseJson(t), (e) => e.message.startsWith(at) && e.message.includes(why), t);
for (const t of ["[1,,2]", "nul", "[tru]", "{,}", "+1", ".5", "1.", '"\u0001"', "NaN", "[1 2]", "truex"]) (assert.throws(() => parseJson(t), t), assert.throws(() => JSON.parse(t), t));
assert.equal(writeJson(unwrapJson(parseJson('"{\\"a\\":1}"')), { indent: "" }), '{"a":1}');
assert.equal(unwrapJson(parseJson('"abc"')), null);
assert.throws(() => parseJson("[".repeat(100000)), /嵌套太深/);

// 时间
const at = (t, z = "Asia/Shanghai") => describeTime(parseTime(t, z).ns, z, 0);
for (const [t, unit] of [["1700000000", "s"], ["1700000000000", "ms"], ["1700000000000000", "us"], ["1700000000000000000", "ns"], ["1,700,000,000", "s"]]) {
  assert.equal(parseTime(t, "UTC").unit, unit, t);
  assert.equal(at(t).utc, "2023-11-14 22:13:20");
}
assert.equal(at("1700000000.5").iso, "2023-11-15T06:13:20.5+08:00");
assert.equal(at("1700000000123456789").ns, "1700000000123456789");
assert.equal(at("1700000000123456789").local, "2023-11-15 06:13:20.123456789（星期三）");
assert.equal(at("-1").utc, "1969-12-31 23:59:59");
assert.equal(at("2023-11-15 06:13:20").s, "1700000000");
assert.equal(at("2023/11/15 6:13:20").s, "1700000000");
assert.equal(at("2023年11月15日 6时13分20秒").s, "1700000000");
assert.equal(at("2023-11-14T22:13:20Z").s, "1700000000");
assert.equal(at("2023-11-14T17:13:20.250-0500").ms, "1700000000250");
assert.equal(at("Tue, 14 Nov 2023 22:13:20 GMT").s, "1700000000");
assert.equal(at("2023-11-15").s, String(Date.UTC(2023, 10, 14, 16) / 1000));
assert.equal(at("2024-07-01 12:00", "America/New_York").utc, "2024-07-01 16:00:00");
assert.equal(at("2024-01-01 12:00", "America/New_York").utc, "2024-01-01 17:00:00");
assert.equal(new Date(fromWall(Date.UTC(2024, 2, 10, 2, 30), "America/New_York")).toISOString(), "2024-03-10T07:30:00.000Z"); // 夏令时跳过的时间
for (const t of ["2023-02-30", "12/11/10", "abc", "2023-01-01 25:00", "9".repeat(30), "1700000000000.5"]) assert.throws(() => parseTime(t, "UTC"), t);
assert.equal(parseTime("  ", "UTC"), null);
assert.equal(describeTime(0n, "UTC", 90061000).relative, "1 天前");

// 编码
const texts = ["", "hello", "你好，世界 😀", "a+b/c=d&e?f", "<a href=\"x\">'&amp;'</a>", "行一\n行二\t"];
for (const id of ["base64", "base64url", "url", "unicode", "hex"]) for (const t of texts) assert.equal(CODECS[id].decode(CODECS[id].encode(t).text).text, t, id + t);
for (const t of texts) {
  assert.equal(CODECS.base64.encode(t).text, Buffer.from(t).toString("base64"));
  assert.equal(CODECS.base64url.encode(t).text, Buffer.from(t).toString("base64url"));
}
assert.equal(CODECS.html.encode(texts[4]).text, "&lt;a href=&quot;x&quot;&gt;&#39;&amp;amp;&#39;&lt;/a&gt;");
assert.equal(CODECS.unicode.decode("\\u4f60\\u{1f600}\\x41\\n").text, "你😀A\\n");
assert.match(CODECS.base64.decode("iVBORw0KGgo=").note, /不是文字（共 8 字节）/);
assert.equal(CODECS.base64.decode("iVBORw0KGgo=").text, "89 50 4e 47 0d 0a 1a 0a");
for (const [id, t] of [["base64", "a$b"], ["base64", "abcde"], ["url", "%E4%BD"], ["hex", "abc"], ["hex", "xy"]]) assert.throws(() => CODECS[id].decode(t), id + t);
const jwt = [{ alg: "HS256" }, { sub: "用户" }].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".") + ".sig";
assert.deepEqual(readJwt("Bearer " + jwt), { header: '{"alg":"HS256"}', payload: '{"sub":"用户"}' });
assert.throws(() => readJwt("a.b"), /三段/);
for (const t of [...texts, ..."55 56 57 63 64 65 111 112 113 119 120 128 1000".split(" ").map((n) => "a".repeat(n)), "中".repeat(3000)])
  for (const [name, value] of Object.entries(digests(t))) assert.equal(value, createHash(name.replace("-", "")).update(t).digest("hex"), name + t.length);

// 正则：逐条与引擎对照
const compare = (source, flags, text) => {
  const re = compileRegex(source, flags);
  const got = runRegex(re, text);
  assert.equal(got.stopped, false, source);
  const want = [...text.matchAll(new RegExp(source, flags + "gd"))].map((m) => ({ index: m.index, text: m[0], groups: m.slice(1).map((g, i) => (g === undefined ? null : { index: m.indices[i + 1][0], text: g })) }));
  assert.deepEqual(got.found, want, `/${source}/${flags} ${JSON.stringify(text)}`);
  for (const r of ["[$&]", "$1-$2$$", "$`|$'", "$<n>", "$10$01$0"]) assert.equal(replaceAll(re, text, got.found, r), text.replace(new RegExp(source, flags + "g"), r), source + " " + r);
};
const subjects = ["", "abc", "aaa bbb aab", "2026-01-02 and 1999-12-31", "foo.bar+baz@example.com, x@y.cn", "中文 text 😀😀 mixed\nline two\r\nline", "aAbBcC AbAb", "((a)(b))", "\u2028x", "xyzzyx xyzzy", "\ud800a\udc00", "{1,2} [z] \\d", "ſK s k", "aaaaaaaaab"];
const patterns = ["a", "a*", "a+?", "(a+)(b*)", "(a|ab)(c|bcd)?", "\\d{4}-(\\d\\d)-(\\d\\d)", "(?<n>\\w+)@(\\w+\\.\\w+)", "\\b\\w", "\\B.", "^.*$", "^", "$", "(?=(a+))a*b", "(?!a).", "(?<=a)b", "(?<!a)b", "(?<=(\\w)(\\w))\\b", "(a)|(b)", "((a)|b)*", "(z)((a+)?(b+)?(c))*", "(?:a|b){2,3}", "(?:a|b){2,3}?", "(a*)*", "(?:a*?)*b", "(a?)*?b", "(.)\\1", "(\\w)(\\w)\\2\\1", "[^a-c]+", "[\\s\\S]", "[^]", "[]", "x{0}", "a{2}", "\\x61\\u0062", "(?:)", "(a(b)?)+", "(?:(a)|b)*?c", "\\.|\\+", "(?<=\\1(a))b", ".*?b", "(?=.*b)a", "(?<=^|\\s)\\S", "[\\u4e00-\\u9fa5]+", "\\w+(?=\\s)", "(a{1,2}){2}", "(?:(?=(\\w))\\w){2}", "[\\b]|[\\]]", "s", "k", "(?<n>a)\\k<n>"];
const legacy = ["\\1(a)", "(?=a)*b", "{", "a{,2}", "]", "\\8", "\\101", "\\c", "x{1", "\\k", "\\-"];
const unicode = ["\\p{Script=Han}+", "\\P{L}", "\\u{1f600}", "\\ud83d\\ude00", ".", "😀+", "[😀-😂]", "\\p{Lu}", "(?<=😀)."];
for (const s of subjects) {
  for (const p of patterns) for (const f of ["", "i", "m", "s", "u", "ims", "iu"]) if (!(f.includes("u") && p === "(?=a)*b")) compare(p, f, s);
  for (const p of legacy) for (const f of ["", "i"]) compare(p, f, s);
  for (const p of unicode) for (const f of ["u", "iu"]) compare(p, f, s);
  for (const p of [".", "😀", "[😀]"]) compare(p, "", s);
}
// 随机拼出的表达式
let seed = 7;
const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
const make = (d) => {
  const r = rnd(d > 0 ? 11 : 4);
  if (r < 3) return "abc"[r];
  if (r === 3) return [".", "[ab]", "[^a]", "\\b", "\\w"][rnd(5)];
  if (r < 6) return make(d - 1) + make(d - 1);
  if (r === 6) return `(?:${make(d - 1)}|${make(d - 1)})`;
  if (r === 7) return `(${make(d - 1)})`;
  if (r === 8) return ["(?=", "(?!", "(?<=", "(?<!"][rnd(4)] + make(d - 1) + ")";
  return `(?:${make(d - 1)})` + ["*", "+", "?", "*?", "+?", "??", "{2}", "{1,2}", "{0,2}?"][rnd(9)];
};
for (let n = 0; n < 6000; n++) compare(make(4), ["", "i", "m"][rnd(3)], Array.from({ length: rnd(9) }, () => "abcA\n"[rnd(5)]).join(""));
// 停得下来
for (const [p, t] of [["^(a+)+$", "a".repeat(40) + "b"], ["(x+x+)+y", "x".repeat(60)], ["(.*)*c", "a".repeat(50)], ["(a|a)*b", "a".repeat(50)]]) {
  const start = Date.now();
  assert.equal(runRegex(compileRegex(p, ""), t).stopped, true, p);
  assert.ok(Date.now() - start < 1600, p);
}
// 大段文字不会撑爆调用栈，也不算太慢
assert.equal(runRegex(compileRegex("(?:a|b)*", ""), "ab".repeat(50000)).found[0].text.length, 100000);
assert.equal(runRegex(compileRegex("\\w+", ""), "word ".repeat(40000), { most: 1e9 }).found.length, 40000);
assert.throws(() => compileRegex("(", ""), SyntaxError);
assert.throws(() => compileRegex("(?i:a)", ""));

// 二维码
const jsqr = join(resolve(process.env.ANYPATH || process.cwd()), "web/node_modules/jsqr");
assert.ok(existsSync(jsqr), "在主仓库根目录运行");
const jsQR = require(jsqr);
const readBack = (grid) => {
  const scale = 3,
    n = (grid.length + 8) * scale;
  const px = new Uint8ClampedArray(n * n * 4).fill(255);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (grid[Math.floor(y / scale) - 4]?.[Math.floor(x / scale) - 4]) px.fill(0, (y * n + x) * 4, (y * n + x) * 4 + 3);
  return jsQR(px, n, n);
};
for (const level of "LMQH")
  for (const t of ["a", "https://anypath.org/", "你好，二维码 😀", "x".repeat(100), "中文".repeat(60), "z".repeat(700)]) {
    const r = readBack(qrCode(t, level));
    assert.equal(r && Buffer.from(r.binaryData).toString(), t, level + t.length);
  }
// 每个版本都能识别，刚好放满也行
for (let v = 1; v <= 40; v++) {
  const level = "LMQH"[v % 4];
  const n = qrData(v, level) - (v < 10 ? 2 : 3); // 刚好放满
  assert.equal(readBack(qrCode("q".repeat(n), level))?.version, v);
}
assert.equal(qrCode("q".repeat(qrLimit("L")), "L").length, 177);
assert.equal(qrLimit("L"), 2953);
assert.throws(() => qrCode("q".repeat(2954), "L"), /最多 2953 字节/);
console.log("通过");
