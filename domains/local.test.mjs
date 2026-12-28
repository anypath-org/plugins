// 「域名」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的内容
// 策略），在 Chromium 中操作；后端是真实的插件程序，注册局和价格服务是模拟的。
// 从主仓库根目录运行：node ../plugins/domains/local.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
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

const work = mkdtempSync(join(tmpdir(), "domains-"));
execFileSync("go", ["build", "-tags", "fake", "-o", join(work, "program"), "."], { cwd: join(here, "../domains-service") });
const token = randomBytes(16).toString("hex");
const child = spawn(join(work, "program"), [], {
  env: { ...process.env, ANYPATH_DATA: join(work, "data"), ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const address = (await lines.next()).value;
// 改变模拟的网络，并取回到目前为止问过什么、打开过什么。
const net = async (change = {}) => (child.stdin.write(JSON.stringify(change) + "\n"), JSON.parse((await lines.next()).value));
const local = async (path, init = {}) => {
  const r = await fetch(`http://${address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
  return { status: r.status, body: await r.text() };
};

const read = reader(here);
const page = (theme, title, ready) => {
  const bridge = `(() => { let n = 0; const waiting = new Map();
    addEventListener("message", (e) => waiting.get(e.data.n)?.(e.data.r));
    window.anypath = {
      titleBar: async (left, right) => { window.free = [left, right]; for (const [k, v] of Object.entries(${JSON.stringify(title)})) document.documentElement.style.setProperty("--anypath-title-" + k, v + "px"); return null; },
      ready: Promise.resolve(${JSON.stringify(ready)}),
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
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
async function open({ theme = "", width = 1100, title = { height: 56, left: 0, right: 138 }, ready = { local: true, platform: "windows" } } = {}) {
  const tab = await browser.newPage({ viewport: { width, height: 820 }, locale: "zh-CN" });
  tab.setDefaultTimeout(8000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await tab.exposeFunction("toProgram", local);
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate(
    (html) => {
      const f = document.querySelector("iframe");
      addEventListener("message", async (e) => f.contentWindow.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*"));
      f.srcdoc = html;
    },
    await page(theme, title, ready),
  );
  const view = tab.frameLocator("iframe");
  return {
    tab,
    view,
    click: (name) => view.getByRole("button", { name, exact: true }).click(),
    row: (domain) => view.locator(".item").filter({ has: view.getByRole("button", { name: domain, exact: true }) }),
    ask: async (text) => {
      await view.getByLabel("名字或域名").fill(text);
      await tab.keyboard.press("Enter");
    },
    has: async (where, text) => where.filter({ hasText: text }).first().waitFor(),
    wide: () => view.locator("html").evaluate((e) => e.scrollWidth > e.clientWidth),
  };
}
const shot = (w, name) => (process.env.SHOTS ? w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);

try {
  const a = await open();
  await a.view.getByText("输入一个名字").first().waitFor();
  await shot(a, "empty");

  // 一个名字对照所选后缀；价格按标准价取最低，券另外写
  await a.ask("anypath");
  await a.has(a.view.locator("#progress"), "12 个中 12 个可注册");
  assert.equal(await a.view.locator(".item").count(), 12);
  const cn = a.row("anypath.cn");
  await a.has(cn, "可注册");
  await a.has(cn, "首年最低¥12");
  await a.has(cn, "用券 ¥9.9");
  await a.has(cn, "先便宜网，续费 ¥88.5");
  await a.has(cn, "续费最低¥35");
  await a.has(cn, "Steady Names");
  await shot(a, "search");

  // 已注册、保留、没查到；写了后缀的排在最前
  await a.ask("https://www.taken-name.com.cn/index");
  await a.has(a.row("taken-name.com.cn"), "已注册");
  assert.equal(await a.view.locator(".item .name").first().textContent(), "taken-name.com.cn");
  await a.has(a.row("taken-name.com.cn"), "2027-01-20 到期");
  await a.has(a.row("taken-name.com.cn"), "阿里云计算有限公司（万网）");
  await a.has(a.row("taken-name.com"), "Example Registrar");
  await shot(a, "taken");

  // 一批
  await a.view.getByLabel("名字或域名").fill("abc.cn\nreserved.cn，broken.com broken.cn taken.cn\n例子.中国");
  await a.click("查询");
  await a.has(a.view.locator("#progress"), "6 个中 2 个可注册");
  await a.has(a.row("reserved.cn"), "不能直接注册");
  for (const d of ["broken.com", "broken.cn"]) {
    await a.has(a.row(d), "没查到");
    assert.ok(!(await a.row(d).textContent()).includes("可注册"));
  }
  await a.view.getByRole("button", { name: "重新查询 broken.cn" }).click();
  await a.has(a.row("broken.cn"), "没查到");
  await a.has(a.row("例子.中国"), "首年最低");
  await shot(a, "batch");
  await a.view.getByLabel("只看可注册").check();
  assert.equal(await a.view.locator(".item").count(), 2);
  await a.view.getByLabel("只看可注册").uncheck();

  // 无效的输入
  await a.ask("a_b.com");
  await a.has(a.view.locator(".toast"), "域名无效");
  assert.equal(await a.view.locator(".item").count(), 6);

  // 详情：排序、优惠、官网
  await a.click("abc.cn");
  await a.has(a.view.locator("#detail"), ".cn 各家价格");
  const firstShop = () => a.view.locator(".prices tbody tr td").first().textContent();
  assert.equal(await firstShop(), "先便宜网");
  assert.equal(await a.view.locator(".prices tbody tr").count(), 3);
  await a.view.getByRole("radio", { name: "续费" }).check();
  assert.equal(await firstShop(), "Steady Names");
  assert.ok(await a.view.getByRole("radio", { name: "续费" }).evaluate((e) => e === document.activeElement), "重画后焦点丢失");
  await a.has(a.view.locator("#detail"), "哪煮米（nazhumi.com）");
  await shot(a, "detail");
  await a.click("有券网 首年优惠，用券后 ¥9.9");
  await a.has(a.view.locator("#box"), "仅限新用户；限用 1 次；截止 2027-01-31");
  await a.click("复制优惠码 NEW-1");
  await a.has(a.view.locator(".toast"), "已复制");
  await shot(a, "coupon");
  await a.click("关闭");
  await a.click("打开Steady Names官网");
  await a.click("打开有券网官网");
  await a.has(a.view.locator(".toast"), "没有这家注册商的网址");
  assert.deepEqual((await net()).opened, ["https://steady.example/x?a=1&b=2"]);
  await a.tab.keyboard.press("Escape");
  await a.view.locator("#results").waitFor();

  // 收藏
  await a.click("收藏 taken.cn");
  await a.click("收藏 abc.cn");
  await a.view.getByRole("button", { name: "取消收藏 abc.cn" }).waitFor();
  await a.click("taken.cn");
  await a.has(a.view.locator(".facts"), "2020-01-02");
  await shot(a, "detail-taken");

  // 重新打开：收藏还在，立即显示上次的结果
  const b = await open({ width: 560, title: { height: 56, left: 78, right: 0 }, theme: dark });
  await b.view.getByRole("tab", { name: "收藏" }).click();
  await b.has(b.row("taken.cn"), "2027-01-20 到期");
  assert.equal(await b.view.locator(".item .name").first().textContent(), "abc.cn");
  await b.has(b.row("abc.cn"), "首年最低");
  assert.ok(!(await b.wide()), "页面比窗口宽");
  await shot(b, "narrow-favorites");
  await b.click("abc.cn");
  await b.has(b.view.locator("#detail"), "官网");
  assert.ok(!(await b.wide()), "页面比窗口宽");
  await shot(b, "narrow-detail");
  await b.click("返回");
  await b.click("取消收藏 abc.cn");
  await b.row("abc.cn").waitFor({ state: "detached" });

  // 后缀：增减，无效的说明原因
  await b.view.getByRole("tab", { name: "查询" }).click();
  await b.click("后缀（12）");
  await shot(b, "suffixes");
  await b.view.getByLabel("其他后缀").pressSequentially(".nosuchtld");
  await b.click("添加");
  await b.click("保存");
  await b.has(b.view.locator("#box .error"), "没有这个后缀：nosuchtld");
  await b.view.getByLabel(".nosuchtld").uncheck();
  for (const s of ["com", "net", "ai", "io", "dev", "app", "me", "xyz", "top"]) await b.view.getByLabel("." + s, { exact: true }).uncheck();
  await b.view.getByLabel("其他后缀").fill("co.uk");
  await b.click("保存");
  await b.view.getByRole("button", { name: "后缀（4）" }).waitFor();

  // 价格服务不可用时照常查询；恢复后可重试
  await net({ PricesDown: true });
  await b.ask("another");
  await b.has(b.view.locator("#progress"), "4 个中 4 个可注册");
  await b.has(b.row("another.co.uk"), "价格服务暂时不可用");
  await shot(b, "narrow-search");
  const { asked } = await net({ PricesDown: false });
  await b.view.getByRole("button", { name: "重新读取 .co.uk 的价格" }).click();
  await b.has(b.row("another.co.uk"), "首年最低");

  // 完整域名没有发给价格服务
  const shop = asked.filter((x) => x.startsWith("www.nazhumi.com"));
  assert.ok(shop.length > 5);
  for (const x of shop) assert.doesNotMatch(x, /anypath|taken|abc|broken|another|example/);

  // 标题栏：不压住窗口按钮，空着的一段可以拖动
  for (const [w, right] of [
    [a, 1100 - 138],
    [b, 560],
  ]) {
    const [l, r] = await w.view.locator("html").evaluate(() => window.free);
    assert.ok(r <= right && r - l > 60, `可拖动的一段 ${l}–${r}`);
  }
  const dk = await open({ theme: dark });
  await dk.ask("anypath");
  await dk.has(dk.view.locator("#progress"), "4 个中 4 个可注册");
  await dk.has(dk.row("anypath.cn"), "首年最低");
  await shot(dk, "dark");

  const phone = await open({ ready: { local: false, platform: "android" } });
  await phone.has(phone.view.locator("#unsupported"), "只能在 Windows、macOS 或 Linux 电脑上使用");

  await english(a.tab, "domains");
  assert.deepEqual(errors, []);
  console.log("通过");
} finally {
  await browser.close();
  child.kill();
}
