// 二维码生成（ISO/IEC 18004），字节模式，版本 1–40。
const QR_LEVELS = {
  // 每个版本的 [每块纠错码字数, 块数]
  L: { bits: 1, ecc: "7 10 15 20 26 18 20 24 30 18 20 24 26 30 22 24 28 30 28 28 28 28 30 30 26 28 30 30 30 30 30 30 30 30 30 30 30 30 30 30", blocks: "1 1 1 1 1 2 2 2 2 4 4 4 4 4 6 6 6 6 7 8 8 9 9 10 12 12 12 13 14 15 16 17 18 19 19 20 21 22 24 25" },
  M: { bits: 0, ecc: "10 16 26 18 24 16 18 22 22 26 30 22 22 24 24 28 28 26 26 26 26 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28", blocks: "1 1 1 2 2 4 4 4 5 5 5 8 9 9 10 10 11 13 14 16 17 17 18 20 21 23 25 26 28 29 31 33 35 37 38 40 43 45 47 49" },
  Q: { bits: 3, ecc: "13 22 18 26 18 24 18 22 20 24 28 26 24 20 30 24 28 28 26 30 28 30 30 30 30 28 30 30 30 30 30 30 30 30 30 30 30 30 30 30", blocks: "1 1 2 2 4 4 6 6 8 8 8 10 12 16 12 17 16 18 21 20 23 23 25 27 29 34 34 35 38 40 43 45 48 51 53 56 59 62 65 68" },
  H: { bits: 2, ecc: "17 28 22 16 22 28 26 26 24 28 24 28 22 24 24 30 28 28 26 28 30 24 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30", blocks: "1 1 2 4 4 4 5 6 8 8 11 11 16 16 18 16 19 21 25 25 25 34 30 32 35 37 40 42 45 48 51 54 57 60 63 66 70 74 77 81" },
};
for (const l of Object.values(QR_LEVELS)) ((l.ecc = l.ecc.split(" ").map(Number)), (l.blocks = l.blocks.split(" ").map(Number)));

function qrModules(v) {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const a = Math.floor(v / 7) + 2;
    n -= (25 * a - 10) * a - 55;
    if (v >= 7) n -= 36;
  }
  return n;
}
const qrData = (v, level) => Math.floor(qrModules(v) / 8) - QR_LEVELS[level].ecc[v - 1] * QR_LEVELS[level].blocks[v - 1];
const qrLimit = (level) => qrData(40, level) - 3;

function gfMul(a, b) {
  let r = 0;
  for (let i = 7; i >= 0; i--) r = (r << 1) ^ ((r >>> 7) * 0x11d) ^ (((b >>> i) & 1) * a);
  return r;
}
function gfDivisor(n) {
  const out = new Array(n).fill(0);
  out[n - 1] = 1;
  let root = 1;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) out[j] = gfMul(out[j], root) ^ (out[j + 1] || 0);
    root = gfMul(root, 2);
  }
  return out;
}
function gfRemainder(data, divisor) {
  const out = new Array(divisor.length).fill(0);
  for (const b of data) {
    const f = b ^ out.shift();
    out.push(0);
    divisor.forEach((d, i) => (out[i] ^= gfMul(d, f)));
  }
  return out;
}

