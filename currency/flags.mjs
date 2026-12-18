// 生成 flags.js：每种货币对应的国旗 SVG，取自 country-flag-icons（MIT）的 3x2 目录。
// 用法：npm pack country-flag-icons，解开后运行
//   node flags.mjs <解开目录>/package
// 非洲法郎（XOF、XAF）没有单一国家，新台币按产品决定不显示旗帜，这三种仍用货币符号。
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const [pkg] = process.argv.slice(2);
if (!pkg) throw Error("用法 node flags.mjs <country-flag-icons 包目录>");
const { CURRENCIES } = createRequire(import.meta.url)("./currencies.js");
const skip = new Set(["XOF", "XAF", "TWD"]);
const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
const license = readFileSync(join(pkg, "LICENSE"), "utf8").trim();
const flags = {};
for (const { code } of CURRENCIES) {
  if (skip.has(code)) continue;
  const svg = readFileSync(join(pkg, "3x2", code.slice(0, 2) + ".svg"), "utf8").trim();
  if (!svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') || /<script|on\w+=|href=/i.test(svg))
    throw Error(code + " 的国旗不是单纯的图形");
  flags[code] = svg;
}
writeFileSync(
  "flags.js",
  `// 由 flags.mjs 生成，请勿手改。国旗取自 country-flag-icons ${version}：
/*
${license}
*/
const FLAGS = ${JSON.stringify(flags, null, 0).replace(/","/g, '",\n"')};
if (typeof module !== "undefined") module.exports = { FLAGS };
`,
);
console.log(Object.keys(flags).length + " 面国旗");
