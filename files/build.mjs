// Builds the 文件 native plugin: the view in this directory and the program
// in ../files-service. Usage: see ../native.mjs.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, reader } from "../native.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = reader(here);
build({
  program: join(here, "../files-service"),
  manifest: JSON.parse(read("manifest.json")),
  files: Object.fromEntries(
    ["index.html", "language.js", "en.js", "logic.js", "product.js", "main.js", "local.js", "sync.js", "style.css"].map((name) => [name, read(name)]),
  ),
});