// 返回布尔方阵（true 为深色），不含四周空白。
function qrCode(text, level = "M") {
  const bytes = new TextEncoder().encode(text);
  let v = 1;
  const need = (v) => 4 + (v < 10 ? 8 : 16) + bytes.length * 8;
  while (v <= 40 && need(v) > qrData(v, level) * 8) v++;
  if (v > 40) throw Error(tr("内容太长：{0} 字节，这个纠错等级最多 {1} 字节", bytes.length, qrLimit(level)));
  const bits = [];
  const put = (n, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((n >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const room = qrData(v, level) * 8;
  put(0, Math.min(4, room - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));

  // 分块、加纠错、交错
  const total = Math.floor(qrModules(v) / 8),
    blocks = QR_LEVELS[level].blocks[v - 1],
    ecc = QR_LEVELS[level].ecc[v - 1];
  const short = blocks - (total % blocks),
    size = Math.floor(total / blocks) - ecc;
  const divisor = gfDivisor(ecc);
  const parts = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const d = data.slice(k, (k += size + (i < short ? 0 : 1)));
    parts.push({ d, e: gfRemainder(d, divisor) });
  }
  const all = [];
  for (let i = 0; i <= size; i++) for (const p of parts) if (i < p.d.length) all.push(p.d[i]);
  for (let i = 0; i < ecc; i++) for (const p of parts) all.push(p.e[i]);

  const n = v * 4 + 17;
  const grid = Array.from({ length: n }, () => new Array(n).fill(false));
  const fixed = Array.from({ length: n }, () => new Array(n).fill(false));
  const set = (x, y, dark) => {
    grid[y][x] = dark;
    fixed[y][x] = true;
  };
  for (let i = 0; i < n; i++) (set(6, i, i % 2 === 0), set(i, 6, i % 2 === 0));
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]])
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx,
          y = cy + dy,
          r = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < n && y >= 0 && y < n) set(x, y, r !== 2 && r !== 4);
      }
  const align = [];
  if (v > 1) {
    const count = Math.floor(v / 7) + 2;
    const step = Math.floor((v * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
    for (let i = 0, p = n - 7; i < count - 1; i++, p -= step) align.unshift(p);
    align.unshift(6);
  }
  align.forEach((x, i) =>
    align.forEach((y, j) => {
      const last = align.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }),
  );
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const info = (v << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((info >>> i) & 1) === 1,
        a = n - 11 + (i % 3),
        b = Math.floor(i / 3);
      (set(a, b, dark), set(b, a, dark));
    }
  }
  const format = (mask) => {
    const d = (QR_LEVELS[level].bits << 3) | mask;
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const info = ((d << 10) | rem) ^ 0x5412;
    const bit = (i) => ((info >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    (set(8, 7, bit(6)), set(8, 8, bit(7)), set(7, 8, bit(8)));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i));
    set(8, n - 8, true);
  };
  format(0);
  let k = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let row = 0; row < n; row++)
      for (let j = 0; j < 2; j++) {
        const x = right - j,
          y = ((right + 1) & 2) === 0 ? n - 1 - row : row;
        if (!fixed[y][x] && k < all.length * 8) {
          grid[y][x] = ((all[k >>> 3] >>> (7 - (k & 7))) & 1) === 1;
          k++;
        }
      }
  }
  const masks = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2, (x, y) => ((x * y) % 2) + ((x * y) % 3), (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2];
  const apply = (m) => {
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fixed[y][x] && masks[m](x, y) === 0) grid[y][x] = !grid[y][x];
  };
  let best = 0,
    least = Infinity;
  for (let m = 0; m < 8; m++) {
    apply(m);
    format(m);
    const p = qrPenalty(grid);
    if (p < least) [best, least] = [m, p];
    apply(m);
  }
  apply(best);
  format(best);
  return grid;
}
function qrPenalty(g) {
  const n = g.length;
  let out = 0,
    dark = 0;
  for (const turn of [false, true])
    for (let a = 0; a < n; a++) {
      let line = "";
      for (let b = 0; b < n; b++) line += (turn ? g[b][a] : g[a][b]) ? "1" : "0";
      for (const r of line.match(/0{5,}|1{5,}/g) || []) out += r.length - 2;
      for (let k = 0; k + 11 <= n; k++) if (line.startsWith("10111010000", k) || line.startsWith("00001011101", k)) out += 40;
    }
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      if (g[y][x]) dark++;
      if (x && y && g[y][x] === g[y - 1][x] && g[y][x] === g[y][x - 1] && g[y][x] === g[y - 1][x - 1]) out += 3;
    }
  return out + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
}
function qrSvg(grid, quiet = 4) {
  const n = grid.length + quiet * 2;
  let d = "";
  grid.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      const from = x;
      while (row[x + 1]) x++;
      d += `M${from + quiet} ${y + quiet}h${x - from + 1}v1h-${x - from + 1}z`;
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path d="${d}"/></svg>`;
}
if (typeof module !== "undefined") module.exports = { qrCode, qrSvg, qrLimit, qrData };
