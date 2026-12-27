// Builds the 终端 native plugin: the view in this directory and the program
// in ../terminal-service. Usage: see ../native.mjs.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, reader } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = reader(here);
export const names = ["index.html", "language.js", "en.js", "vendor.js", "themes.js", "main.js", "settings.js", "files.js", "vendor.css", "style.css"];
if (process.argv[1] === fileURLToPath(import.meta.url))
  build({
    program: join(here, "../terminal-service"),
    manifest: JSON.parse(read("manifest.json")),
    files: Object.fromEntries(names.map((name) => [name, read(name)])),
  });
