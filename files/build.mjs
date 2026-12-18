// Builds the 文件 native plugin: the view in this directory and the program
// in ../files-service. Usage: see ../native.mjs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, name), "utf8");
build({
  program: join(here, "../files-service"),
  manifest: JSON.parse(read("manifest.json")),
  files: Object.fromEntries(
    ["index.html", "logic.js", "product.js", "main.js", "local.js", "sync.js", "style.css"].map((name) => [name, read(name)]),
  ),
});
