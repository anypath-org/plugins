// 两步验证器的计算部分：哈希、验证码、链接和导出二维码的解析、合并。都是纯函数。
// 沙箱页面里不一定有 crypto.subtle，所以自带 SHA-1、SHA-256、SHA-512。

const rol = (x, n) => (x << n) | (x >>> (32 - n));
// 补位：0x80、若干 0、末尾为以位计的长度。
function padded(bytes, block) {
  const size = Math.ceil((bytes.length + 1 + block / 8) / block) * block;
  const out = new Uint8Array(size);
  out.set(bytes);
  out[bytes.length] = 0x80;
  new DataView(out.buffer).setUint32(size - 4, bytes.length * 8);
  return new DataView(out.buffer);
}
function sha1(bytes) {
  const d = padded(bytes, 64);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const w = new Int32Array(80);
  for (let at = 0; at < d.byteLength; at += 64) {
    for (let i = 0; i < 80; i++) w[i] = i < 16 ? d.getInt32(at + i * 4) : rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, e, f] = h;
    for (let i = 0; i < 80; i++) {
      const [g, k] = i < 20 ? [(b & c) | (~b & e), 0x5a827999] : i < 40 ? [b ^ c ^ e, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & e) | (c & e), 0x8f1bbcdc] : [b ^ c ^ e, 0xca62c1d6];
      const t = (rol(a, 5) + g + f + k + w[i]) | 0;
      [f, e, c, b, a] = [e, c, rol(b, 30), a, t];
    }
    [a, b, c, e, f].forEach((v, i) => (h[i] = (h[i] + v) | 0));
  }
  const out = new DataView(new ArrayBuffer(20));
  h.forEach((v, i) => out.setInt32(i * 4, v));
  return new Uint8Array(out.buffer);
}
// SHA-2 的常数是前若干个素数的立方根和平方根的小数部分，这里直接算出 64 位。
const primes = [];
for (let n = 2; primes.length < 80; n++) if (primes.every((p) => n % p)) primes.push(n);
function fraction(p, power) {
  // floor(p^(1/power) * 2^64) 的低 64 位，用整数二分求得。
  const target = BigInt(p) << BigInt(64 * power);
  let low = 0n,
    high = 1n << 70n;
  while (high - low > 1n) {
    const mid = (low + high) >> 1n;
    mid ** BigInt(power) <= target ? (low = mid) : (high = mid);
  }
  return BigInt.asUintN(64, low);
}
const K = primes.map((p) => fraction(p, 3));
const H = primes.slice(0, 8).map((p) => fraction(p, 2));
const K32 = K.map((k) => Number(k >> 32n) | 0);
function sha256(bytes) {
  const d = padded(bytes, 64);
  const h = H.map((x) => Number(x >> 32n) | 0);
  const w = new Int32Array(64);
  for (let at = 0; at < d.byteLength; at += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w[i] = d.getInt32(at + i * 4);
        continue;
      }
      const x = w[i - 15],
        y = w[i - 2];
      w[i] = (w[i - 16] + (rol(x, 25) ^ rol(x, 14) ^ (x >>> 3)) + w[i - 7] + (rol(y, 15) ^ rol(y, 13) ^ (y >>> 10))) | 0;
    }
    let [a, b, c, e, f, g, i, j] = h;
    for (let n = 0; n < 64; n++) {
      const t = (j + (rol(f, 26) ^ rol(f, 21) ^ rol(f, 7)) + ((f & g) ^ (~f & i)) + K32[n] + w[n]) | 0;
      const u = ((rol(a, 30) ^ rol(a, 19) ^ rol(a, 10)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [j, i, g, f, e, c, b, a] = [i, g, f, (e + t) | 0, c, b, a, (t + u) | 0];
    }
    [a, b, c, e, f, g, i, j].forEach((v, n) => (h[n] = (h[n] + v) | 0));
  }
  const out = new DataView(new ArrayBuffer(32));
  h.forEach((v, i) => out.setInt32(i * 4, v));
  return new Uint8Array(out.buffer);
}
function sha512(bytes) {
  const d = padded(bytes, 128);
  const u = (x) => BigInt.asUintN(64, x);
  const r = (x, n) => u((x >> n) | (x << (64n - n)));
  const h = [...H];
  const w = [];
  for (let at = 0; at < d.byteLength; at += 128) {
    for (let i = 0; i < 80; i++)
      w[i] = i < 16 ? d.getBigUint64(at + i * 8) : u(w[i - 16] + (r(w[i - 15], 1n) ^ r(w[i - 15], 8n) ^ (w[i - 15] >> 7n)) + w[i - 7] + (r(w[i - 2], 19n) ^ r(w[i - 2], 61n) ^ (w[i - 2] >> 6n)));
    let [a, b, c, e, f, g, i, j] = h;
    for (let n = 0; n < 80; n++) {
      const t = u(j + (r(f, 14n) ^ r(f, 18n) ^ r(f, 41n)) + ((f & g) ^ (u(~f) & i)) + K[n] + w[n]);
      const v = u((r(a, 28n) ^ r(a, 34n) ^ r(a, 39n)) + ((a & b) ^ (a & c) ^ (b & c)));
      [j, i, g, f, e, c, b, a] = [i, g, f, u(e + t), c, b, a, u(t + v)];
    }
    [a, b, c, e, f, g, i, j].forEach((v, n) => (h[n] = u(h[n] + v)));
  }
  const out = new DataView(new ArrayBuffer(64));
  h.forEach((v, i) => out.setBigUint64(i * 8, v));
  return new Uint8Array(out.buffer);
}
const hashes = { SHA1: [sha1, 64], SHA256: [sha256, 64], SHA512: [sha512, 128] };
function hmac(name, key, message) {
  const [hash, block] = hashes[name];
  const k = new Uint8Array(block);
  k.set(key.length > block ? hash(key) : key);
  const join = (a, b) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  return hash(
    join(
      k.map((b) => b ^ 0x5c),
      hash(
        join(
          k.map((b) => b ^ 0x36),
          message,
        ),
      ),
    ),
  );
}

