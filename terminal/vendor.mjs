// Bundles xterm.js and its addons into vendor.js and vendor.css, which are
// committed. Run from the AnyPath main repository after changing
// package.json:
//   npm --prefix ../plugins/terminal ci --ignore-scripts
//   node ../plugins/terminal/vendor.mjs [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(process.env.ANYPATH || process.cwd());
// vite's own bundler
const web = createRequire(createRequire(join(host, "web/package.json")).resolve("vite"));
const { rolldown } = await import(pathToFileURL(web.resolve("rolldown")));
const { dependencies } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const names = Object.keys(dependencies);
const entry = "\0entry";
const bundle = await rolldown({
  input: entry,
  plugins: [
    {
      name: "entry",
      resolveId: (id) => (id === entry ? id : names.includes(id) ? join(here, "node_modules", id, "lib", id.split("/")[1] + ".mjs") : null),
      load: (id) =>
        id === entry
          ? `export { Terminal } from "@xterm/xterm"; export { FitAddon } from "@xterm/addon-fit"; export { SearchAddon } from "@xterm/addon-search";
             export { Unicode11Addon } from "@xterm/addon-unicode11"; export { WebLinksAddon } from "@xterm/addon-web-links";`
          : null,
    },
  ],
});
const { output } = await bundle.generate({ format: "iife", name: "Xterm", minify: true });
const licenses = names.map((n) => `${n} ${dependencies[n]}\n${readFileSync(join(here, "node_modules", n, "LICENSE"), "utf8").trim()}`);
const same = [...new Set(licenses.map((l) => l.slice(l.indexOf("\n") + 1)))];
const notice = same.map((text) => licenses.filter((l) => l.endsWith(text)).map((l) => l.slice(0, l.indexOf("\n"))).join(", ") + "\n" + text).join("\n\n");
const out = {
  "vendor.js": `/*!\n${notice}\n*/\n${output[0].code.trim()}\n`,
  "vendor.css": readFileSync(join(here, "node_modules/@xterm/xterm/css/xterm.css"), "utf8"),
};
for (const [name, text] of Object.entries(out)) {
  if (/<\/(script|style)/i.test(text)) throw Error(name + " 不能放进页面");
  if (process.argv[2] === "--check") {
    if (readFileSync(join(here, name), "utf8") !== text) throw Error(name + " 已过期，请运行 vendor.mjs");
  } else writeFileSync(join(here, name), text);
  console.log(name, text.length);
}
