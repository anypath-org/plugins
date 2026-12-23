// Builds the 邮箱 native plugin: the view in this directory and the program
// in ../mail-service. Usage: see ../native.mjs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, name), "utf8");
export const names = ["index.html", "main.js", "compose.js", "style.css"];
if (process.argv[1] === fileURLToPath(import.meta.url))
  build({
    program: join(here, "../mail-service"),
    manifest: JSON.parse(read("manifest.json")),
    files: Object.fromEntries(names.map((name) => [name, read(name)])),
  });
