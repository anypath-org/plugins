// 两步验证器的计算：RFC 4226、6238 的测试向量，与 Node 的哈希对照，链接和导出的
// 解析，合并。运行：node test.mjs
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import "../language.js";

const src = readFileSync(new URL("logic.js", import.meta.url), "utf8");
export const logic = new Function(src + "\nreturn { sha1, sha256, sha512, hmac, base32, unbase32, code, step, left, spaced, account, parse, linkOf, imported, clean, merge, same, listed, found };")();
const L = logic;
const hex = (b) => Buffer.from(b).toString("hex");
for (let n = 0; n < 300; n++) {
  const data = randomBytes(n),
    key = randomBytes(n % 150);
  for (const name of ["sha1", "sha256", "sha512"]) {
    assert.equal(hex(L[name](data)), createHash(name).update(data).digest("hex"), name + n);
    assert.equal(hex(L.hmac(name.toUpperCase(), key, data)), createHmac(name, key).update(data).digest("hex"), "hmac " + name + n);
  }
  if (n) assert.deepEqual(Buffer.from(L.unbase32(L.base32(data))), data);
}
// RFC 4226 附录 D、RFC 6238 附录 B
const seed = (n) => L.base32(Buffer.from("1234567890".repeat(7).slice(0, n)));
const hotp = L.account({ type: "hotp", secret: seed(20), name: "x" });
["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"].forEach((c, i) => assert.equal(L.code(hotp, i), c));
const times = { 59: ["94287082", "46119246", "90693936"], 1111111109: ["07081804", "68084774", "25091201"], 1111111111: ["14050471", "67062674", "99943326"], 1234567890: ["89005924", "91819424", "93441116"], 2000000000: ["69279037", "90698825", "38618901"], 20000000000: ["65353130", "77737706", "47863826"] };
["SHA1", "SHA256", "SHA512"].forEach((algorithm, k) => {
  const item = L.account({ secret: seed([20, 32, 64][k]), name: "x", algorithm, digits: 8 });
  for (const [t, codes] of Object.entries(times)) assert.equal(L.code(item, L.step(item, t * 1000)), codes[k], algorithm + t);
});
assert.equal(L.left({ period: 30 }, 59_000), 1);
assert.deepEqual([L.spaced("123456"), L.spaced("12345678")], ["123 456", "1234 5678"]);

// 链接
const one = (t) => L.parse(t).items[0];
const pick = ({ issuer, name, type, digits, period, algorithm, counter }) => [issuer, name, type, digits, period, algorithm, counter];
assert.deepEqual(pick(one("otpauth://totp/Example:me%40x.org?secret=jbsw y3dp ehpk-3pxp==&issuer=Example")), ["Example", "me@x.org", "totp", 6, 30, "SHA1", 0]);
assert.deepEqual(pick(one("OTPAUTH://hotp/%E5%85%AC%E5%8F%B8%3A%20%E5%BC%A0?secret=JBSWY3DPEHPK3PXP&counter=7&digits=8&algorithm=sha-256")), ["公司", "张", "hotp", 8, 30, "SHA256", 7]);
assert.deepEqual(pick(one("otpauth://totp/me?secret=JBSWY3DPEHPK3PXP&period=60&issuer=A%20B")), ["A B", "me", "totp", 6, 60, "SHA1", 0]);
assert.deepEqual(pick(one("otpauth://totp/100%?secret=JBSWY3DPEHPK3PXP")).slice(0, 2), ["", "100%"]);
const bad = (text, why) => assert.throws(() => L.parse(text), why);
bad("https://example.org", /不是两步验证/);
bad("otpauth://totp/x?secret=JBSW0", /字符/);
bad("otpauth://totp/x", /请填写密钥/);
bad("otpauth://totp/?secret=JBSWY3DP", /网站或账号/);
bad("otpauth://totp/x?secret=JBSWY3DP&digits=5", /位数/);
bad("otpauth://totp/x?secret=JBSWY3DP&period=0", /周期/);
bad("otpauth://totp/x?secret=JBSWY3DP&algorithm=MD5", /算法：MD5/);
bad("otpauth://steam/x?secret=JBSWY3DP", /不支持这种/);
for (const t of ["otpauth://totp/Ex%3Aa:me%2B1?secret=JBSWY3DPEHPK3PXP&digits=8&period=45", "otpauth://hotp/me?secret=JBSWY3DPEHPK3PXP&counter=9"]) assert.deepEqual(one(L.linkOf(one(t))), one(t));

