// Builds an official native plugin: cross-compiles its Go program and packs
// the view with the program list. Used by the build.mjs of files,
// drives, launcher, quicklaunch, stickers, screenshot, menubar, mail, terminal, clouds, domains, nettools, rss and forward; run those from the AnyPath main repository:
//
//   node ../plugins/<插件>/build.mjs programs <输出目录>
//     Cross-compiles the programs (CGO_ENABLED=0) into <输出目录>.
//     Sign the macOS programs with Developer ID and the Windows program on
//     the signing machine before the next step: signing changes the bytes.
//   node --experimental-strip-types ../plugins/<插件>/build.mjs manifest <输出目录>
//     Hashes the programs in <输出目录> and writes <输出目录>/manifest.json
//     with the view inlined and the program addresses under
//     https://releases.anypath.org/plugins/<id>/<version>/.
//
// Then sign the manifest with the official key (packages/sdk-js/sign.mjs
// pack) and upload the programs; see docs/releasing.md in the main repository.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const host = resolve(process.env.ANYPATH || process.cwd());
const targets = {
  "windows-x64": ["windows", "amd64", ".exe"],
  "macos-arm64": ["darwin", "arm64", ""],
  "macos-x64": ["darwin", "amd64", ""],
  "linux-x64": ["linux", "amd64", ""],
  "linux-arm64": ["linux", "arm64", ""],
};

// reader reads the files of a view. language.js is shared by all of them, the
// hotkeys files by those that show their shortcuts.
const shared = ["language.js", "hotkeys.js", "hotkeys.css"];
export const reader = (dir) => (name) => readFileSync(join(dir, shared.includes(name) ? "../" + name : name), "utf8");

// view bundles the files of a view with its manifest, as a web view is.
export function view(manifest, files, output) {
  const work = mkdtempSync(join(tmpdir(), "view-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(work, name), text);
  writeFileSync(join(work, "manifest.json"), JSON.stringify(manifest));
  execFileSync(process.execPath, ["--experimental-strip-types", "packages/sdk-js/build.mjs", work, output], {
    cwd: host,
    stdio: "inherit",
  });
}

// only limits the targets (default: all five). gui builds the Windows
// program without a console window, for programs users start themselves.
// compile(target, file) builds a program that is not written in Go, or
// returns false when this machine cannot.
export function build({ program, manifest, files, only = Object.keys(targets), gui = false, compile }) {
  const chosen = Object.entries(targets).filter(([target]) => only.includes(target));
  const [command, out] = process.argv.slice(2);
  if (!out || !["programs", "manifest"].includes(command)) throw Error("用法 build.mjs programs|manifest <输出目录>");
  const dir = resolve(out);
  if (command === "programs") {
    mkdirSync(dir, { recursive: true });
    for (const [target, [goos, goarch, ext]] of chosen) {
      if (compile) {
        const done = compile(target, join(dir, target + ext)) !== false;
        console.log(target, done ? statSync(join(dir, target + ext)).size : "不能在本机构建，跳过");
        continue;
      }
      const flags = gui && goos === "windows" ? "-s -w -H=windowsgui" : "-s -w";
      execFileSync("go", ["build", "-trimpath", "-ldflags", flags, "-o", join(dir, target + ext), "."], {
        cwd: program,
        stdio: "inherit",
        env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
      });
      console.log(target, statSync(join(dir, target + ext)).size);
    }
    return;
  }
  const programs = {};
  for (const [target, [, , ext]] of chosen) {
    const file = join(dir, target + ext);
    if (!existsSync(file)) throw Error("缺少程序 " + file);
    const bytes = readFileSync(file);
    programs[target] = {
      url: `https://releases.anypath.org/plugins/${manifest.id}/${manifest.version}/${target}${ext}`,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  const target = join(dir, "manifest.json");
  view({ ...manifest, programs }, files, target);
  console.log("已生成", target);
}
