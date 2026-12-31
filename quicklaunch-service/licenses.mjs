// 把编入程序的全部开源软件的许可写进 licenses.txt，由命令 licenses 显示。
// 改动 Cargo.toml 或 Cargo.lock 后运行：
//   node licenses.mjs          写入文件
//   node licenses.mjs --check  文件过期时报错
// 只算发行的三个目标用到的，遇到不是宽松许可的依赖就报错。
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = dirname(fileURLToPath(import.meta.url));
const file = join(cwd, "licenses.txt");
const free = /^(MIT|MIT-0|Apache-2\.0|Apache-2\.0 WITH LLVM-exception|BSD-2-Clause|BSD-3-Clause|0BSD|ISC|Zlib|BSL-1\.0|Unicode-3\.0|CC0-1\.0|Unlicense)$/;
// A 或 B 中有一个宽松即可，A 和 B 则都要宽松。
const allowed = (text) =>
  text
    .replaceAll("/", " OR ")
    .split(/ AND /)
    .every((part) => part.replace(/[()]/g, "").split(/ OR /).some((l) => free.test(l.trim())));
const used = new Map();
for (const triple of ["x86_64-pc-windows-gnu", "aarch64-apple-darwin", "x86_64-apple-darwin"]) {
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", triple], { cwd, maxBuffer: 1 << 28 }));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const walk = (id) => {
    for (const d of nodes.get(id).deps) {
      // 构建脚本和测试的依赖不在程序里。
      if (!d.dep_kinds.some((k) => k.kind === null)) continue;
      const p = packages.get(d.pkg);
      if (used.has(p.id)) continue;
      used.set(p.id, p);
      walk(p.id);
    }
  };
  walk(meta.resolve.root);
}
const texts = new Map();
for (const p of [...used.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1))) {
  if (!p.license || !allowed(p.license)) throw Error(`许可不允许：${p.name} ${p.license}`);
  const dir = dirname(p.manifest_path);
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((n) => n.isFile() && /^(licen[sc]e|copying|copyright|notice|unlicense)/i.test(n.name))
    .map((n) => n.name)
    .sort();
  const text = names.map((n) => readFileSync(join(dir, n), "utf8").trim()).join("\n\n") || `许可：${p.license}\n作者：${p.authors.join("、") || "见代码仓库"}\n${p.repository ?? ""}`;
  if (!texts.has(text)) texts.set(text, []);
  texts.get(text).push(`${p.name} ${p.version}（${p.license}）`);
}
let out = "本程序包含以下开源软件，源代码可从 https://crates.io 取得。\n";
for (const [text, list] of texts) out += "\n" + "=".repeat(72) + "\n" + list.join("\n") + "\n" + "-".repeat(72) + "\n" + text + "\n";
if (process.argv[2] === "--check") {
  if (readFileSync(file, "utf8") !== out) throw Error("licenses.txt 已过期，请运行 node licenses.mjs");
} else writeFileSync(file, out);
console.log(used.size, "个依赖");