// Google 身份验证器的导出
export function exported(list, { size = 1, index = 0, id = 77 } = {}) {
  const varint = (n) => {
    const out = [];
    for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
    return [...out, n];
  };
  const bytes = (k, b) => [...varint(k * 8 + 2), ...varint(b.length), ...b];
  const number = (k, n) => [...varint(k * 8), ...varint(n)];
  const all = list.flatMap((a) => bytes(1, [...bytes(1, Buffer.from(a.secret)), ...bytes(2, Buffer.from(a.name)), ...bytes(3, Buffer.from(a.issuer ?? "")), ...number(4, a.algorithm ?? 1), ...number(5, a.digits ?? 1), ...number(6, a.type ?? 2), ...(a.counter ? number(7, a.counter) : [])]));
  return "otpauth-migration://offline?data=" + encodeURIComponent(Buffer.from([...all, ...number(2, 1), ...number(3, size), ...number(4, index), ...number(5, id)]).toString("base64"));
}
const list = [
  { secret: "\xfb\xff>12345", name: "GitHub:me", issuer: "GitHub" },
  { secret: "abcdefghij", name: "张三", issuer: "公司", algorithm: 3, digits: 2 },
  { secret: "counter", name: "c", type: 1, counter: 300 },
  { secret: "old", name: "md5", algorithm: 4 },
];
const got = L.parse(exported(list, { size: 3, index: 1 }));
assert.deepEqual(got.items.map(pick), [["GitHub", "me", "totp", 6, 30, "SHA1", 0], ["公司", "张三", "totp", 8, 30, "SHA512", 0], ["", "c", "hotp", 6, 30, "SHA1", 301]]);
assert.deepEqual([got.batch, got.skipped], [{ id: 77, size: 3, index: 1 }, 1]);
// 公开资料里的真实导出样例
const alice = L.parse("otpauth-migration://offline?data=CjEKCkhlbGxvId6tvu8SGEV4YW1wbGU6YWxpY2VAZ29vZ2xlLmNvbRoHRXhhbXBsZTAC").items[0];
assert.deepEqual([alice.secret, ...pick(alice).slice(0, 3)], ["JBSWY3DPEHPK3PXP", "Example", "alice@google.com", "totp"]);
// 没有转义加号
assert.equal(L.parse(decodeURIComponent(exported(list))).items.length, 3);
bad(exported(list).slice(0, 80), /不完整/);
bad(exported([]), /没有可用/);

