// 「截图」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"），在 Chromium
// 中操作；后端是真实的插件程序，带 drive 功能构建，在 Xvfb 里运行。
// 从主仓库根目录运行：xvfb-run -a node ../plugins/screenshot/local.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { mockHotkeys } from "../hotkeys.mock.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const work = mkdtempSync(join(tmpdir(), "screenshot-"));
const data = join(work, "data");
const other = join(work, "另一个目录");
mkdirSync(data);
mkdirSync(other);
const service = join(here, "../screenshot-service");
execFileSync("cargo", ["build", "--release", "--locked", "--features", "drive"], { cwd: service, stdio: "inherit" });
const token = randomBytes(16).toString("hex");
const child = spawn(join(service, "target/release/screenshot-service"), [], {
  env: { ...process.env, HOME: work, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["ignore", "pipe", "inherit"],
});
const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
const local = async (path, init = {}) => {
  const r = await fetch(`http://${address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
  return { status: r.status, body: await r.text() };
};
const drive = async (body) => JSON.parse((await local("drive", { method: "POST", body: JSON.stringify(body) })).body);
async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}
const overlay = async () => (await drive({})).find((w) => w.kind === "overlay");
const press = async (button) => {
  const [x, y] = await drive({ window: "overlay", find: button });
  await drive({ window: "overlay", input: [["move", x, y], ["down"], ["up"]] });
};

const read = reader(here);
const page = (ready) => {
  const bridge = `let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      hotkeys: ${mockHotkeys([
        { id: "region", title: "区域截图", key: "Ctrl+Alt+A", state: "ok" },
        { id: "long", title: "长截图", key: "Ctrl+Alt+S", state: "busy" },
      ])},
      pickDirectory: () => Promise.resolve(${JSON.stringify(other)}),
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
  await tab.exposeFunction("toProgram", local);
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) => e.source.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*")),
  );
  const open = (ready) => tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(ready));
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });
  const toast = async (text) => {
    await v.locator("#toasts").getByText(text).first().waitFor();
    await v.locator("#toasts").evaluate((n) => n.replaceChildren());
  };

  // 没有程序的设备
  await open({ platform: "android", local: false });
  await v.getByText("只能在 Windows 或 macOS 电脑上使用", { exact: false }).waitFor();
  assert.equal(await button("区域截图").count(), 0);
  await open({ platform: "windows", local: false });
  await v.getByText("插件程序还没有就绪", { exact: false }).waitFor();

  await open({ platform: "macos", local: true });
  await v.getByText("还没有保存过截图。").waitFor();
  await open({ platform: "windows", local: true });
  await v.getByText("还没有保存过截图。").waitFor();

  // 快捷键：在原处改键、取消、停用和恢复默认
  const keys = v.locator("#keys");
  const frame = tab.frames().find((f) => f !== tab.mainFrame());
  await keys.getByText("Ctrl+Alt+A").waitFor();
  await keys.getByText("已被占用", { exact: false }).waitFor();
  assert.equal(await button("恢复默认 · 长截图").count(), 0);
  await button("修改快捷键 · 长截图").click();
  await keys.getByText("请按下新按键").waitFor();
  await keys.getByText("按 Esc 取消").waitFor();
  await frame.evaluate(() => failHotkey("须包含 Ctrl 或 Alt"));
  await keys.getByText("须包含 Ctrl 或 Alt").waitFor();
  await shot(tab, "screenshot-recording");
  await frame.evaluate(() => pressHotkey());
  await keys.getByText("Ctrl+Alt+S").waitFor();
  await keys.getByText("已被占用", { exact: false }).waitFor();
  await button("修改快捷键 · 长截图").click();
  await keys.getByText("请按下新按键").waitFor();
  await frame.evaluate(() => pressHotkey("Ctrl+Alt+L"));
  await keys.getByText("Ctrl+Alt+L").waitFor();
  assert.equal(await keys.getByText("已被占用", { exact: false }).count(), 0);
  await shot(tab, "screenshot-keys");
  await button("恢复默认 · 长截图").click();
  await keys.getByText("Ctrl+Alt+S").waitFor();
  assert.equal(await button("恢复默认 · 长截图").count(), 0);
  await button("快捷键开关 · 区域截图").click();
  await keys.getByText("已停用").waitFor();
  await v.locator("html").dispatchEvent("pointerenter");
  await keys.getByText("已停用").waitFor();

  assert.equal(await v.locator("#permission").isVisible(), false);
  const standard = await v.locator("#dir").textContent();
  assert.match(standard, /AnyPath 截图$/);

  // 目录和格式
  await button("更改").click();
  await toast("已更改保存目录");
  assert.equal(await v.locator("#dir").textContent(), other);
  await v.getByLabel("图片格式").selectOption("jpg");
  await toast("已保存");

  // 默认工具：选好范围后直接能画，改回后和原来一样
  assert.equal(await v.getByLabel("默认工具").inputValue(), "pointer");
  const region = async () => {
    await button("区域截图").click();
    await until("选区界面", overlay);
    await drive({ window: "overlay", input: [["move", 100, 100], ["down"], ["move", 300, 250], ["move", 500, 400], ["up"]] });
    return overlay();
  };
  await v.getByLabel("默认工具").selectOption("arrow");
  await toast("已保存");
  const chosen = await region();
  assert.deepEqual([chosen.sel, chosen.tool, chosen.marks], [[100, 100, 400, 300], "arrow", 0]);
  await drive({ window: "overlay", input: [["move", 200, 200], ["down"], ["move", 300, 300], ["up"]] });
  assert.equal((await overlay()).marks, 1);
  await press("cancel");
  await until("关闭", async () => !(await overlay()));
  assert.equal((await local("settings", { method: "PUT", body: '{"tool":"brush"}' })).status, 400);
  await v.locator("html").dispatchEvent("pointerenter");
  assert.equal(await v.getByLabel("默认工具").inputValue(), "arrow");
  await v.getByLabel("默认工具").selectOption("pointer");
  await toast("已保存");
  assert.equal((await region()).tool, null);
  await drive({ window: "overlay", input: [["escape"]] });
  await until("关闭", async () => !(await overlay()));

  // 默认颜色和粗细：新的截图用它画
  const pick = (name) => v.getByRole("radio", { name, exact: true });
  assert.ok((await pick("红色").isChecked()) && (await pick("中").isChecked()));
  await v.getByLabel("默认工具").selectOption("rect");
  await toast("已保存");
  await pick("蓝色").click();
  await toast("已保存");
  await pick("粗").click();
  await toast("已保存");
  for (const bad of ['{"color":"pink"}', '{"width":9}']) assert.equal((await local("settings", { method: "PUT", body: bad })).status, 400);
  const now = JSON.parse((await local("state")).body);
  assert.deepEqual([now.tool, now.color, now.width], ["rect", "blue", "thick"]);
  await region();
  await drive({ window: "overlay", input: [["move", 200, 200], ["down"], ["move", 250, 250], ["move", 300, 300], ["up"]] });
  await press("save");
  await until("保存", async () => readdirSync(other).length === 1);
  const drawn = join(other, readdirSync(other)[0]);
  // 选区从 (100, 100) 开始，矩形的左边在图里 x = 100，粗 8 像素
  const line = await tab.evaluate(async (b64) => {
    const bmp = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + b64)).blob());
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
    g.drawImage(bmp, 0, 0);
    return [97, 100, 102].map((x) => [...g.getImageData(x, 150, 1, 1).data.slice(0, 3)]);
  }, readFileSync(drawn).toString("base64"));
  for (const p of line) p.forEach((c, i) => assert.ok(Math.abs(c - [30, 118, 230][i]) < 40, String(line)));
  rmSync(drawn);
  // 用方向键连续改动，停在最后一个
  await pick("蓝色").press("ArrowLeft");
  await pick("绿色").press("ArrowLeft");
  await pick("黄色").press("ArrowLeft");
  await until("保存最后一个", async () => JSON.parse((await local("state")).body).color === "red");
  await pick("中").click();
  await v.getByLabel("默认工具").selectOption("pointer");
  await until("都存上", async () => {
    const s = JSON.parse((await local("state")).body);
    return s.tool === null && s.width === "medium";
  });
  assert.ok(await pick("红色").isChecked());
  await v.locator("#toasts").evaluate((n) => n.replaceChildren());

  // 点按钮立即出现选区界面；保存后回到这里就能看到
  assert.equal(await v.getByRole("checkbox").count(), 0);
  await button("全屏截图").click();
  await until("选区界面", overlay, 2000);
  await press("save");
  await until("保存", async () => readdirSync(other).length === 1);
  assert.match(readdirSync(other)[0], /\.jpg$/);
  await v.locator("html").dispatchEvent("pointerenter");
  await v.locator("#recent li img").waitFor();
  assert.ok(await v.locator("#recent li img").evaluate(async (n) => (await n.decode(), n.naturalWidth > 0)));

  await button("区域截图").click();
  await until("选区界面", overlay);
  await drive({ window: "overlay", input: [["escape"]] });
  await until("关闭", async () => !(await overlay()));

  // 图片已经删掉
  rmSync(join(other, readdirSync(other)[0]));
  await v.locator("#recent .thumb").click();
  await v.locator("#toasts .error").waitFor();
  await v.locator("#toasts").evaluate((n) => n.replaceChildren());

  await button("恢复默认").click();
  await toast("已恢复默认目录");
  assert.equal(await v.locator("#dir").textContent(), standard);

  // 没有录屏权限
  writeFileSync(join(data, "fake-denied"), "");
  await v.locator("html").dispatchEvent("pointerenter");
  await v.getByText("需要录屏权限").waitFor();
  await shot(tab, "screenshot-permission");
  await button("区域截图").click();
  await v.locator("#toasts .error").waitFor();
  await button("打开系统设置").click();
  await until("打开系统设置", async () => {
    try {
      return readFileSync(join(data, "fake.log"), "utf8").includes("permission");
    } catch {}
  });
  rmSync(join(data, "fake-denied"));

  // 带图的样子，宽、窄、深色
  await v.locator("#toasts").evaluate((n) => n.replaceChildren());
  for (let i = 0; i < 3; i++) {
    await local("hotkey", { method: "POST", body: '{"action":"full"}' });
    await until("选区界面", overlay);
    await press("save");
    await until("关闭", async () => !(await overlay()));
  }
  await v.locator("html").dispatchEvent("pointerenter");
  await until("三张", async () => (await v.locator("#recent li").count()) === 3);
  for (const [name, width, scheme] of [["wide", 1000, "light"], ["dark", 1000, "dark"], ["narrow", 360, "light"]]) {
    // 宿主把当前主题的颜色交给界面。
    const colors = { bg: "#11171d", paper: "#1a222b", text: "#e8edf2", muted: "#93a1af", line: "#2b3641", accent: "#35c4a5", "on-accent": "#06221c" };
    await v.locator("html").evaluate((n, c) => {
      n.style.colorScheme = c ? "dark" : "light";
      for (const [k, x] of Object.entries(c ?? {})) n.style.setProperty("--anypath-" + k, x);
      if (!c) n.removeAttribute("style");
    }, scheme === "dark" ? colors : null);
    await tab.setViewportSize({ width, height: 800 });
    assert.ok(await v.locator("html").evaluate((n) => n.scrollWidth <= n.clientWidth), "没有横向滚动");
    await shot(tab, "screenshot-" + name);
  }
  await english(tab, "screenshot", { data: ["区域截图", "长截图"] });
  assert.deepEqual(errors, []);
  console.log("screenshot local ok");
} finally {
  await browser.close();
  child.kill();
}
