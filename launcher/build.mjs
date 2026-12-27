// Builds the 代理启动 native plugin: the view in this directory and the
// program in ../launcher-service. Usage: see ../native.mjs.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, reader } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = reader(here);
export const names = ["index.html", "language.js", "en.js", "main.js", "style.css"];
if (process.argv[1] === fileURLToPath(import.meta.url))
  build({
    program: join(here, "../launcher-service"),
    manifest: JSON.parse(read("manifest.json")),
    files: Object.fromEntries(names.map((name) => [name, read(name)])),
    // Starting applications is only done on Windows and macOS.
    only: ["windows-x64", "macos-arm64", "macos-x64"],
    gui: true,
  });
