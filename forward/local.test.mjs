// 「端口转发」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的内容
// 策略），在 Chromium 中操作；两台设备是两个真实的插件程序，设备间通道是模拟的。
// 从主仓库根目录运行：node ../plugins/forward/local.test.mjs（SHOTS=<目录> 保存截图）
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { names } from "./build.mjs";
import { reader } from "../native.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));
const id = (c) => c.repeat(32);
const [laptop, home, nas] = [id("a"), id("b"), id("c")];

// 设备间通道：/d/<设备>/forward/… → 那台设备的程序
const programs = {};
let route = "direct",
  away = false;
const listen = async (server) => (await new Promise((r) => server.listen(0, "127.0.0.1", r)), server.address().port);
const way = createServer((req, res) => {
  const [, , device, ...rest] = req.url.split("/");
  const to = programs[device];
  if (!to || away) return res.writeHead(502).end("设备未连接");
  const [address, port] = to.address.split(":");
  const out = request({ host: address, port, method: req.method, path: "/svc/" + rest.join("/"), headers: { ...req.headers, "x-anypath-token": to.token, "x-anypath-peer": laptop } }, (r) => {
    res.writeHead(r.statusCode, { ...r.headers, "x-anypath-route": route });
    res.flushHeaders();
    r.pipe(res);
    r.on("error", () => res.destroy());
  });
  out.on("error", () => res.destroy());
  res.on("close", () => out.destroy());
  req.pipe(out);
});
const peers = `http://127.0.0.1:${await listen(way)}`;
// 每次新建连接；fetch 会沿用旧的
const get = (at) =>
  new Promise((done, fail) =>
    request(`http://${at}`, { agent: false }, async (r) => {
      let text = "";
      for await (const b of r) text += b;
      done(text);
    })
      .on("error", fail)
      .end(),
  );
