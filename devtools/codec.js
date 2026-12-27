// 编码转换和摘要。
const utf8 = (text) => new TextEncoder().encode(text);
const toHex = (bytes, gap = "") => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(gap);
function base64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
function unbase64(text) {
  const s = text.replace(/\s+/g, "").replace(/^data:[^,]*;base64,/i, "").replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
  if (/[^A-Za-z0-9+/]/.test(s)) throw Error(tr("含有 Base64 以外的字符"));
  if (s.length % 4 === 1) throw Error(tr("长度不对，内容可能不完整"));
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
// 解码出的字节：是文字就给文字，不是就给十六进制。
function readable(bytes) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!/[\0-\x08\x0e-\x1a\x1c-\x1f]/.test(text)) return { text };
  } catch {}
  const shown = bytes.subarray(0, 4096);
  return { text: toHex(shown, " "), note: tr("内容不是文字（共 {0} 字节），下面是十六进制{1}", bytes.length, shown.length < bytes.length ? tr("的前 4096 字节") : "") };
}
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const CODECS = {
  base64: {
    name: "Base64",
    encode: (t) => ({ text: base64(utf8(t)) }),
    decode: (t) => readable(unbase64(t)),
  },
  base64url: {
    name: tr("Base64（网址用）"),
    encode: (t) => ({ text: base64(utf8(t)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") }),
    decode: (t) => readable(unbase64(t)),
  },
  url: {
    name: tr("网址"),
    encode: (t) => {
      if (!t.isWellFormed?.() && /[\ud800-\udfff]/.test(t.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""))) throw Error(tr("含有不完整的字符"));
      return { text: encodeURIComponent(t) };
    },
    decode: (t) => {
      try {
        return { text: decodeURIComponent(t) };
      } catch {
        throw Error(tr("百分号编码有误，或者原文不是 UTF-8"));
      }
    },
  },
  html: {
    name: "HTML",
    encode: (t) => ({ text: t.replace(/[&<>"']/g, (c) => ENTITIES[c]) }),
    // 放进 textarea 只会还原字符，不会产生元素。
    decode: (t) => {
      const doc = new DOMParser().parseFromString("<textarea></textarea>", "text/html");
      const area = doc.querySelector("textarea");
      area.innerHTML = t.replace(/</g, "&lt;");
      return { text: area.value };
    },
  },
  unicode: {
    name: tr("Unicode 转义"),
    encode: (t) => ({ text: t.replace(/[^\n\r\t -~]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) }),
    decode: (t) => ({
      text: t.replace(/\\u\{([0-9a-f]{1,6})\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi, (all, a, b, c) => {
        const n = parseInt(a || b || c, 16);
        return n > 0x10ffff ? all : a ? String.fromCodePoint(n) : String.fromCharCode(n);
      }),
    }),
  },
  hex: {
    name: tr("十六进制"),
    encode: (t) => ({ text: toHex(utf8(t), " ") }),
    decode: (t) => {
      const s = t.replace(/0x|\\x|[\s,:-]/gi, "");
      if (/[^0-9a-f]/i.test(s)) throw Error(tr("含有十六进制以外的字符"));
      if (s.length % 2) throw Error(tr("位数是单数，内容可能不完整"));
      return readable(Uint8Array.from(s.match(/../g) || [], (x) => parseInt(x, 16)));
    },
  },
};
function readJwt(text) {
  const parts = text.trim().replace(/^Bearer\s+/i, "").split(".");
  if (parts.length !== 3) throw Error(parts.length === 5 ? tr("这是加密的 JWT，没有密钥读不出内容") : tr("JWT 由两个点分成三段"));
  const [header, payload] = parts.slice(0, 2).map((p, i) => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(unbase64(p));
    } catch {
      throw Error(tr("第 {0} 段不是有效的内容", i + 1));
    }
  });
  return { header, payload };
}

// 摘要：浏览器没有 MD5，SHA 也只在部分环境提供，所以自己算。
const primes = (() => {
  const out = [];
  for (let n = 2; out.length < 80; n++) if (out.every((p) => n % p)) out.push(n);
  return out;
})();
// 质数开方或开立方后小数部分的前 64 位。
function rootBits(p, cube) {
  const target = cube ? BigInt(p) << 192n : BigInt(p) << 128n;
  let low = 0n,
    high = 1n << 70n;
  while (high - low > 1n) {
    const mid = (low + high) >> 1n;
    if ((cube ? mid * mid * mid : mid * mid) <= target) low = mid;
    else high = mid;
  }
  return low & 0xffffffffffffffffn;
}
const K = primes.map((p) => rootBits(p, true));
const H = primes.slice(0, 8).map((p) => rootBits(p, false));
function padded(bytes, block, big) {
  const tail = block / 8;
  const size = Math.ceil((bytes.length + 1 + tail) / block) * block;
  const out = new Uint8Array(size);
  out.set(bytes);
  out[bytes.length] = 0x80;
  const view = new DataView(out.buffer);
  const bits = bytes.length * 8;
  if (big) (view.setUint32(size - 4, bits), view.setUint32(size - 8, Math.floor(bits / 2 ** 32)));
  else (view.setUint32(size - 8, bits, true), view.setUint32(size - 4, Math.floor(bits / 2 ** 32), true));
  return view;
}
const rol = (x, n) => (x << n) | (x >>> (32 - n));
const words = (list) => list.map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
function md5(bytes) {
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const T = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  const v = padded(bytes, 64, false);
  for (let at = 0; at < v.byteLength; at += 64) {
    let [a, b, c, d] = h;
    for (let i = 0; i < 64; i++) {
      const r = i >> 4;
      const f = r === 0 ? (b & c) | (~b & d) : r === 1 ? (d & b) | (~d & c) : r === 2 ? b ^ c ^ d : c ^ (b | ~d);
      const g = r === 0 ? i : r === 1 ? (5 * i + 1) % 16 : r === 2 ? (3 * i + 5) % 16 : (7 * i) % 16;
      const next = (b + rol((a + f + T[i] + v.getUint32(at + g * 4, true)) | 0, S[r * 4 + (i % 4)])) | 0;
      [a, d, c, b] = [d, c, b, next];
    }
    [a, b, c, d].forEach((x, i) => (h[i] = (h[i] + x) | 0));
  }
  const out = new DataView(new ArrayBuffer(16));
  h.forEach((x, i) => out.setUint32(i * 4, x, true));
  return toHex(new Uint8Array(out.buffer));
}
function sha1(bytes) {
  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const v = padded(bytes, 64, true);
  const w = new Int32Array(80);
  for (let at = 0; at < v.byteLength; at += 64) {
    for (let i = 0; i < 80; i++) w[i] = i < 16 ? v.getInt32(at + i * 4) : rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      const t = (rol(a, 5) + f + e + k + w[i]) | 0;
      [e, d, c, b, a] = [d, c, rol(b, 30), a, t];
    }
    [a, b, c, d, e].forEach((x, i) => (h[i] = (h[i] + x) | 0));
  }
  return words(h);
}
function sha256(bytes) {
  const k = Int32Array.from(K.slice(0, 64), (x) => Number(x >> 32n) | 0);
  const h = H.map((x) => Number(x >> 32n) | 0);
  const v = padded(bytes, 64, true);
  const w = new Int32Array(64);
  const ror = (x, n) => rol(x, 32 - n);
  for (let at = 0; at < v.byteLength; at += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) w[i] = v.getInt32(at + i * 4);
      else {
        const x = w[i - 15],
          y = w[i - 2];
        w[i] = (w[i - 16] + w[i - 7] + (ror(x, 7) ^ ror(x, 18) ^ (x >>> 3)) + (ror(y, 17) ^ ror(y, 19) ^ (y >>> 10))) | 0;
      }
    }
    let [a, b, c, d, e, f, g, q] = h;
    for (let i = 0; i < 64; i++) {
      const t = (q + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) | 0;
      const u = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [q, g, f, e, d, c, b, a] = [g, f, e, (d + t) | 0, c, b, a, (t + u) | 0];
    }
    [a, b, c, d, e, f, g, q].forEach((x, i) => (h[i] = (h[i] + x) | 0));
  }
  return words(h);
}
function sha512(bytes) {
  const M = 0xffffffffffffffffn;
  const ror = (x, n) => ((x >> n) | (x << (64n - n))) & M;
  const h = [...H];
  const v = padded(bytes, 128, true);
  const w = [];
  for (let at = 0; at < v.byteLength; at += 128) {
    for (let i = 0; i < 80; i++) {
      if (i < 16) w[i] = v.getBigUint64(at + i * 8);
      else {
        const x = w[i - 15],
          y = w[i - 2];
        w[i] = (w[i - 16] + w[i - 7] + (ror(x, 1n) ^ ror(x, 8n) ^ (x >> 7n)) + (ror(y, 19n) ^ ror(y, 61n) ^ (y >> 6n))) & M;
      }
    }
    let [a, b, c, d, e, f, g, q] = h;
    for (let i = 0; i < 80; i++) {
      const t = (q + (ror(e, 14n) ^ ror(e, 18n) ^ ror(e, 41n)) + ((e & f) ^ (~e & M & g)) + K[i] + w[i]) & M;
      const u = ((ror(a, 28n) ^ ror(a, 34n) ^ ror(a, 39n)) + ((a & b) ^ (a & c) ^ (b & c))) & M;
      [q, g, f, e, d, c, b, a] = [g, f, e, (d + t) & M, c, b, a, (t + u) & M];
    }
    [a, b, c, d, e, f, g, q].forEach((x, i) => (h[i] = (h[i] + x) & M));
  }
  return h.map((x) => x.toString(16).padStart(16, "0")).join("");
}
const digests = (text) => {
  const b = utf8(text);
  return { MD5: md5(b), "SHA-1": sha1(b), "SHA-256": sha256(b), "SHA-512": sha512(b) };
};
if (typeof module !== "undefined") module.exports = { CODECS, readJwt, digests, unbase64 };
