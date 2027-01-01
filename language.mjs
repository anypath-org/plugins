// 找出一个插件里的界面文字，与它的 en.js 对照。由 language.test.mjs 使用；翻译时用
//   node language.mjs <插件>
// 列出缺少的和多余的，并写出命令行程序用的 en.json。需要主仓库里的 vite（ANYPATH=<主仓库>，默认当前目录或 ../anypath）。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { files as assembled } from "./drives/assemble.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const host = [process.env.ANYPATH, process.cwd(), join(here, "../anypath")].map((d) => d && resolve(d)).find((d) => d && existsSync(join(d, "web/node_modules/vite")));
if (!host) throw Error("找不到主仓库，请设置 ANYPATH");
const { parseSync } = await import(pathToFileURL(createRequire(join(host, "web/package.json")).resolve("vite")));
const text = (html) => html.trim().replace(/\s+/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&nbsp;/g, "\u00a0").replace(/&amp;/g, "&");
const chinese = /[\u4e00-\u9fff]/;

// 「网盘」的页面用「文件」插件的脚本和对照表。
const rows = ["hotkeys.js"];
const shared = { drives: ["files/main.js", "files/logic.js", "files/index.html"], screenshot: rows, menubar: rows, quicklaunch: rows, stickers: rows };
const inherited = { drives: "files" };

const common = new Function("return " + readFileSync(join(here, "language.js"), "utf8").match(/COMMON = (\{[\s\S]*?\n  \});/)[1])();
export function table(plugin) {
  let out = {};
  const file = join(here, plugin, "en.js");
  if (existsSync(file)) new Function("speak", readFileSync(file, "utf8"))((t) => (out = t));
  return out;
}