const work = mkdtempSync(join(tmpdir(), "forward-"));
execFileSync("go", ["build", "-o", join(work, "program"), "."], { cwd: join(here, "../forward-service") });
const children = [];
async function device(who) {
  const token = "token-" + who[0];
  const env = { ...process.env, ANYPATH_DATA: join(work, who), ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0", ANYPATH_PEERS: peers, ANYPATH_PEERS_TOKEN: "x" };
  const child = spawn(join(work, "program"), [], { env, stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  const address = (await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next()).value;
  programs[who] = { address, token, exec: (...args) => execFileSync(join(work, "program"), args, { env, encoding: "utf8" }) };
}
await Promise.all([device(laptop), device(home)]);
const site = createServer((req, res) => res.end("家里的后台 " + req.url));
const sitePort = await listen(site);

let devices = [
  { id: laptop, name: "笔记本", platform: "windows", online: true, self: true, services: ["forward"], route: "local" },
  { id: home, name: "家里的服务器", platform: "server", online: true, self: false, services: ["files", "forward"], route: "direct" },
  { id: nas, name: "旧电脑", platform: "windows", online: false, self: false, services: ["forward"], route: "" },
  { id: id("d"), name: "没装的", platform: "macos", online: true, self: false, services: ["files"], route: "" },
];
const opened = [];
async function toHost(who, op, path, init = {}) {
  if (op === "devices") return devices;
  if (path === "browse") return opened.push(JSON.parse(init.body).use.offer), { status: 200, body: '{"ok":true}' };
  const to = programs[who];
  const r = await fetch(`http://${to.address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": to.token } });
  return { status: r.status, body: await r.text() };
}

const read = reader(here);
const page = (theme, title, ready) => {
  const bridge = `(() => { let n = 0; const waiting = new Map();
    addEventListener("message", (e) => waiting.get(e.data.n)?.(e.data.r));
    const ask = (op, path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, op, path, init }, "*"); });
    window.anypath = {
      titleBar: async (left, right) => { window.free = [left, right]; for (const [k, v] of Object.entries(${JSON.stringify(title)})) document.documentElement.style.setProperty("--anypath-title-" + k, v + "px"); return null; },
      ready: Promise.resolve(${JSON.stringify(ready)}),
      devices: () => ask("devices"),
      local: (path, init) => ask("local", path, init),
    }; })()`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "main.js", "style.css"]);
  const html = read("index.html")
    .replace('<link rel="stylesheet" href="style.css" />', () => `<style>${theme}</style><style>${read("style.css")}</style>`)
    .replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);
  return prepare(html, bridge);
};
const dark = ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [];
async function open({ who = laptop, theme = "", width = 1100, title = { height: 56, left: 0, right: 138 }, ready = { local: true, platform: "windows", mesh: true } } = {}) {
  const tab = await browser.newPage({ viewport: { width, height: 760 }, locale: "zh-CN" });
  tab.setDefaultTimeout(8000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await tab.exposeFunction("toHost", (...args) => toHost(who, ...args));
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate(
    (html) => {
      const f = document.querySelector("iframe");
      addEventListener("message", async (e) => f.contentWindow.postMessage({ n: e.data.n, r: await window.toHost(e.data.op, e.data.path, e.data.init) }, "*"));
      f.srcdoc = html;
    },
    await page(theme, title, ready),
  );
  const view = tab.frameLocator("iframe");
  return {
    tab,
    view,
    click: (name) => view.getByRole("button", { name, exact: true }).click(),
    card: (name) => view.locator("#theirs .card").filter({ has: view.getByRole("heading", { name }) }),
    has: async (where, text) => where.filter({ hasText: text }).first().waitFor(),
    wide: () => view.locator("html").evaluate((e) => e.scrollWidth > e.clientWidth),
  };
}
const shot = (w, name) => (process.env.SHOTS ? w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);

try {
  // 刚装好：什么都没开放
  const [a, b] = await Promise.all([open(), open({ who: home, theme: dark, width: 390, title: { height: 56, left: 52, right: 0 }, ready: { local: true, platform: "linux", mesh: true } })]);
  await a.has(a.card("家里的服务器"), "这台设备还没有开放端口");
  await a.has(a.card("旧电脑"), "设备离线");
  await a.has(a.view.locator("#mine"), "没有开放任何端口");
  assert.equal(await a.view.locator("#theirs .card").count(), 2);
  await shot(a, "empty");

  // 在家里的服务器上开放
  const add = async (target, name, kind) => {
    await b.click("开放端口");
    await b.view.getByRole("textbox", { name: "端口" }).fill(target);
    if (name) await b.view.getByRole("textbox", { name: "名称" }).fill(name);
    if (kind) await b.view.getByRole("radio", { name: kind }).check();
  };
  await add("abc", "", "");
  await b.tab.keyboard.press("Enter");
  await b.has(b.view.locator("#box .error"), "请写端口");
  await b.view.getByRole("textbox", { name: "端口" }).fill(String(sitePort));
  await b.view.getByRole("textbox", { name: "名称" }).fill("后台");
  await shot(b, "narrow-dialog");
  await b.tab.keyboard.press("Enter");
  await b.has(b.view.locator("#mine .item"), "后台127.0.0.1:" + sitePort);
  // 命令行也能开放，界面跟着更新
  assert.match(programs[home].exec("open", "192.0.2.1:22", "路由器 SSH"), /已向同账号的其他设备开放/);
  await b.has(b.view.locator("#mine .item"), "路由器 SSH192.0.2.1:22");
  await shot(b, "narrow-mine");
  assert.ok(!(await b.wide()));

  // 在笔记本上使用；同一台机器上测试，原端口被占用，会换一个
  await a.click("刷新");
  await a.has(a.card("家里的服务器"), "直连");
  await a.click("打开网页 后台");
  const row = a.card("家里的服务器").locator(".item").filter({ hasText: "后台" });
  await a.has(row, "在本机使用");
  await a.view.getByRole("button", { name: "停止 后台" }).waitFor();
  assert.equal(opened.length, 1);
  const at = await row.locator("code").textContent();
  assert.match(at, /^127\.0\.0\.1:\d+$/);
  assert.notEqual(at, "127.0.0.1:" + sitePort);
  assert.equal(await get(at + "/x"), "家里的后台 /x");
  await a.has(row, "已传输");
  await a.click("打开网页 后台");
  await a.tab.waitForTimeout(50);
  assert.equal(opened.length, 2);
  await a.click("使用 路由器 SSH");
  await a.has(a.view.locator(".toast"), "已可使用：127.0.0.1:");
  await shot(a, "using");

  // 目标没有运行、对方离线、经服务器、取消开放
  await new Promise((r) => (site.close(r), site.closeAllConnections()));
  await get(at + "/").then(() => assert.fail(), () => {});
  await a.has(row, "对方设备上的服务没有响应");
  route = "server";
  await a.click("刷新");
  await a.has(a.card("家里的服务器"), "经空间服务器，速度和流量受限");
  await b.click("取消开放 后台");
  await b.view.getByRole("button", { name: "取消开放 后台" }).waitFor({ state: "detached" });
  await a.click("刷新");
  await a.has(row, "对方已不再开放这个端口");
  await shot(a, "problems");
  devices = devices.filter((d) => d.id !== home);
  await a.click("刷新");
  await a.has(a.card("家里的服务器"), "找不到这台设备");
  await a.click("停止 后台");
  await a.click("停止 路由器 SSH");
  await a.card("家里的服务器").waitFor({ state: "detached" });
  await get(at + "/").then(() => assert.fail(), () => {});

  // 标题栏
  const bar = await a.view.locator("body").evaluate((x) => ({ free: window.free, name: x.querySelector("h1").getBoundingClientRect().right, button: x.querySelector("#again").getBoundingClientRect().left }));
  assert.ok(bar.free[0] >= bar.name && bar.free[1] <= bar.button && bar.free[1] - bar.free[0] > 300, JSON.stringify(bar));
  const free = await b.view.locator("body").evaluate(() => window.free);
  assert.ok(free[1] - free[0] > 80, JSON.stringify(free));

  await english(a.tab, "forward");
  const plain = await open({ ready: { local: true, platform: "windows", mesh: false } });
  devices = [];
  await plain.click("刷新");
  await plain.has(plain.view.locator("#theirs"), "没有启用设备组网");
  const phone = await open({ ready: { local: false, platform: "android" } });
  await phone.has(phone.view.locator("#unsupported"), "只能在 Windows、macOS 或 Linux 电脑上使用");
  assert.deepEqual(errors, []);
  console.log("Forward view passed");
} catch (e) {
  console.log(errors);
  throw e;
} finally {
  await browser.close();
  for (const c of children) c.kill();
  way.close();
  way.closeAllConnections();
  site.close();
}
