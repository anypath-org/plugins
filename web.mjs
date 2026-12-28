// Packs an official web plugin (authenticator, currency, devtools, models, pomodoro) as a
// manifest with the page inlined; run from the AnyPath main repository:
//   node --experimental-strip-types ../plugins/web.mjs <插件> <输出文件>
// Then sign it with the official key (packages/sdk-js/sign.mjs pack).
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reader, view } from "./native.mjs";

export function pack(plugin, output) {
  const read = reader(join(dirname(fileURLToPath(import.meta.url)), plugin));
  const page = read("index.html");
  const names = ["index.html", ...[...page.matchAll(/(?:src|href)="([\w.-]+\.(?:js|css))"/g)].map((m) => m[1])];
  view(JSON.parse(read("manifest.json")), Object.fromEntries(names.map((name) => [name, read(name)])), output);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) pack(process.argv[2], resolve(process.argv[3]));