export function scan(plugin) {
  const used = new Map(), // 文字 → 出处
    loose = []; // 没有翻译也没有说明的中文
  const dir = join(here, plugin);
  const files = readdirSync(dir)
    .filter((f) => /\.(js|html)$/.test(f) && !/^(en|vendor)\.js$/.test(f))
    .map((f) => plugin + "/" + f);
  for (const f of new Set([...files, ...(shared[plugin] ?? [])])) {
    // 「网盘」的页面由 assemble.mjs 改过几处文字。
    const source = plugin === "drives" && f === "files/index.html" ? assembled()["index.html"] : readFileSync(join(here, f), "utf8");
    // RSS 目录由程序生成：分类和介绍要翻译，订阅源的名称是专名。
    if (f === "rss/catalog.js") {
      for (const x of new Function(source.replace(/if \(typeof module[\s\S]*/, "") + "\nreturn CATALOG")()) add(typeof x === "string" ? x : x[2], f);
      continue;
    }
    // 货币名由浏览器给出，只翻译国家和地区。
    if (f === "currency/currencies.js") {
      for (const line of source.match(/`([^`]*)`/)[1].split("\n")) for (const place of line.split("|")[2].split(" ")) add(place, f);
      continue;
    }
    if (f.endsWith(".html")) {
      const body = source.replace(/<(script|style)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/g, "");
      for (const [, words] of body.matchAll(/>([^<]+)</g)) add(text(words), f);
      for (const [, words] of body.matchAll(/(?:title|aria-label|placeholder|alt|label)="([^"]+)"/g)) add(text(words), f);
      continue;
    }
    const { program } = parseSync(f, source);
    const lines = source.split("\n");
    // 行里的「原文」注释说明这一行的中文不用翻译，例如用来比较的文字。
    const kept = (n) => /(\/\/|\/\*) 原文/.test(lines[source.slice(0, n.end).split("\n").length - 1]);
    (function walk(n) {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(walk);
      if (n.type === "CallExpression" && (n.callee.name === "tr" || n.callee.name === "said")) {
        const names = (x) => (x.type === "Literal" ? [x] : x.type === "ConditionalExpression" ? [...names(x.consequent), ...names(x.alternate)] : []);
        const found = names(n.arguments[0]);
        for (const x of found) add(x.value, f, true);
        if (!found.length) walk(n.arguments[0]);
        return n.arguments.slice(1).forEach(walk);
      }
      const text = n.type === "Literal" && typeof n.value === "string" ? n.value : n.type === "TemplateLiteral" ? n.quasis.map((q) => q.value.raw).join("") : "";
      if (chinese.test(text) && !kept(n)) loose.push(`${f}:${source.slice(0, n.start).split("\n").length} ${text.slice(0, 60)}`);
      for (const k in n) if (k !== "parent") walk(n[k]);
    })(program);
  }
  function add(text, from, always) {
    if ((always || chinese.test(text)) && !used.has(text)) used.set(text, from);
  }
  return { used, loose, program: messages(plugin) };
}

// 程序返回给界面和命令行的文字。日志不算。
function messages(plugin) {
  const out = new Map();
  const dir = join(here, plugin + "-service");
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir, { recursive: true })) {
    if (/^(target|node_modules)\//.test(f)) continue;
    if (!/\.(go|rs)$/.test(f) || /_test\.go$|(^|\/)fake|language\.rs$/.test(f)) continue;
    const source = readFileSync(join(dir, f), "utf8").replace(/#\[cfg\(test\)\][\s\S]*$/, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of source.matchAll(/"((?:[^"\\\n]|\\.)*)"|`([^`]*)`/g)) {
      if (m[2] && chinese.test(m[2])) out.set(m[2], f);
      if (!m[1] || !chinese.test(m[1])) continue;
      const line = source.slice(source.lastIndexOf("\n", m.index) + 1, source.indexOf("\n", m.index));
      if (/\blog\.|\/\/ 原文/.test(line)) continue;
      let n = 0;
      out.set(JSON.parse(`"${m[1].replace(/%[a-z]|\{\w*\}/g, () => `{${n++}}`)}"`).replace(/\n+$/, ""), f);
    }
  }
  return out;
}

export function compare(plugin) {
  const { used, loose, program } = scan(plugin);
  const own = table(plugin),
    en = { ...common, ...(inherited[plugin] && table(inherited[plugin])), ...own };
  const missing = [],
    known = new Set(),
    programKeys = new Set();
  const has = (k) => (en[k] !== undefined ? k : undefined);
  for (const [text, from] of used) has(text) ? known.add(text) : missing.push([text, from]);
  // 程序里 "文字：" + 变量 在对照表里写作「文字：{0}」。
  const parts = new Map(Object.keys(en).flatMap((k) => (/\{\d\}/.test(k) ? k.split(/\{\d\}/).map((x) => [x, k]) : [])));
  for (const [text, from] of program) {
    const key = has(text) ?? parts.get(text);
    key ? (known.add(key), programKeys.add(key)) : missing.push([text, from]);
  }
  const holes = (s) => [...new Set(s.match(/\{\d\}/g))].sort().join();
  const wrong = Object.entries(en).flatMap(([k, v]) => (chinese.test(v) || v.split("|").some((form) => holes(form) !== holes(k)) ? [k] : []));
  // 带命令行的程序（目录里有 english.go 或 src/language.rs）内嵌自己用到的那部分。
  const embedded = Object.fromEntries(Object.entries(en).filter(([k]) => programKeys.has(k) || k === "："));
  return { embedded: ["english.go", "src/language.rs"].some((f) => existsSync(join(here, plugin + "-service", f))) && JSON.stringify(embedded, null, 1) + "\n", missing, loose, wrong, extra: Object.keys(own).filter((k) => !known.has(k) || k in common) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { missing, loose, wrong, extra, embedded } = compare(process.argv[2]);
  if (embedded) writeFileSync(join(here, process.argv[2] + "-service/en.json"), embedded);
  let last;
  for (const [text, from] of missing) {
    if (from !== last) console.log("## " + (last = from));
    console.log(JSON.stringify(text));
  }
  if (loose.length) console.log("\n没有 tr()：\n" + loose.join("\n"));
  if (wrong.length) console.log("\n英文不对：\n" + wrong.join("\n"));
  if (extra.length) console.log("\n多余：\n" + extra.join("\n"));
}
