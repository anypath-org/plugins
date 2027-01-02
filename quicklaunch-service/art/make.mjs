// 从每个 .svg 生成同名的 .icns 和 .ico，改图后运行。需要主仓库的 playwright：
//   cd <主仓库> && node ../plugins/quicklaunch-service/art/make.mjs
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(resolve(process.env.ANYPATH || process.cwd()), "web/package.json"))("playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const page = await browser.newPage();
// 很小时 class="fine" 的细节只会糊成一团，不画。
async function png(svg, size, box) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}${size > 24 ? "" : ".fine{display:none}"}</style>` + svg.replace('viewBox="0 0 1024 1024"', `viewBox="${box}"`));
  return page.screenshot({ omitBackground: true });
}
const u32 = (n) => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n].map((v) => v & 255));
for (const name of readdirSync(here).filter((f) => f.endsWith(".svg")).map((f) => f.slice(0, -4))) {
  const svg = readFileSync(join(here, name + ".svg"), "utf8");
  const parts = [];
  for (const [type, size] of [["ic11", 32], ["ic12", 64], ["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024]]) {
    const b = await png(svg, size, "0 0 1024 1024");
    parts.push(Buffer.from(type), u32(b.length + 8), b);
  }
  const body = Buffer.concat(parts);
  writeFileSync(join(here, name + ".icns"), Buffer.concat([Buffer.from("icns"), u32(body.length + 8), body]));

  // Windows 的图标不留 macOS 那样的边距。
  const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
  const images = [];
  for (const s of sizes) images.push(await png(svg, s, "88 88 848 848"));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let at = head.length;
  sizes.forEach((s, i) => {
    const o = 6 + 16 * i;
    head[o] = head[o + 1] = s % 256;
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(images[i].length, o + 8);
    head.writeUInt32LE(at, o + 12);
    at += images[i].length;
  });
  writeFileSync(join(here, name + ".ico"), Buffer.concat([head, ...images]));
  if (process.env.SHOTS) sizes.forEach((s, i) => writeFileSync(join(process.env.SHOTS, `${name}-${s}.png`), images[i]));
}
await browser.close();