// 从其他验证器导入：每行一个链接（Chrome 扩展 Authenticator 的 authenticator.txt，CRLF 换行）
const two = "otpauth://totp/GitHub:me%40example.org?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";
const lines = [two, "otpauth://hotp/old?secret=MFRGGZDF&counter=7", "otpauth://totp/?secret=NBSWY3DP", "otpauth://totp/Bad?secret=018", two, "随手写的一行"];
for (const text of [lines.join("\r\n") + "\r\n", "\ufeff" + lines.join("\n")]) {
  const r = L.imported(text);
  assert.deepEqual(r.items.map(pick), [["GitHub", "me@example.org", "totp", 6, 30, "SHA1", 0], ["", "old", "hotp", 6, 30, "SHA1", 7], ["", "未命名", "totp", 6, 30, "SHA1", 0]]);
  assert.deepEqual(r.skipped.map((s) => s.name), ["Bad"]);
}
// 换行丢了也能分开；Google 的导出链接也行
assert.equal(L.imported(two + "otpauth://totp/b?secret=MFRGGZDF").items.length, 2);
const google = L.imported(exported(list));
assert.deepEqual([google.items.length, google.skipped.length], [3, 1]);
// 自己复制出去的文本能原样回来
const mine = [...google.items, ...L.imported(lines.join("\n")).items];
assert.deepEqual(L.imported(mine.map(L.linkOf).join("\n")).items, mine);
// 扩展的 JSON：有 Steam 或暴雪账号时的导出
const raw = (o) => ({ encrypted: false, hash: "h", index: 0, type: "totp", secret: "JBSWY3DPEHPK3PXP", ...o });
const json = (o) => JSON.stringify(o, null, 2).replace(/\n/g, "\r\n");
const fromJson = L.imported(json({ a: raw({ issuer: "GitHub::github.com", account: "me" }), b: raw({ type: "hhex", secret: "48656c6c6f", account: "hex", counter: 3, digits: 8, algorithm: "SHA256" }), c: raw({ type: "steam", issuer: "Steam", account: "玩家" }), d: raw({ secret: "MFRGGZDF", account: "p", period: 60 }) }));
assert.deepEqual(fromJson.items.map(pick), [["GitHub", "me", "totp", 6, 30, "SHA1", 0], ["", "hex", "hotp", 8, 30, "SHA256", 3], ["", "p", "totp", 6, 60, "SHA1", 0]]);
assert.equal(fromJson.items[1].secret, L.base32(Buffer.from("Hello")));
assert.deepEqual(fromJson.skipped.map((s) => s.name), ["Steam 玩家"]);
const refuses = (text, why) => assert.throws(() => L.imported(text), why);
refuses(json({ k: { dataType: "Key", id: "k", salt: "s", hash: "h", version: 3 }, a: { dataType: "EncOTPStorage", keyId: "k", data: "x", index: 0 } }), /是加密的/);
refuses(json({ a: raw({ encrypted: true, secret: "U2FsdGVk" }) }), /是加密的/);
refuses(json({ anypath: "plugin-backup", version: 1 }), /AnyPath 的加密备份/);
refuses(json({ a: 1 }), /认不出/);
refuses("{", /不完整/);
refuses(" \r\n", /空的/);
refuses("JBSWY3DP", /没有 otpauth/);

// 合并：两边结果一致，删除不会复活，次数取大的
const item = (o, rev, by, more = {}) => ({ ...L.account({ secret: "JBSWY3DP", name: "n", ...o }), order: 1, rev, by, ...more });
const of = (...l) => Object.fromEntries(l.map((i) => [i.id, i]));
const x = item({ name: "甲" }, 1, "a"),
  y = item({ name: "乙" }, 1, "b"),
  z = item({ secret: "ABCDEFGH" }, 1, "a");
for (const [p, q, name] of [[x, y, "乙"], [{ ...x, rev: 2 }, y, "甲"]]) {
  const m = L.merge(of(p, z), of(q));
  assert.ok(L.same(m, L.merge(of(q), of(p, z))));
  assert.equal(m[x.id].name, name);
  assert.equal(L.listed(m).length, 2);
}
const gone = { id: x.id, gone: true, rev: 2, by: "a" };
assert.deepEqual(L.listed(L.merge(of(x), of(gone))), []);
assert.ok(!JSON.stringify(L.merge(of(x), of(gone))).includes("JBSW"));
assert.equal(L.listed(L.merge(of(gone), of({ ...x, rev: 3 }))).length, 1);
const h = item({ type: "hotp", counter: 5 }, 1, "a");
assert.equal(L.merge(of(h), of({ ...h, name: "新", rev: 2, counter: 3 }))[h.id].counter, 5);
assert.throws(() => L.clean({ x: { ...x, id: "x" } }), /更新的版本/);
assert.throws(() => L.clean(of({ ...x, algorithm: "SHA3" })), /更新的版本/);
assert.ok(L.found({ issuer: "GitHub", name: "Me" }, "me git") && !L.found({ issuer: "GitHub", name: "Me" }, "x"));
console.log("Authenticator logic passed");
