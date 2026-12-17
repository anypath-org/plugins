// The real program and a local WebDAV server for the browser tests.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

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
  return {
    dav: { url: `http://${server.address}/`, dir, stop: server.stop },
    base,
    token,
    // As the host answers anypath.local.
    local: async (path, init = {}) => {
      const r = await request("/local/" + path, init);
      return { status: r.status, body: await r.text() };
    },
    // What other devices see.
    drive: async () => (await request("/svc/drives/v1/")).json(),
    stop: async () => {
      await program.stop();
      await server.stop();
    },
  };
}
