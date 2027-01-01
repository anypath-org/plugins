// 测试用的图片：单色的 PNG，和两帧的 GIF。
import { crc32, deflateSync } from "node:zlib";

export function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(w).fill(Buffer.from([r, g, b])))]);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}

// 一帧红、一帧蓝。像素不压缩：每两个颜色之后清一次编码表，编码一直是 3 位。
export function gif(w, h) {
  const size = (n) => [n & 255, n >> 8];
  const frame = (color) => {
    const bits = [];
    const code = (c) => bits.push(c & 1, (c >> 1) & 1, (c >> 2) & 1);
    for (let i = 0; i < w * h; i++) {
      if (i % 2 === 0) code(4);
      code(color);
    }
    code(5);
    const bytes = [];
    for (let i = 0; i < bits.length; i += 8) bytes.push(bits.slice(i, i + 8).reduce((s, b, n) => s | (b << n), 0));
    const blocks = [];
    for (let i = 0; i < bytes.length; i += 255) {
      const part = bytes.slice(i, i + 255);
      blocks.push(part.length, ...part);
    }
    return [0x21, 0xf9, 4, 0, ...size(20), 0, 0, 0x2c, 0, 0, 0, 0, ...size(w), ...size(h), 0, 2, ...blocks, 0];
  };
  const loop = [0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0"), 3, 1, 0, 0, 0];
  const colors = [255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0];
  return Buffer.from([...Buffer.from("GIF89a"), ...size(w), ...size(h), 0x91, 0, 0, ...colors, ...loop, ...frame(0), ...frame(1), 0x3b]);
}
