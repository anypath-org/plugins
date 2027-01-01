// 构建原生插件「启动器」：本目录的界面和 ../quicklaunch-service 的程序。
// 用法见 ../native.mjs；程序用 Rust 写，macOS 的两个只能在 macOS 上构建
// （GitHub 的 Quicklaunch 工作流），Windows 的在 Linux 上用 MinGW 交叉编译。
import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, reader } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = reader(here);
export const names = ["index.html", "language.js", "en.js", "hotkeys.js", "apps.js", "main.js", "style.css", "hotkeys.css"];
const program = join(here, "../quicklaunch-service");
// 只发部分平台时用 TARGETS 列出，例如 TARGETS=windows-x64。
const triples = {
  "windows-x64": "x86_64-pc-windows-gnu",
  "macos-arm64": "aarch64-apple-darwin",
  "macos-x64": "x86_64-apple-darwin",
};
const chosen = process.env.TARGETS?.split(" ") ?? Object.keys(triples);
for (const t of chosen) if (!triples[t]) throw Error("没有这个目标：" + t);
if (process.argv[1] === fileURLToPath(import.meta.url))
  build({
    program,
    manifest: JSON.parse(read("manifest.json")),
    files: Object.fromEntries(names.map((name) => [name, read(name)])),
    only: chosen,
    compile(target, file) {
      const mac = target.startsWith("macos");
      if (mac && process.platform !== "darwin") return false;
      if (!mac && process.platform === "darwin") return false;
      const triple = triples[target];
      // 发行的程序不带测试接口 drive。
      execFileSync("cargo", ["build", "--release", "--locked", "--target", triple], {
        cwd: program,
        stdio: "inherit",
        env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: "11.0" },
      });
      copyFileSync(join(program, "target", triple, "release", "quicklaunch-service" + (mac ? "" : ".exe")), file);
    },
  });
