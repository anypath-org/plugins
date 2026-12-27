// 「代理启动」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"），在
// Chromium 中操作；后端是真实的插件程序，以 -tags fake 构建：不启动任何应用，
// 把要做的事写进数据目录的 fake.log。
// 从主仓库根目录运行：node ../plugins/launcher/local.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const work = mkdtempSync(join(tmpdir(), "launcher-"));
const data = join(work, "data");
mkdirSync(data);
execFileSync("go", ["build", "-tags", "fake", "-o", join(work, "program"), "."], { cwd: join(here, "../launcher-service") });
const discord = join(work, "Electron Discord.exe");
const tool = join(work, "tool.exe");
writeFileSync(discord, "");
writeFileSync(tool, "");
writeFileSync(
  join(data, "fake-installed.json"),
  JSON.stringify([
    { name: "Discord", path: discord, args: "--processStart Discord.exe", flag: true },
    { name: "记事本", path: tool, flag: false },
  ]),
);
const token = randomBytes(16).toString("hex");
const child = spawn(join(work, "program"), [], {
  env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["ignore", "pipe", "inherit"],
});
const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
const local = async (path, init = {}) => {
  const r = await fetch(`http://${address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
  return { status: r.status, body: await r.text() };
};
// What the fake system was asked to do since the last look.
const log = () => {
  const file = join(data, "fake.log");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  rmSync(file, { force: true });
  // Icons are asked for in the background; they are counted apart.
  const lines = text.split("\n").filter(Boolean);
  asked.push(...lines.filter((l) => l.startsWith("icon ")));
  return lines.filter((l) => !l.startsWith("icon ")).map((l) => l + "\n").join("");
};
const asked = [];

const read = reader(here);
const page = (ready) => {
  const bridge = `let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    };`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "main.js", "style.css"]);
  return read("index.html")
    .replace('<link rel="stylesheet" href="style.css" />', () => `<style>${read("style.css")}</style>`)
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
  // Seen toasts are cleared, so the same text can be waited for again.
  const toast = async (text) => {
    await v.locator("#toasts").getByText(text).first().waitFor();
    await v.locator("#toasts").evaluate((n) => n.replaceChildren());
  };

  // No program on this device.
  await open({ platform: "android", local: false });
  await v.getByText("只能在 Windows 或 macOS 电脑上使用", { exact: false }).waitFor();
  assert.equal(await button("添加应用").count(), 0);

  await open({ platform: "windows", local: true });
  await v.getByText("还没有添加应用。").waitFor();
  await v.getByText("还没有代理地址", { exact: false }).waitFor();

  // Add from the installed list: Electron gets the flag.
  await button("添加应用").click();
  await v.getByText("点一个应用填入下面的内容", { exact: false }).waitFor();
  await v.getByLabel("搜索本机应用").fill("disc");
  assert.equal(await v.locator("#found button").count(), 1);
  await shot(tab, "launcher-add");
  await v.locator("#found button").click();
  assert.equal(await v.getByLabel("名称").inputValue(), "Discord");
  assert.equal(await v.getByLabel("应用路径").inputValue(), discord);
  assert.equal(await v.getByLabel("加启动参数", { exact: false }).isChecked(), true);
  await button("添加").click();
  await toast("已添加「Discord」");
  await v.getByText(`${discord} · 启动参数 + 环境变量`).waitFor();
  // Its icon comes from the program, in front of the name.
  await v.locator("#apps li .app-icon img").waitFor();
  assert.match(await v.locator("#apps li .app-icon img").getAttribute("src"), /^data:image\/png;base64,/);

  // Nothing starts without a proxy address.
  await button("启动 · Discord").click();
  await toast("请先填写代理地址");
  assert.equal(log(), "");
  await v.getByLabel("代理地址").fill("nope");
  await button("保存").click();
  await toast("代理地址无效");
  // Typed key by key, as a user does.
  await v.getByLabel("代理地址").fill("");
  await v.getByLabel("代理地址").pressSequentially("127.0.0.1:7890");
  await v.getByLabel("代理地址").press("Enter");
  await toast("已保存代理地址");
  await v.getByText("应用和快捷方式都使用这个地址", { exact: false }).waitFor();

  await button("启动 · Discord").click();
  await toast("已经代理启动「Discord」");
  assert.equal(log(), "start Discord http://127.0.0.1:7890 flag=true env=true\n");

  // Already running without the proxy: ask, and do nothing on cancel.
  writeFileSync(join(data, "fake-running"), discord);
  await button("启动 · Discord").click();
  await v.getByText("需要退出后重新打开才会走代理", { exact: false }).waitFor();
  await shot(tab, "launcher-running");
  await button("取消").click();
  assert.equal(log(), "");
  await button("启动 · Discord").click();
  await button("退出并重新打开").click();
  await toast("已经代理启动「Discord」");
  assert.equal(log(), "quit Discord\nstart Discord http://127.0.0.1:7890 flag=true env=true\n");

  // A typed path: the program tells whether it needs the flag; a missing
  // path is refused and the form stays.
  await button("添加应用").click();
  await v.getByLabel("名称").fill("工具");
  await v.getByLabel("应用路径").fill(join(work, "missing.exe"));
  await button("添加").click();
  await v.getByText("找不到这个应用", { exact: false }).waitFor();
  await v.getByLabel("应用路径").fill(tool);
  await v.getByLabel("应用路径").press("Tab");
  assert.equal(await v.getByLabel("加启动参数", { exact: false }).isChecked(), false);
  await v.getByLabel("设置代理环境变量", { exact: false }).uncheck();
  await button("添加").click();
  await v.getByText("至少选一种").waitFor();
  await v.getByLabel("设置代理环境变量", { exact: false }).check();
  await button("添加").click();
  await toast("已添加「工具」");
  // Asked once per app, however often the list is drawn again.
  await v.locator("#apps li .app-icon img").nth(1).waitFor();
  log();
  assert.deepEqual(asked, ["icon Discord", "icon 工具"]);
  await v.getByText(`${tool} · 环境变量`).waitFor();
  // Saved without the flag although it is Electron: pointed out, fixed in one click.
  await button("修改 · Discord").click();
  await v.getByLabel("加启动参数", { exact: false }).uncheck();
  await button("保存").click();
  await toast("已保存");
  await v.getByText("只设环境变量时界面不会走代理", { exact: false }).waitFor();
  assert.equal(await v.locator("#apps .warn").count(), 1, "只提示 Electron 应用");
  await shot(tab, "launcher-flag-missing");
  await button("加上启动参数 · Discord").click();
  await toast("已为「Discord」加上启动参数");
  assert.equal(await v.locator("#apps .warn").count(), 0);
  await v.getByText(`${discord} · 启动参数 + 环境变量`).waitFor();

  // A terminal with a command.
  await button("添加终端").click();
  assert.equal(await v.getByLabel("应用路径").isVisible(), false);
  await v.getByLabel("打开后执行的命令", { exact: false }).fill("codex");
  await button("添加").click();
  await toast("已添加「代理终端」");
  await button("启动 · 代理终端").click();
  await toast("已打开「代理终端」");
  assert.equal(log(), "start 代理终端 http://127.0.0.1:7890 flag=false env=true\n");

  // Desktop shortcut: made, renamed with the app, removed with it.
  await button("创建桌面快捷方式 · Discord").click();
  await toast("桌面上已创建「Discord（代理）」");
  assert.ok(existsSync(join(data, "desktop", "Discord（代理）.lnk")));
  await shot(tab, "launcher-list");
  await button("修改 · Discord").click();
  assert.equal(await v.getByLabel("搜索本机应用").isVisible(), false);
  await v.getByLabel("名称").fill("");
  await v.getByLabel("名称").pressSequentially("聊天");
  await v.getByLabel("名称").press("Enter");
  await toast("已保存");
  assert.ok(!existsSync(join(data, "desktop", "Discord（代理）.lnk")));
  assert.ok(existsSync(join(data, "desktop", "聊天（代理）.lnk")));
  await button("删除快捷方式 · 聊天").click();
  await toast("已删除桌面快捷方式");
  await button("创建桌面快捷方式 · 聊天").click();
  await toast("桌面上已创建「聊天（代理）」");

  await tab.setViewportSize({ width: 360, height: 800 });
  await shot(tab, "launcher-narrow");
  assert.equal(await v.locator("html").evaluate((n) => n.scrollWidth <= n.clientWidth), true, "横向溢出");
  await button("修改 · 工具").click();
  await shot(tab, "launcher-edit-narrow");
  assert.equal(await v.locator("html").evaluate((n) => n.scrollWidth <= n.clientWidth), true, "横向溢出");
  await button("取消").click();

  await button("移除 · 聊天").click();
  await v.getByText("它的桌面快捷方式也会删除", { exact: false }).waitFor();
  await button("移除").click();
  await toast("已移除「聊天」");
  assert.ok(!existsSync(join(data, "desktop", "聊天（代理）.lnk")));
  assert.equal(JSON.parse((await local("state")).body).apps.length, 2);

  // Cleared: the address of the host is used again, here none.
  await v.getByLabel("代理地址").fill("");
  await button("保存").click();
  await toast("已清除");
  await v.getByText("还没有代理地址", { exact: false }).waitFor();
  await english(tab, "launcher", { data: ["代理终端"] });
  assert.deepEqual(errors, []);
  console.log("launcher local ok");
} finally {
  await browser.close();
  child.kill();
}
