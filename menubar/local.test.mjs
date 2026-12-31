// 「菜单栏」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"），在 Chromium
// 中操作；后端是真实的插件程序，在 Linux 上用文件代替系统的名单。
// 从主仓库根目录运行：node ../plugins/menubar/local.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { english } from "../english.mjs";
import { mockHotkeys } from "../hotkeys.mock.mjs";
import { reader } from "../native.mjs";
import { names } from "./build.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const data = mkdtempSync(join(tmpdir(), "menubar-"));
const service = join(here, "../menubar-service");
execFileSync("cargo", ["build", "--locked"], { cwd: service, stdio: "inherit" });
const token = randomBytes(16).toString("hex");
async function start() {
  const child = spawn(join(service, "target/debug/menubar-service"), [], {
    env: { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
  return { child, address, ended: new Promise((done) => child.once("exit", done)) };
}
let run = await start();
const local = async (path, init = {}, given = token) => {
  const r = await fetch(`http://${run.address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": given } });
  return { status: r.status, body: await r.text() };
};
const state = async () => JSON.parse((await local("state")).body);
const app = async (id) => (await state()).apps.find((a) => a.id === "com.example." + id);
async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}

const read = reader(here);
const page = (ready) => {
  const bridge = `let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      hotkeys: ${mockHotkeys([{ id: "toggle", title: "展开或收起图标", key: "Ctrl+Alt+B", state: "busy" }])},
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    };`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "hotkeys.js", "main.js", "style.css", "hotkeys.css"]);
  return read("index.html")
    .replace(/<link rel="stylesheet" href="([\w.-]+)" \/>/g, (_, name) => `<style>${read(name)}</style>`)
    .replace("<script src", () => `<script>${bridge}</script><script src`)
    .replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);
};

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png"), fullPage: true }) : null);
try {
  const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  await tab.exposeFunction("toProgram", (path, init) => local(path, init));
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) => e.source.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*")),
  );
  const open = (ready) => tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(ready));
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });

  // 没有程序的设备
  await open({ platform: "windows", local: false });
  await v.getByText("只能在 Mac 上使用", { exact: false }).waitFor();
  await open({ platform: "macos", local: false });
  await v.getByText("插件程序还没有就绪", { exact: false }).waitFor();

  // 授权之前什么也不改
  await open({ platform: "macos", local: true });
  await v.getByText("需要授权").waitFor();
  assert.equal(await v.locator("#home").isVisible(), false);
  assert.equal((await local("hotkey", { method: "POST", body: '{"action":"toggle"}' })).status, 409);
  await shot(tab, "menubar-permission");
  await button("授权").click();
  await v.getByText("还没有选择要收起的图标").waitFor();
  assert.equal(await v.locator("#permission").isVisible(), false);

  // 运行中的在前；不列 AnyPath 和已经删掉的应用；用户自己关掉的有说明
  const listed = await v.locator("#apps .app > div > span").allTextContents();
  assert.deepEqual(listed, ["Chat", "VPN", "音乐盒", "Idle"]);
  await v.getByText("已在系统设置里关闭", { exact: false }).waitFor();

  // 收起、始终隐藏、展开
  await v.getByLabel("Chat 的图标").selectOption("fold");
  await v.getByLabel("音乐盒 的图标").selectOption("hide");
  await v.getByText("已收起 2 个应用的图标").waitFor();
  await v.getByLabel("自动收起").selectOption("0");
  await button("展开").click();
  await v.getByText("已展开，1 个应用始终隐藏").waitFor();
  assert.equal((await state()).seconds, 0);
  await button("收起").click();
  await v.getByText("已收起 2 个应用的图标").waitFor();
  // 在页面之外切换，页面跟着变
  await local("hotkey", { method: "POST", body: '{"action":"toggle"}' });
  await v.getByText("已展开，1 个应用始终隐藏").waitFor();

  // 自动收起
  await v.getByLabel("自动收起").selectOption("5");
  await v.getByText("已收起 2 个应用的图标").waitFor();

  // 快捷键
  await v.getByText("已被占用", { exact: false }).waitFor();
  await button("修改快捷键 · 展开或收起图标").click();
  await v.getByText("请按下新按键").waitFor();
  await tab.frames().at(-1).evaluate(() => pressHotkey("Ctrl+Alt+M"));
  await v.getByText("Ctrl+Alt+M").waitFor();

  // 无效的请求
  for (const body of ['{"seconds":7}', '{"id":"x","rule":"gone"}']) assert.equal((await local("settings", { method: "PUT", body })).status, 409);
  assert.equal((await local("fold", { method: "POST", body: "{" })).status, 400);
  assert.equal((await local("nothing")).status, 404);
  assert.equal((await local("state", {}, "wrong")).status, 401);

  // 停止时全部恢复，VPN 是用户自己关的，保持关闭；再启动后照旧收起
  const list = () => execFileSync("python3", ["-I", "-c", "import plistlib,sys,json;a=plistlib.load(open(sys.argv[1],'rb'));print(json.dumps({k['bundle']['_0']:v['isAllowed'] for k,v in zip(a[::2],a[1::2]) if 'bundle' in k}))", join(data, "list.plist")], { encoding: "utf8" });
  const on = () => Object.entries(JSON.parse(list())).filter(([, x]) => x).map(([id]) => id.split(".").pop());
  assert.deepEqual(on().sort(), ["app", "gone", "idle"]);
  run.child.kill("SIGINT");
  assert.equal(await run.ended, 0);
  assert.deepEqual(on().sort(), ["app", "chat", "gone", "idle", "music"]);
  run = await start();
  await until("再次收起", () => on().length === 3);
  // 被强制结束后也知道哪些是自己关的
  run.child.kill("SIGKILL");
  await run.ended;
  assert.equal(on().length, 3);
  run = await start();
  assert.equal((await app("chat")).off, false);
  run.child.kill("SIGINT");
  await run.ended;
  assert.equal(on().length, 5);
  run = await start();

  // 名单格式变了：报错，不写入
  await until("收起", () => on().length === 3);
  const good = execFileSync("cat", [join(data, "list.plist")]);
  writeFileSync(join(data, "list.plist"), "another format");
  await v.getByText("系统的菜单栏设置和预期不同", { exact: false }).waitFor();
  await local("hotkey", { method: "POST", body: '{"action":"toggle"}' });
  assert.equal(execFileSync("cat", [join(data, "list.plist")], { encoding: "utf8" }), "another format");
  writeFileSync(join(data, "list.plist"), good);
  await v.getByText("已收起 2 个应用的图标").waitFor();

  for (const [name, width, scheme] of [["wide", 1000, "light"], ["dark", 1000, "dark"], ["narrow", 360, "light"]]) {
    const colors = { bg: "#11171d", paper: "#1a222b", text: "#e8edf2", muted: "#93a1af", line: "#2b3641", accent: "#35c4a5", "on-accent": "#06221c" };
    await v.locator("html").evaluate((n, c) => {
      n.style.colorScheme = c ? "dark" : "light";
      for (const [k, x] of Object.entries(c ?? {})) n.style.setProperty("--anypath-" + k, x);
      if (!c) n.removeAttribute("style");
    }, scheme === "dark" ? colors : null);
    await tab.setViewportSize({ width, height: 800 });
    assert.ok(await v.locator("html").evaluate((n) => n.scrollWidth <= n.clientWidth), "没有横向滚动");
    await shot(tab, "menubar-" + name);
  }
  await english(tab, "menubar", { data: ["音乐盒"] });
  assert.deepEqual(errors, []);
  console.log("menubar local ok");
} finally {
  await browser.close();
  run.child.kill();
}