// ---- 验证码 ----

const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const tidy = (text) => text.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
function unbase32(text) {
  const out = [];
  let bits = 0,
    value = 0;
  for (const c of tidy(text)) {
    const i = letters.indexOf(c);
    if (i < 0) throw Error(tr("密钥里有不该出现的字符，应只有字母 A–Z 和数字 2–7"));
    value = ((value << 5) | i) & 0xffff;
    if ((bits += 5) >= 8) out.push((value >> (bits -= 8)) & 255);
  }
  if (!out.length) throw Error(tr("请填写密钥"));
  return Uint8Array.from(out);
}
function base32(bytes) {
  let out = "",
    bits = 0,
    value = 0;
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) out += letters[(value >> (bits -= 5)) & 31];
  }
  return bits ? out + letters[(value << (5 - bits)) & 31] : out;
}
function code(item, counter) {
  const message = new DataView(new ArrayBuffer(8));
  message.setUint32(0, Math.floor(counter / 2 ** 32));
  message.setUint32(4, counter % 2 ** 32);
  const mac = hmac(item.algorithm, unbase32(item.secret), new Uint8Array(message.buffer));
  const at = mac[mac.length - 1] & 15;
  const n = new DataView(mac.buffer).getUint32(at) & 0x7fffffff;
  return String(n % 10 ** item.digits).padStart(item.digits, "0");
}
const step = (item, now) => Math.floor(now / 1000 / item.period);
const left = (item, now) => item.period - ((now / 1000) % item.period);
const spaced = (c) => (c.length === 6 ? c.slice(0, 3) + " " + c.slice(3) : c.slice(0, 4) + " " + c.slice(4));

// ---- 账号 ----

