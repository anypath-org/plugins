// 每个插件的界面和程序文字都有英文，命令行和窗口用的 en.json 是最新的。
// 从主仓库根目录运行：node ../plugins/language.test.mjs
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compare } from "./language.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, name), "utf8");
const plugins = readdirSync(here).filter((d) => existsSync(join(here, d, "manifest.json")));
const go = read("files-service/english.go");
for (const plugin of plugins) {
  // 处理函数返回 false 会取消按键，用户就打不进字：onkeydown 写成语句块，不直接返回表达式。
  for (const f of readdirSync(join(here, plugin)).filter((f) => f.endsWith(".js") && f !== "vendor.js"))
    assert.doesNotMatch(read(join(plugin, f)), /\.onkey\w+ = (async )?\(?\w*\)? =>\s*[^{\s]/, `${plugin}/${f} 的按键处理返回了值，会取消按键`);
  const { embedded, ...rest } = compare(plugin);
  assert.deepEqual(rest, { missing: [], loose: [], wrong: [], extra: [] }, `${plugin}：node language.mjs ${plugin}`);
  if (embedded) assert.equal(read(plugin + "-service/en.json"), embedded, `${plugin}：运行 node language.mjs ${plugin} 更新 en.json`);
  const own = plugin + "-service/english.go";
  if (existsSync(join(here, own))) assert.equal(read(own), go, own + " 应与 files-service 的相同");
  const { name, description, changelog, hotkeys = [], locales, engines } = JSON.parse(read(plugin + "/manifest.json"));
  assert.ok(locales?.en, plugin + " 的清单没有英文");
  const { en } = locales;
  assert.ok(en.name && en.description && (!changelog || en.changelog), plugin + " 的清单英文不全");
  for (const h of hotkeys) assert.ok(en.hotkeys?.[h.id], `${plugin} 的快捷键「${h.title}」没有英文`);
  assert.doesNotMatch(JSON.stringify(en), /[\u4e00-\u9fff]/, plugin);
  assert.match(engines?.anypath ?? "", /1\.0\.1[2-9]/, plugin + " 需要 1.0.12 起的客户端");
}
console.log("language ok", plugins.length);
