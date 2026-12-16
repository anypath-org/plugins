// Builds the 文件服务 native plugin. Run from the AnyPath main repository:
//
//   node ../plugins/files-service/build.mjs programs <输出目录>
//     Cross-compiles the five programs (CGO_ENABLED=0) into <输出目录>.
//     Sign the macOS programs with Developer ID and the Windows program on
//     the signing machine before the next step: signing changes the bytes.
//   node --experimental-strip-types ../plugins/files-service/build.mjs manifest <输出目录>
//     Hashes the programs in <输出目录> and writes <输出目录>/manifest.json
//     with the settings view inlined and the program addresses under
//     https://releases.anypath.org/plugins/<id>/<version>/.
//
// Then sign the manifest with the official key (packages/sdk-js/sign.mjs
// pack) and upload the programs; see docs/releasing.md in the main repository.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(process.env.ANYPATH || process.cwd());
const targets = {
  "windows-x64": ["windows", "amd64", ".exe"],
  "macos-arm64": ["darwin", "arm64", ""],
  "macos-x64": ["darwin", "amd64", ""],
  "linux-x64": ["linux", "amd64", ""],
  "linux-arm64": ["linux", "arm64", ""],
};
const [command, out] = process.argv.slice(2);
if (!out || !["programs", "manifest"].includes(command))
  throw Error("用法 build.mjs programs|manifest <输出目录>");
const dir = resolve(out);
const base = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));

if (command === "programs") {
  mkdirSync(dir, { recursive: true });
  for (const [target, [goos, goarch, ext]] of Object.entries(targets)) {
    execFileSync(
      "go",
      ["build", "-trimpath", "-ldflags", "-s -w", "-o", join(dir, target + ext), "."],
      {
        cwd: here,
        stdio: "inherit",
        env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
      },
    );
    console.log(target, statSync(join(dir, target + ext)).size);
  }
} else {
  const programs = {};
  for (const [target, [, , ext]] of Object.entries(targets)) {
    const file = join(dir, target + ext);
    if (!existsSync(file)) throw Error("缺少程序 " + file);
    const bytes = readFileSync(file);
    programs[target] = {
      url: `https://releases.anypath.org/plugins/${base.id}/${base.version}/${target}${ext}`,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }
  // The settings view is bundled like a web view by the host's author tool.
  const work = mkdtempSync(join(tmpdir(), "fileservice-"));
  for (const name of ["index.html", "settings.js", "style.css"])
    copyFileSync(join(here, name), join(work, name));
  writeFileSync(
    join(work, "manifest.json"),
    JSON.stringify({ ...base, programs }),
  );
  const target = join(dir, "manifest.json");
  execFileSync(
    process.execPath,
    ["--experimental-strip-types", "packages/sdk-js/build.mjs", work, target],
    { cwd: host, stdio: "inherit" },
  );
  console.log("已生成", target);
}
