// Builds the 网盘 native plugin: the view from assemble.mjs and the program
// in ../drives-service. Usage: see ../native.mjs.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../native.mjs";
import { files, manifest } from "./assemble.mjs";

build({
  program: join(dirname(fileURLToPath(import.meta.url)), "../drives-service"),
  manifest: manifest(),
  files: files(),
});
