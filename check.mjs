import { readdirSync, readFileSync } from "node:fs";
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