const short = (s) => [...String(s ?? "").replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, "").trim()].slice(0, 100).join("");
const whole = (v, low, high) => Number.isSafeInteger(v) && v >= low && v <= high;
// 类型和密钥相同就是同一个账号，两台设备各自添加的也会合在一起。
const idOf = (type, secret) =>
  Array.from(sha256(new TextEncoder().encode(type + " " + secret)).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
// 填写或导入的内容变成账号，不对时说明原因。
function account({ type = "totp", secret, issuer, name, algorithm = "SHA1", digits = 6, period = 30, counter = 0 }) {
  if (type !== "totp" && type !== "hotp") throw Error(tr("不支持这种验证码"));
  secret = base32(unbase32(String(secret ?? "")));
  algorithm = String(algorithm).toUpperCase().replace("-", "");
  if (!Object.hasOwn(hashes, algorithm)) throw Error(tr("不支持的算法：{0}", short(algorithm)));
  if (!whole(digits, 6, 8)) throw Error(tr("验证码位数应为 6 到 8"));
  if (!whole(period, 1, 300)) throw Error(tr("更换周期应为 1 到 300 秒"));
  if (!whole(counter, 0, Number.MAX_SAFE_INTEGER - 1)) throw Error(tr("计数无效"));
  issuer = short(issuer);
  name = short(name);
  if (!issuer && !name) throw Error(tr("请填写网站或账号名"));
  return { id: idOf(type, secret), type, secret, issuer, name, algorithm, digits, period, counter };
}
// 「网站:账号」；网站另有给出时以那个为准。
function label(text, issuer) {
  const at = text.indexOf(":");
  if (at < 0) return { issuer: issuer || "", name: text };
  return { issuer: issuer || text.slice(0, at), name: text.slice(at + 1) };
}
const plain = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
// 一条链接或一个二维码的内容，得到 { items, batch }。batch 是 Google 导出分成多张时的进度。
function parse(text, make = account) {
  text = text.trim();
  const export_ = text.match(/^otpauth-migration:\/\/offline\/?\?(.*)$/is);
  if (export_) return migration(new URLSearchParams(export_[1]).get("data") ?? "");
  const link = text.match(/^otpauth:\/\/([^/?]+)\/?([^?]*)\??(.*)$/is);
  if (!link) throw Error(tr("这不是两步验证的二维码或链接"));
  const q = new URLSearchParams(link[3]);
  const number = (k) => (q.has(k) ? Number(q.get(k)) : undefined);
  return {
    items: [
      make({
        type: link[1].toLowerCase(),
        secret: q.get("secret") ?? "",
        ...label(plain(link[2]), q.get("issuer")),
        algorithm: q.get("algorithm") || undefined,
        digits: number("digits"),
        period: number("period"),
        counter: number("counter"),
      }),
    ],
  };
}
// 链接，用来转到别的验证器。
function linkOf(i) {
  const q = [["secret", i.secret], ["issuer", i.issuer], ["algorithm", i.algorithm], ["digits", i.digits], i.type === "totp" ? ["period", i.period] : ["counter", i.counter]];
  const name = (i.issuer ? encodeURIComponent(i.issuer) + ":" : "") + encodeURIComponent(i.name);
  return `otpauth://${i.type}/${name}?` + q.filter(([, v]) => v !== "").map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
}

// Google 身份验证器导出的内容是一段 protobuf。
function fields(bytes) {
  let at = 0;
  const varint = () => {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (at >= bytes.length || shift > 63n) throw Error();
      const b = bytes[at++];
      n |= BigInt(b & 127) << shift;
      if (b < 128) return Number(BigInt.asIntN(64, n));
    }
  };
  const out = [];
  while (at < bytes.length) {
    const tag = varint();
    const kind = tag & 7;
    if (kind === 0) out.push([tag >> 3, varint()]);
    else if (kind === 2) {
      const size = varint();
      if (size < 0 || at + size > bytes.length) throw Error();
      out.push([tag >> 3, bytes.subarray(at, (at += size))]);
    } else throw Error();
  }
  return out;
}
function migration(data) {
  let all;
  const words = (b) => new TextDecoder().decode(b);
  const items = [];
  const batch = { id: 0, size: 1, index: 0 };
  let skipped = 0;
  try {
    // 链接里没有转义的加号会变成空格。
    const raw = atob(data.replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/"));
    all = fields(Uint8Array.from(raw, (c) => c.charCodeAt(0))).map(([k, v]) => [k, k === 1 ? Object.fromEntries(fields(v)) : v]);
  } catch {
    throw Error(tr("导出的二维码内容不完整，请重新识别"));
  }
  for (const [k, v] of all) {
    if (k === 3) batch.size = v;
    if (k === 4) batch.index = v;
    if (k === 5) batch.id = v;
    if (k !== 1) continue;
    try {
      items.push(
        account({
          type: v[6] === 1 ? "hotp" : "totp",
          secret: base32(v[1] ?? []),
          ...label(words(v[2] ?? new Uint8Array()), words(v[3] ?? new Uint8Array())),
          algorithm: ["SHA1", "SHA1", "SHA256", "SHA512"][v[4] ?? 0] ?? "MD5",
          digits: v[5] === 2 ? 8 : 6,
          // 导出的是用过的次数，从下一次开始。
          counter: v[7] ? v[7] + 1 : 0,
        }),
      );
    } catch {
      skipped++;
    }
  }
  if (!items.length) throw Error(tr("导出的二维码里没有可用的账号"));
  return { items, batch: batch.size > 1 ? batch : undefined, skipped };
}

// ---- 从其他验证器导入 ----

// Chrome 扩展 Authenticator 导出的 JSON 里的一项。hex 类的密钥是十六进制。
function extension(e) {
  const hex = e.type === "hex" || e.type === "hhex";
  let secret = String(e.secret ?? "");
  if (hex) {
    if (!/^([0-9a-f]{2})+$/i.test(secret)) throw Error(tr("密钥不是有效的十六进制"));
    secret = base32(Uint8Array.from(secret.match(/../g), (b) => parseInt(b, 16)));
  }
  return {
    type: { hex: "totp", hhex: "hotp" }[e.type] ?? e.type,
    secret,
    // 「::」后面是扩展用来匹配网址的。
    issuer: String(e.issuer ?? "").split("::")[0],
    name: e.account,
    algorithm: e.algorithm || undefined,
    digits: e.digits ? Number(e.digits) : undefined,
    period: e.period ? Number(e.period) : undefined,
    counter: e.counter ? Number(e.counter) : undefined,
  };
}
// 文件或粘贴的内容，得到 { items, skipped }；skipped 是没法导入的名称和原因。
function imported(text) {
  text = text.replace(/^\ufeff/, "").trim();
  if (!text) throw Error(tr("内容是空的"));
  const items = new Map();
  const skipped = [];
  const put = (i) => items.has(i.id) || items.set(i.id, i);
  // 没有名称的也要导入，否则会不知不觉少一个。
  const named = (i) => account(short(i.issuer) || short(i.name) ? i : { ...i, name: tr("未命名") });
  const attempt = (name, run) => {
    try {
      run();
    } catch (e) {
      skipped.push({ name: short(name) || tr("未命名"), why: e.message });
    }
  };
  if (/^[{[]/.test(text)) {
    let file;
    try {
      file = JSON.parse(text);
    } catch {
      throw Error(tr("文件内容不完整，请重新导出"));
    }
    if (file.anypath) throw Error(tr("这是 AnyPath 的加密备份，请用「从 AnyPath 备份恢复」"));
    const all = Object.values(file).filter((e) => e && typeof e === "object");
    if (all.some((e) => e.dataType === "EncOTPStorage" || e.dataType === "Key" || e.encrypted === true))
      throw Error(tr("这个文件是加密的，暂时读不了。请在原来的验证器里改用不加密的导出，通常是 .txt 文件。"));
    const known = all.filter((e) => typeof e.secret === "string" && typeof e.type === "string");
    if (!known.length) throw Error(tr("认不出这个文件。请导出成每行一个 otpauth:// 链接的文本，再试一次。"));
    for (const e of known) attempt([String(e.issuer ?? "").split("::")[0], e.account].filter(Boolean).join(" "), () => put(named(extension(e))));
  } else {
    // 一行一个；粘贴到单行输入框时换行会丢，所以按链接的开头分开。
    const links = text.replace(/otpauth(-migration)?:\/\//gi, "\n$&").split(/[\r\n]+/).map((l) => l.trim()).filter((l) => /^otpauth(-migration)?:\/\//i.test(l));
    if (!links.length) throw Error(tr("里面没有 otpauth:// 开头的链接"));
    for (const l of links) {
      const name = plain(l.match(/^otpauth:\/\/[^/?]+\/?([^?]*)/i)?.[1] ?? "");
      attempt(name, () => {
        const r = parse(l, named);
        r.items.forEach(put);
        if (r.skipped) skipped.push({ name: tr("Google 导出的 {0} 个账号", r.skipped), why: tr("不支持这种验证码") });
      });
    }
  }
  return { items: [...items.values()], skipped };
}

// ---- 保存与合并 ----

// 每项的版本：rev 较高的胜出，相同时比设备标识，两边算出的结果一样。
const after = (a, b) => a.rev > b.rev || (a.rev === b.rev && a.by > b.by);
// 固定字段顺序，便于比较；认不出的内容来自更新的版本，不丢弃也不采用。
function clean(items) {
  const out = {};
  for (const id of Object.keys(items ?? {}).sort()) {
    const i = items[id];
    const newer = () => Error(tr("内容来自更新的版本，请先更新插件"));
    if (i?.id !== id || !whole(i.rev, 1, Number.MAX_SAFE_INTEGER) || typeof i.by !== "string") throw newer();
    if (i.gone) {
      out[id] = { id, gone: true, rev: i.rev, by: i.by };
      continue;
    }
    let a;
    try {
      a = account(i);
    } catch {
      throw newer();
    }
    if (a.id !== id || typeof i.order !== "number") throw newer();
    out[id] = { ...a, order: i.order, rev: i.rev, by: i.by };
  }
  return out;
}
function merge(a, b) {
  const out = { ...a };
  for (const [id, x] of Object.entries(b)) {
    const y = out[id];
    if (!y || after(x, y)) out[id] = x;
    // 用过的次数不能再用。
    if (y && !out[id].gone && out[id].type === "hotp") out[id] = { ...out[id], counter: Math.max(x.counter ?? 0, y.counter ?? 0) };
  }
  return clean(out);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const listed = (items) => Object.values(items).filter((i) => !i.gone).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
const found = (i, text) => text.toLowerCase().split(/\s+/).every((w) => (i.issuer + " " + i.name).toLowerCase().includes(w));
