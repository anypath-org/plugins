import { existsSync, readdirSync, readFileSync } from "node:fs";
import { validate } from "./sdk/sdk.ts";
const icons = new Map();
for (const file of readdirSync("manifests")) {
  const m = validate(JSON.parse(readFileSync("manifests/" + file, "utf8")));
  if (file !== m.id + ".json") throw Error("标识与文件名不一致");
  // The sidebar shows icons only, so no two plugins may share one.
  if (m.icon && icons.has(m.icon)) throw Error(`图标 ${m.icon} 重复：${icons.get(m.icon)}、${m.id}`);
  icons.set(m.icon, m.id);
  console.log(m.id, m.version);
}
// Safari 26 and older stretch a modal dialog laid out as a grid to its
// maximum height, which no test in Chromium shows.
for (const dir of readdirSync(".").filter((d) => existsSync(d + "/manifest.json")))
  for (const file of readdirSync(dir).filter((f) => /\.(css|html)$/.test(f)))
    for (const [rule, selector, body] of readFileSync(dir + "/" + file, "utf8").matchAll(/([^{}]*)\{([^{}]*)\}/g))
      if (/(^|[\s,])dialog(?![\w-])[^\s>,]*\s*(,|$)/.test(selector.trim()) && !selector.includes("::") && /display:\s*(inline-)?grid/.test(body))
        throw Error(`${dir}/${file}：弹窗不要用 grid 布局：${rule.trim()}`);
