// 构建原生插件「菜单栏」：本目录的界面和 ../menubar-service 的 Rust 程序。
// 用法见 ../native.mjs；程序只有 macOS 的，在 macOS 上构建（GitHub 的 Menubar 工作流）。
import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, reader } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = reader(here);
export const names = ["index.html", "language.js", "en.js", "hotkeys.js", "main.js", "style.css", "hotkeys.css"];
const program = join(here, "../menubar-service");
// 只发部分平台时用 TARGETS 列出，例如 TARGETS=macos-arm64。
const triples = { "macos-arm64": "aarch64-apple-darwin", "macos-x64": "x86_64-apple-darwin" };
const chosen = process.env.TARGETS?.split(" ") ?? Object.keys(triples);
for (const t of chosen) if (!triples[t]) throw Error("没有这个目标：" + t);
if (process.argv[1] === fileURLToPath(import.meta.url))
  build({
    program,
    manifest: JSON.parse(read("manifest.json")),
    files: Object.fromEntries(names.map((name) => [name, read(name)])),
    only: chosen,
    compile(target, file) {
      if (process.platform !== "darwin") return false;
      execFileSync("cargo", ["build", "--release", "--locked", "--target", triples[target]], {
        cwd: program,
        stdio: "inherit",
        env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: "11.0" },
      });
      copyFileSync(join(program, "target", triples[target], "release/menubar-service"), file);
    },
  });
