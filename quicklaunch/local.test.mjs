// 「启动器」在 Linux 上的完整测试：真实的服务和窗口两个进程，应用是假的（src/sys/fake.rs），
// 插件页放进与宿主相同的隔离框架，在 Chromium 中操作。窗口需要 X11：
//   cd <主仓库> && xvfb-run -a node ../plugins/quicklaunch/local.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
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
const data = mkdtempSync(join(tmpdir(), "quicklaunch-"));
const service = join(here, "../quicklaunch-service");
execFileSync("cargo", ["build", "--locked", "--features", "drive"], { cwd: service, stdio: "inherit" });
const program = join(service, "target/debug/quicklaunch-service");
const token = randomBytes(16).toString("hex");
const file = (name) => join(data, name);
const text = (name) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
const json = (name) => JSON.parse(text(name) || "{}");

async function start(from = program) {
  const child = spawn(from, [], {
    env: { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0", HTTPS_PROXY: "http://127.0.0.1:1", QUICKLAUNCH_IDLE: "2" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
  return { child, address, ended: new Promise((done) => child.once("exit", done)) };
}
async function until(what, f, ms = 15000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}
let run = await start();
const local = async (path, init = {}, given = token) => {
  const r = await fetch(`http://${run.address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": given } });
  return { status: r.status, body: await r.text() };
};
const send = (path, method, value) => local(path, { method, body: JSON.stringify(value) });
const hotkey = () => send("hotkey", "POST", { action: "toggle" });
// 直接和窗口进程说话；没有窗口进程时得到 null
const ask = (value) =>
  new Promise((done) => {
    const at = json("window.json");
    if (!at.port) return done(null);
    const s = createConnection(at.port, "127.0.0.1", () => s.write(JSON.stringify({ secret: at.secret, ...value }) + "\n"));
    let got = "";
    s.on("data", (d) => (got += d));
    s.on("close", () => done(got ? JSON.parse(got) : null));
    s.on("error", () => done(null));
  });
const win = () => ask({ do: "state" });
const input = (...list) => ask({ do: "input", input: list });
const visible = (on) => until(on ? "窗口打开" : "窗口关闭", async () => (await win())?.visible === on);

const read = reader(here);
const page = (ready) => {
  const bridge = `let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      pickDirectory: async () => "/fake/我的项目",
      hotkeys: ${mockHotkeys([{ id: "toggle", title: "打开或关闭启动器", key: "Ctrl+Alt+K", state: "busy" }])},
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    };`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "hotkeys.js", "apps.js", "main.js", "style.css", "hotkeys.css"]);
  return read("index.html")
    .replace(/<link rel="stylesheet" href="([\w.-]+)" \/>/g, (_, name) => `<style>${read(name)}</style>`)
    .replace("<script src", () => `<script>${bridge}</script><script src`)
    .replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);
};

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png"), fullPage: true }) : null);
try {
  // 启动后窗口进程在后台准备好，不显示，也拿不到插件的凭据和代理
  const first = await until("窗口进程", win);
  assert.equal(first.visible, false);
  assert.ok(!first.env.some((k) => /^ANYPATH|_proxy$/i.test(k)), first.env.join());
  await until("应用", async () => (await win()).names.length === 5);

  // 快捷键开关；查找、组字、打开、收藏、分组、计算
  await hotkey();
  await visible(true);
  await input(["compose", "w'x"]);
  assert.deepEqual((await win()).names, ["微信"]);
  if (process.env.SHOTS) await ask({ do: "shot", file: join(process.env.SHOTS, "quicklaunch-window.png") });
  await input(["compose", ""], ["text", "wechat"], ["enter"]);
  await visible(false);
  await until("打开微信", () => text("opened.log") === "/fake/WeChat\n");
  await hotkey();
  await visible(true);
  let now = await win();
  assert.equal(now.query, "", "再次打开时是空的");
  assert.equal(now.names[0], "微信", "用过的在前");
  // 右键只打开菜单，选了才改变；分组用搜索框起名
  await input(["menu", 2]);
  let after = await win();
  assert.deepEqual([after.names, after.menu.map((l) => l[0])], [now.names, ["打开", "收藏", "新建分组…", ...(now.names[2] === "Visual Studio Code" || now.names[2] === "Broken" ? ["卸载…"] : [])]]);
  if (process.env.SHOTS) await ask({ do: "shot", file: join(process.env.SHOTS, "quicklaunch-menu.png") });
  await input(["pick", "收藏"]);
  assert.equal((await win()).names[0], now.names[2]);
  assert.deepEqual((await win()).parts, ["收藏", "常用", "全部"]);
  await input(["text", "wechat"], ["menu", 0], ["pick", "新建分组…"], ["text", "聊天"], ["enter"]);
  after = await win();
  assert.deepEqual([after.visible, after.query, after.parts], [true, "", ["收藏", "聊天", "全部"]]);
  assert.deepEqual(json("usage.json").groups, [{ name: "聊天", apps: ["WeChat"] }]);
  await input(["heading", 1], ["pick", "改名…"], ["all"], ["text", "联系"], ["enter"]);
  assert.deepEqual((await win()).parts, ["收藏", "联系", "全部"]);
  await input(["text", "128*0.85"]);
  assert.equal((await win()).names[0], "108.8");
  // 打不开时重新出现并说明
  await input(["all"], ["text", "broken"], ["enter"]);
  await until("说明", async () => ((s) => s?.visible && s.query === "")(await win()));
  await hotkey();
  await visible(false);
  // 点图标：打开，再点关闭
  const click = () => execFileSync(file("bin/quicklaunch"), [], { env: { PATH: process.env.PATH, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY ?? "", HOME: process.env.HOME } });
  click();
  await visible(true);
  assert.equal((await win()).pid, first.pid, "只有一个窗口进程");
  click();
  await visible(false);

  // 插件页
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
  await open({ platform: "android", local: false });
  await v.getByText("只能在 Windows 和 Mac 电脑上使用", { exact: false }).waitFor();
  await open({ platform: "windows", local: false });
  await v.getByText("插件程序还没有就绪", { exact: false }).waitFor();

  await open({ platform: "windows", local: true });
  await v.getByText("固定到任务栏", { exact: false }).first().waitFor();
  assert.equal(await button("添加到程序坞").isVisible(), false);
  await shot(tab, "quicklaunch-windows");
  await open({ platform: "macos", local: true });
  await button("添加到程序坞").click();
  await v.getByText("已在程序坞里", { exact: false }).waitFor();
  assert.equal(await button("添加到程序坞").isVisible(), false);
  await button("打开启动器").click();
  await visible(true);
  await hotkey();
  await visible(false);

  // 图标样式：换了就写入，重新打开后还在；窗口进程换成新的
  const art = (name) => v.getByRole("button", { name, exact: true, pressed: true });
  await art("渐变").waitFor();
  assert.equal(text("启动器.icon"), "gradient");
  assert.ok(await v.locator("#arts img").evaluateAll((all) => all.length === 4 && all.every((i) => i.naturalWidth > 0)));
  const old = (await win()).pid;
  await button("彩色").click();
  await art("彩色").waitFor();
  assert.equal(await v.locator("#arts [aria-pressed=true]").count(), 1);
  assert.deepEqual([text("启动器.icon"), json("settings.json").art], ["colorful", "colorful"]);
  await until("换成新的窗口进程", async () => ((w) => w && w.pid !== old && !w.visible)(await win()));
  assert.equal((await send("art", "PUT", { id: "../x" })).status, 400);
  await shot(tab, "quicklaunch-art");

  // 图标：移除后快捷键仍可用，再添加
  await button("移除图标").click();
  await v.getByText("没有独立图标", { exact: false }).waitFor();
  assert.ok(!existsSync(file("启动器.icon")));
  assert.equal(await v.locator("#arts").isVisible(), false);
  await hotkey();
  await visible(true);
  await hotkey();
  await button("添加图标").click();
  await button("移除图标").waitFor();
  assert.ok(existsSync(file("启动器.icon")));

  // 自定义条目
  await button("添加").click();
  await v.getByLabel("名称").fill("代码仓库");
  await v.getByLabel("网址或完整路径").fill("github.com");
  await v.getByLabel("短名（可选）").fill("gh");
  await button("保存").click();
  await v.getByText("请填写 http 或 https 开头", { exact: false }).waitFor();
  await shot(tab, "quicklaunch-form");
  await v.getByLabel("网址或完整路径").fill("https://github.com");
  await button("保存").click();
  await v.getByText("https://github.com").waitFor();
  await button("添加").click();
  await button("选择文件夹").click();
  await until("名称", async () => (await v.getByLabel("名称").inputValue()) === "我的项目");
  await v.getByLabel("短名（可选）").fill("GH");
  await button("保存").click();
  await v.getByText("短名已用于「代码仓库」").waitFor();
  await v.getByLabel("短名（可选）").fill("");
  await v.getByLabel("短名（可选）").press("Enter");
  await v.getByText("/fake/我的项目").waitFor();
  await hotkey();
  await visible(true);
  await input(["text", "gh"], ["enter"]);
  await until("打开网址", () => text("opened.log").endsWith("https://github.com\n"));
  assert.ok(!text("opened.log").includes("secret"));
  await button("修改 代码仓库").click();
  await v.getByLabel("名称").fill("仓库");
  await button("保存").click();
  await button("删除 我的项目").click();
  await until("只剩一个", async () => (await v.locator("#items .setting").count()) === 1);
  await button("删除 仓库").waitFor();
  assert.deepEqual(json("settings.json").items.map((i) => [i.name, i.alias]), [["仓库", "gh"]]);

  // 应用管理：列表、占用空间、图标、排序和查找
  const names = () => v.locator("#list .app > div > span").allTextContents();
  await v.getByRole("tab", { name: "应用管理" }).click();
  await v.getByText("5 个应用，共占用", { exact: false }).waitFor();
  await until("测出占用空间", async () => /MB/.test(await v.locator(".app", { hasText: "Broken" }).locator(".size").textContent()));
  await until("图标", async () => (await v.locator("#list img[src^='data:image/png']").count()) === 5);
  assert.deepEqual(await names(), ["AnyPath", "Broken", "Microsoft Visual Studio Code", "Pages", "微信"]);
  await v.getByLabel("排序").selectOption("size");
  assert.equal((await names())[0], "微信");
  assert.equal(await button("卸载 AnyPath").count(), 0, "自己不能在这里卸载");
  await shot(tab, "quicklaunch-apps");
  await v.getByLabel("搜索应用").pressSequentially("腾讯");
  assert.deepEqual(await names(), ["微信"]);
  // 取消、点空白处都不卸载
  await button("卸载 微信").click();
  await v.getByText("会移到废纸篓", { exact: false }).waitFor();
  await shot(tab, "quicklaunch-uninstall");
  await button("取消").click();
  await button("卸载 微信").click();
  await tab.mouse.click(20, 500);
  await v.locator("#confirm").waitFor({ state: "hidden" });
  assert.equal(text("removed"), "");
  await v.getByLabel("搜索应用").fill("");
  // 失败时说明原因
  await button("卸载 Broken").click();
  await v.locator("#yes").click();
  await v.getByText("未能卸载：拒绝访问").waitFor();
  // 自带的卸载程序：启动器到前面说明，页面等它完成
  await button("卸载 Microsoft Visual Studio Code").click();
  await v.locator("#yes").click();
  await visible(true);
  await v.getByText("卸载程序已打开", { exact: false }).waitFor();
  await input(["escape"]);
  await visible(false);
  appendFileSync(file("removed"), "Code\n");
  await v.getByText("已卸载 Microsoft Visual Studio Code").waitFor();
  assert.ok(!(await names()).includes("Microsoft Visual Studio Code"));
  // 需要管理员密码的：交给访达，页面等它移走
  await button("卸载 Pages").click();
  await v.getByText("移走它需要管理员密码", { exact: false }).waitFor();
  await v.locator("#yes").click();
  await v.getByText("已在访达里选中它", { exact: false }).waitFor();
  await shot(tab, "quicklaunch-finder");
  appendFileSync(file("removed"), "Pages\n");
  await v.getByText("已卸载 Pages").waitFor();
  // 在小窗口里右键卸载，要再确认一次
  await hotkey();
  await visible(true);
  await input(["text", "wx"], ["menu", 0], ["pick", "卸载…"]);
  assert.deepEqual((await win()).menu.map((l) => l[0]), ["取消", "确认卸载「微信」"]);
  if (process.env.SHOTS) await ask({ do: "shot", file: join(process.env.SHOTS, "quicklaunch-window-uninstall.png") });
  assert.ok(!text("removed").includes("WeChat"));
  await input(["pick", "确认卸载「微信」"]);
  await until("卸载后不再列出", async () => (await win()).names.length === 0);
  assert.ok(text("removed").includes("WeChat"));
  await hotkey();
  await visible(false);
  // 被卸载的不能再卸载，也不能卸载列表以外的东西
  assert.equal((await send("apps/remove", "POST", { id: "WeChat" })).status, 409);
  assert.equal((await send("apps/remove", "POST", { id: "AnyPath" })).status, 409);
  assert.equal((await send("apps/remove", "POST", { id: "/etc" })).status, 409);
  writeFileSync(file("removed"), "");
  await v.getByRole("tab", { name: "启动器" }).click();

  await v.getByText("已被占用", { exact: false }).waitFor();
  await button("修改快捷键 · 打开或关闭启动器").click();
  await v.getByText("请按下新按键").waitFor();
  await tab.frames().at(-1).evaluate(() => pressHotkey("Ctrl+Alt+M"));
  await v.getByText("Ctrl+Alt+M").waitFor();

  // 无效的请求
  assert.equal((await send("items", "PUT", { id: "gone", name: "a", target: "https://a" })).status, 409);
  assert.equal((await send("icon", "PUT", {})).status, 400);
  assert.equal((await local("open", { method: "POST", body: "{" })).status, 400);
  assert.equal((await local("nothing")).status, 404);
  assert.equal((await local("state", {}, "wrong")).status, 401);
  const at = json("window.json");
  assert.equal(await ask({ do: "state", secret: "0".repeat(at.secret.length) }), null);

  // 界面换成英文，窗口跟着换
  await local("state", { headers: { "Accept-Language": "en" } });
  assert.equal(json("settings.json").english, true);
  await hotkey();
  await visible(true);
  assert.equal((await win()).word, "All");
  if (process.env.SHOTS) await ask({ do: "shot", file: join(process.env.SHOTS, "quicklaunch-window-en.png") });
  await hotkey();
  await local("state", { headers: { "Accept-Language": "zh" } });

  // 服务停止，窗口进程一起结束；AnyPath 没有运行时点图标也能打开，关闭后闲置一阵结束
  run.child.kill("SIGINT");
  assert.equal(await run.ended, 0);
  await until("窗口进程结束", async () => !(await win()));
  spawn(file("bin/quicklaunch"), [], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: process.env.HOME, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY ?? "", QUICKLAUNCH_IDLE: "2" } });
  await visible(true);
  await until("应用", async () => (await win()).names.length >= 6);
  assert.deepEqual((await win()).parts.slice(0, 2), ["收藏", "联系"], "分组保留");
  await input(["escape"]);
  await until("闲置后结束", async () => !(await win()));

  // 服务被强制结束，窗口进程也结束
  run = await start();
  const second = await until("窗口进程", win);
  run.child.kill("SIGKILL");
  await run.ended;
  await until("窗口进程结束", async () => !(await win()));

  // 更新：新程序换掉固定位置的旧程序，窗口进程也换新
  run = await start();
  const third = await until("窗口进程", win);
  assert.notEqual(third.pid, second.pid);
  run.child.kill("SIGKILL");
  const next = file("next");
  execFileSync("cp", [program, next]);
  appendFileSync(next, "\n");
  run = await start(next);
  await until("换成新的", async () => {
    const w = await win();
    return w && w.pid !== third.pid;
  });
  assert.ok(readFileSync(file("bin/quicklaunch")).equals(readFileSync(next)));

  await refresh();
  async function refresh() {
    await open({ platform: "macos", local: true });
    await button("打开启动器").waitFor();
  }
  for (const [name, width, scheme] of [["wide", 1000, "light"], ["dark", 1000, "dark"], ["narrow", 360, "light"]]) {
    const colors = { bg: "#11171d", paper: "#1a222b", text: "#e8edf2", muted: "#93a1af", line: "#2b3641", accent: "#35c4a5", "on-accent": "#06221c" };
    await v.locator("html").evaluate((n, c) => {
      n.style.colorScheme = c ? "dark" : "light";
      for (const [k, x] of Object.entries(c ?? {})) n.style.setProperty("--anypath-" + k, x);
      if (!c) n.removeAttribute("style");
    }, scheme === "dark" ? colors : null);
    await tab.setViewportSize({ width, height: 800 });
    assert.ok(await v.locator("html").evaluate((n) => n.scrollWidth <= n.clientWidth), "没有横向滚动");
    await shot(tab, "quicklaunch-" + name);
  }
  await english(tab, "quicklaunch", { data: ["仓库", "我的项目", "启动器", "微信", "腾讯"] });
  assert.deepEqual(errors, []);
  console.log("quicklaunch local ok");
} catch (e) {
  for (const p of browser.contexts().flatMap((c) => c.pages())) await shot(p, "quicklaunch-failed");
  throw e;
} finally {
  await browser.close();
  run.child.kill("SIGINT");
  await run.ended;
}
