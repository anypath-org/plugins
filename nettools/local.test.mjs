// 「网络工具箱」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的内容
// 策略），在 Chromium 中操作；后端是真实的插件程序，网络是模拟的。
// 从主仓库根目录运行：node ../plugins/nettools/local.test.mjs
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

const work = mkdtempSync(join(tmpdir(), "nettools-"));
execFileSync("go", ["build", "-tags", "fake", "-o", join(work, "program"), "."], { cwd: join(here, "../nettools-service") });
const token = randomBytes(16).toString("hex");
const child = spawn(join(work, "program"), [], {
  env: { ...process.env, ANYPATH_DATA: join(work, "data"), ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const address = (await lines.next()).value;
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
    go: (name) => view.getByRole("tab", { name, exact: true }).click(),
    row: (text) => view.locator("section:not([hidden]) tbody tr").filter({ hasText: text }),
    has: async (where, text) => where.filter({ hasText: text }).first().waitFor(),
    wide: () => view.locator("html").evaluate((e) => e.scrollWidth > e.clientWidth),
  };
}
const shot = (w, name) => (process.env.SHOTS ? w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);

const until = async (check) => {
  for (let i = 0; !(await check()); i++) {
    assert(i < 150, String(check));
    await new Promise((r) => setTimeout(r, 40));
  }
};

try {
  const [a, b] = await Promise.all([open(), open({ theme: dark, width: 390, title: { height: 56, left: 52, right: 0 } })]);
  // 概况：两条线路的出口和网站
  const card = (w, name) => w.view.locator("#exits .card").filter({ hasText: name });
  await a.has(card(a, "直连出口"), "203.0.113.5中国 上海 电信");
  await a.has(card(a, "代理出口"), "198.51.100.7日本");
  assert.match(await card(a, "代理出口").textContent(), /经 127\.0\.0\.1:7890/);
  assert.ok(!(await a.view.locator("body").textContent()).includes("secret"));
  await a.has(a.row("google.com"), /超时\d+ ms/);
  await a.has(a.row("baidu.com"), /\d+ ms\d+ ms/);
  assert.equal(await a.row("google.com").locator(".better").count(), 1);
  await until(async () => !(await a.view.locator("#sites").textContent()).includes("…"));
  await shot(a, "routes");
  await a.click("编辑");
  await a.view.getByRole("textbox", { name: "要比较的网站" }).fill("example.com\nftp://x");
  await a.click("保存");
  await a.has(a.view.locator("#box .error"), "网址无效");
  await a.view.getByRole("textbox", { name: "要比较的网站" }).fill("example.com\nhttp://claude.ai/x");
  await a.click("保存");
  await a.has(a.row("example.com"), /\d+ ms/);
  assert.equal(await a.view.locator("#sites tbody tr").count(), 2);

  // IP 查询：从出口 IP 进入、域名的几个地址、局域网地址、查不到
  const info = a.view.locator("#ip-out");
  await a.click("查询 198.51.100.7");
  await a.has(info, "198.51.100.7复制这是保留地址，不在公网上使用");
  const ask = async (text) => (await a.view.getByLabel("IP 或域名").fill(text), await a.tab.keyboard.press("Enter"));
  await ask("https://site.example/a");
  await a.has(info, "8.8.8.8复制位置美国 加利福尼亚州 山景城服务商Google LLC所属网络AS15169类型机房或云服务反向域名dns.google");
  assert.deepEqual(await info.locator(".chip").allTextContents(), ["8.8.8.8", "114.114.114.114", "2001:4860:4860::8888"]);
  await shot(a, "ip");
  await a.click("114.114.114.114");
  await a.has(info, "位置中国 江苏省南京市运营商电信服务商China Telecom所属网络AS4134 Chinanet类型宽带或移动网络");
  assert.equal(await info.locator('.chip[aria-pressed="true"]').textContent(), "114.114.114.114");
  await ask("192.168.1.1");
  await a.has(info, "这是局域网地址");
  assert.equal(await info.locator(".chip").count(), 0);
  await ask("1.2.3.4");
  await a.has(info, "今天查得太多");
  await ask("a b");
  await a.has(info, "请输入 IP 或域名");

  // 标题栏
  const bar = await a.view.locator("body").evaluate((x) => ({ free: window.free, tabs: x.querySelector("#tabs").getBoundingClientRect().right }));
  assert.ok(bar.free[0] >= bar.tabs && bar.free[1] <= 1100 - 138 + 1 && bar.free[1] - bar.free[0] > 100, JSON.stringify(bar));

  // 延迟：统计丢包，可以停
  await a.go("延迟");
  await a.view.getByLabel("主机").pressSequentially("example.com");
  await a.tab.keyboard.press("Enter");
  await a.has(a.view.locator("#ping-out"), "192.0.2.10，ICMP，共 4 次，最近一次：超时");
  await a.has(a.view.locator("#ping-out"), "丢包25 %");
  await shot(a, "ping");
  await a.click("停止");
  const at = await a.view.locator("#ping-out").textContent();
  await a.tab.waitForTimeout(1300);
  assert.equal(await a.view.locator("#ping-out").textContent(), at);
  await a.view.getByLabel("主机").fill("nowhere.example");
  await a.click("开始");
  await a.has(a.view.locator(".toast"), "没有这个域名");
  await a.view.getByRole("button", { name: "开始", exact: true }).waitFor();
  await a.view.getByLabel("主机").fill("a:0");
  await a.click("开始");
  await a.has(a.view.locator(".toast"), "端口无效");

  // DNS：并排，一个超时不影响其他；自己的服务器
  await a.go("DNS");
  await a.view.getByLabel("域名", { exact: true }).pressSequentially("example.com");
  await a.tab.keyboard.press("Enter");
  const group = (w, text) => w.view.locator(".group").filter({ hasText: text });
  const sum = a.view.locator("#dns-out .sum");
  await a.has(sum, "有 2 种结果");
  await a.has(group(a, "系统"), /^198\.18\.0\.9这是代理软件给的虚拟地址.*系统\d+ ms$/);
  await a.has(group(a, "阿里"), /^192\.0\.2\.1192\.0\.2\.2阿里\d+ ms腾讯\d+ msCloudflare\d+ ms$/);
  await a.has(group(a, "Google"), /^超时Google$/);
  assert.equal(await a.view.getByTitle("223.5.5.5").textContent().then((t) => t.slice(0, 2)), "阿里");
  await shot(a, "dns");
  // 点记录类型就查；都没有时只说一次，结果一致时合成一组
  const kind = (name) => a.view.getByRole("radio", { name });
  await kind("CNAME").check();
  await a.has(sum, "没有 CNAME 记录5 个服务器都这样回答");
  assert.equal(await group(a, "").count(), 1);
  assert.ok(!(await group(a, "").textContent()).includes("没有"));
  await shot(a, "dns-none");
  await kind("NS").check();
  await a.has(sum, "结果一致4 个服务器这样回答，1 个没有回答");
  await a.has(group(a, "系统"), /^ns1\.example\.comns2\.example\.com系统.*Cloudflare\d+ ms$/);
  await kind("AAAA").focus();
  await a.tab.keyboard.press("ArrowLeft");
  await a.has(sum, "有 2 种结果");
  await a.click("添加解析服务器");
  await a.view.getByRole("textbox", { name: "自己的解析服务器" }).pressSequentially("9.9.9.9");
  await a.click("保存");
  await a.click("查询");
  await a.has(sum, "有 3 种结果");
  await a.has(group(a, "自己的"), /^没有这个域名自己的\d+ ms$/);
  await a.view.getByRole("button", { name: "修改解析服务器" }).waitFor();
  await a.view.getByLabel("域名", { exact: true }).fill("a b");
  await a.click("查询");
  await a.has(a.view.locator(".toast"), "域名无效");

  // 测速：过程、结果、停止、几个测速点对照
  await a.go("测速");
  const point = (name) => a.view.getByRole("radio", { name, exact: true });
  await a.click("开始测速");
  await a.view.getByRole("button", { name: "停止" }).waitFor();
  await shot(a, "speed-running");
  await a.view.getByRole("button", { name: "重新测速" }).waitFor();
  assert.match(await a.view.locator("#speed-out").textContent(), /延迟[\d.]+ ms下载[\d.]+ Mbps此时延迟 \d+ ms上传[\d.]+ Mbps此时延迟 \d+ ms/);
  await a.has(a.view.locator("#speed-hint"), /用掉流量 \d+ MB。用苹果/);
  await a.has(a.view.locator("#speed-verdict"), /占满时延迟从 \d+ ms 升到 \d+ ms/);
  assert.ok(await a.view.locator("#speed-table").isHidden());
  await point("代理").check();
  assert.ok(await a.view.getByLabel("不限流量").isHidden());
  await a.click("开始测速");
  await a.view.getByRole("button", { name: "重新测速" }).waitFor();
  await a.has(a.view.locator("#speed-hint"), "测速点：Cloudflare 东京。");
  await a.has(a.view.locator("#speed-table"), /国内\d+ ms[\d.]+ Mbps[\d.]+ Mbps代理\d+ ms/);
  await shot(a, "speed");
  await point("国外").check();
  await a.click("开始测速");
  await a.click("停止");
  await a.has(a.view.locator(".toast"), "已停止");
  assert.ok(await point("自己的").isHidden());
  await a.click("添加自己的下载地址");
  await a.view.getByRole("textbox", { name: "自己的下载地址" }).fill("https://speed.example/big");
  await a.click("保存");
  await a.has(a.view.locator("#speed-hint"), "直连下载 https://speed.example/big");
  await a.click("开始测速");
  await a.view.getByRole("button", { name: "重新测速" }).waitFor();
  assert.match(await a.view.locator("#speed-out").textContent(), /^下载[\d.]+ Mbps\s*$/);
  await point("国内").check();
  await a.view.getByLabel("不限流量").check();
  await until(async () => JSON.parse((await local("state")).body).settings.all === true);
  await a.go("DNS");
  await a.go("测速");
  assert.ok(await a.view.getByLabel("不限流量").isChecked());

  // 手机宽度的窗口
  for (const [name, id] of [["概况", "routes"], ["IP 查询", "ip"], ["延迟", "ping"], ["DNS", "dns"], ["测速", "speed"]]) {
    await b.go(name);
    if (id === "ip") (await b.view.getByLabel("IP 或域名").fill("site.example"), await b.tab.keyboard.press("Enter"), await b.has(b.view.locator("#ip-out"), "dns.google"));
    if (id === "dns") (await b.view.getByLabel("域名", { exact: true }).fill("example.com"), await b.click("查询"), await b.has(b.view.locator("#dns-out .sum"), "种结果"));
    assert.ok(!(await b.wide()), name + "超出宽度");
    await shot(b, "narrow-" + id);
  }
  const phone = await open({ ready: { local: false, platform: "android" } });
  await phone.has(phone.view.locator("#unsupported"), "只能在 Windows、macOS 或 Linux 电脑上使用");
  await english(a.tab, "nettools");
  assert.deepEqual(errors, []);
  console.log("Network tools view passed");
} catch (e) {
  console.log(errors);
  throw e;
} finally {
  await browser.close();
  child.kill();
}
