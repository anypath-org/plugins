// The real program and a local WebDAV server for the browser tests.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { files } from "./assemble.mjs";

export const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
export const { chromium } = createRequire(join(host, "web/package.json"))("playwright");

async function run(program, args, env) {
  const child = spawn(program, args, { env, stdio: ["ignore", "pipe", "inherit"] });
  const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
  const stop = () => new Promise((done) => (child.exitCode !== null || child.signalCode ? done() : (child.once("exit", done), child.kill())));
  return { address, stop };
}

export async function start() {
  const work = mkdtempSync(join(tmpdir(), "drives-"));
  const cwd = join(here, "../drives-service");
  for (const [name, path] of [["program", "."], ["dav", "./testdata/dav"]])
    execFileSync("go", ["build", "-o", join(work, name), path], { cwd });
  const dir = join(work, "remote"),
    data = join(work, "data");
  mkdirSync(dir);
  mkdirSync(data);
  const server = await run(join(work, "dav"), [dir], process.env);
  const token = randomBytes(16).toString("hex");
  // A proxy nobody listens on: drives that use it fail, loopback does not.
  const proxy = { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "localhost,127.0.0.1" };
  const program = await run(join(work, "program"), [], {
    ...process.env,
    ...proxy,
    ANYPATH_DATA: data,
    ANYPATH_TOKEN: token,
    ANYPATH_LISTEN: "127.0.0.1:0",
  });
  const base = `http://${program.address}`;
  const request = (path, init = {}) =>
    fetch(base + path, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token, "X-AnyPath-Peer": "session" } });
  const local = async (path, init = {}) => {
    const r = await request("/local/" + path, init);
    return { status: r.status, body: await r.text() };
  };
  return {
    dav: { url: `http://${server.address}/`, dir, stop: server.stop },
    base,
    token,
    // As the host answers anypath.local.
    local,
    // What the view lists.
    drive: async () => (await request(`/svc/drives/v1/${JSON.parse((await local("drives")).body).key}/`)).json(),
    // What other devices get.
    other: async (path) => (await request("/svc/drives/v1/" + path)).status,
    stop: async () => {
      await program.stop();
      await server.stop();
    },
  };
}

// openLocal puts the view into a frame isolated as by the host, with a
// stand-in for the host bridge whose local requests reach the real program.
// The result opens the view, with or without a program on this machine.
export async function openLocal(tab, local, directory = null) {
  const parts = files();
  const page = (hasLocal) => {
    let html = parts["index.html"].replace('<link rel="stylesheet" href="style.css" />', () => `<style>${parts["style.css"]}</style>`);
    for (const name of ["logic.js", "product.js", "main.js", "local.js", "downloads.js"])
      html = html.replace(`<script src="${name}"></script>`, () => `<script>${parts[name]}</script>`);
    const bridge = `let n = 0; const waiting = new Map();
      addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
      window.anypath = {
        ready: Promise.resolve({ platform: "macos", mesh: true, local: ${hasLocal} }),
        devices: async () => [],
        pickDirectory: async () => ${JSON.stringify(directory)},
        local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
      };`;
    return html.replace("<script>", () => `<script>${bridge}</script><script>`);
  };
  await tab.exposeFunction("toProgram", local);
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) =>
      e.source.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*"),
    ),
  );
  return (hasLocal) => tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(hasLocal));
}
