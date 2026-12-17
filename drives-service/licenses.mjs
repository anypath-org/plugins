// Writes licenses.txt, the license texts of everything linked into the
// program, shown by its command `licenses`. Run after changing go.mod:
//   node licenses.mjs          writes the file
//   node licenses.mjs --check  fails if it is out of date
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = dirname(fileURLToPath(import.meta.url));
const file = join(cwd, "licenses.txt");
if (!existsSync(file)) writeFileSync(file, ""); // embedded, so go list needs it
const modules = new Map();
for (const GOOS of ["windows", "darwin", "linux"]) {
  const out = execFileSync(
    "go",
    ["list", "-deps", "-f", "{{with .Module}}{{if not .Main}}{{if not .Replace}}{{.Path}}\t{{.Version}}\t{{.Dir}}{{end}}{{end}}{{end}}", "."],
    { cwd, env: { ...process.env, GOOS, CGO_ENABLED: "0" }, maxBuffer: 1 << 26 },
  ).toString();
  for (const line of out.split("\n").filter(Boolean)) {
    const [path, version, dir] = line.split("\t");
    modules.set(path, { version, dir });
  }
}
const texts = new Map();
for (const [path, { version, dir }] of [...modules].sort(([a], [b]) => (a < b ? -1 : 1))) {
  const names = readdirSync(dir).filter((n) => /^(licen[sc]e|copying|copyright|notice)/i.test(n)).sort();
  if (!names.some((n) => !/^notice/i.test(n))) throw Error("没有许可文件：" + path);
  const text = names.map((n) => readFileSync(join(dir, n), "utf8").trim()).join("\n\n");
  // The LGPL asks more of a statically linked program than a notice.
  // Only the head of a file counts: the MPL mentions the GPL in its text.
  if (names.some((n) => /GNU (LESSER |AFFERO )?GENERAL PUBLIC/i.test(readFileSync(join(dir, n), "utf8").slice(0, 300)))) throw Error("不能链接 GPL/LGPL 代码：" + path);
  if (!texts.has(text)) texts.set(text, []);
  texts.get(text).push(`${path} ${version}`);
}
const go = readFileSync(join(execFileSync("go", ["env", "GOROOT"]).toString().trim(), "LICENSE"), "utf8").trim();
let out = "本程序包含以下开源软件，源代码可从各自的模块地址取得。\n";
for (const [text, list] of [[go, ["Go (go.dev)"]], ...[...texts].map(([t, l]) => [t, l])])
  out += "\n" + "=".repeat(72) + "\n" + list.join("\n") + "\n" + "-".repeat(72) + "\n" + text + "\n";
if (process.argv[2] === "--check") {
  if (readFileSync(file, "utf8") !== out) throw Error("licenses.txt 已过期，请运行 node licenses.mjs");
} else writeFileSync(file, out);
console.log(modules.size, "个模块");
