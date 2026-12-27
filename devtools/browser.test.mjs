// 「开发工具箱」的界面放进与宿主相同的隔离框架，在 Chromium 中操作。
// 从主仓库根目录运行：node ../plugins/devtools/browser.test.mjs（SHOTS=<目录> 保存截图）
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));
const out = join(mkdtempSync(join(tmpdir(), "devtools-")), "plugin.json");
execFileSync(process.execPath, ["--experimental-strip-types", "packages/sdk-js/build.mjs", here, out], { cwd: host });
const { html } = JSON.parse(readFileSync(out, "utf8"));

const dark = ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [],
  asked = [];
async function open({ theme = "", width = 1100, title = { height: 56, left: 0, right: 138 }, store = { text: "" } } = {}) {
  const tab = await browser.newPage({ viewport: { width, height: 820 }, locale: "zh-CN", timezoneId: "Asia/Shanghai" });
  tab.setDefaultTimeout(6000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  tab.on("request", (r) => /^(https?|wss?):/.test(r.url()) && asked.push(r.url()));
  await tab.exposeFunction("toStore", (text) => (text === null ? store.text : ((store.text = text), "")));
  const bridge = `(() => { let n = 0; const waiting = new Map();
    addEventListener("message", (e) => waiting.get(e.data.n)?.(e.data.r));
    const send = (m) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, ...m }, "*"); });
    window.anypath = {
      titleBar: async (left, right) => { window.free = [left, right]; for (const [k, v] of Object.entries(${JSON.stringify(title)})) document.documentElement.style.setProperty("--anypath-title-" + k, v + "px"); return null; },
      ready: Promise.resolve({ platform: "windows" }),
      storage: { get: () => send({ store: null }), set: (text) => send({ store: text }) },
      request: async (op) => { if (op !== "qr.scan") throw Error("未声明"); return "扫到的内容"; },
    }; })()`;
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate((text) => {
    const f = document.querySelector("iframe");
    addEventListener("message", async (e) => f.contentWindow.postMessage({ n: e.data.n, r: await window.toStore(e.data.store) }, "*"));
    f.srcdoc = text;
  }, await prepare(html.replace("</head>", () => `<style>${theme}</style></head>`), bridge));
  const view = tab.frameLocator("iframe");
  return {
    tab,
    view,
    store,
    go: (name) => view.getByRole("tab", { name, exact: true }).click(),
    click: (name) => view.getByRole("button", { name, exact: true }).click(),
    set: (label, text) => view.getByRole("textbox", { name: label, exact: true }).fill(text),
    value: (label) => view.getByRole("textbox", { name: label, exact: true }).inputValue(),
    sees: (t) => view.getByText(t).filter({ visible: true }).first().waitFor(),
    row: (name) => view.locator("section:not([hidden]) .values > div").filter({ hasText: name }).locator("code").textContent(),
    fits: async () => assert.ok(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth), "超出宽度"),
  };
}
const shot = async (w, name) => process.env.SHOTS && (await w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }));

try {
  const [a, b] = await Promise.all([open(), open({ theme: dark, width: 390, title: { height: 56, left: 52, right: 0 } })]);
  // JSON
  await a.set("JSON", '{"id":12345678901234567890,"list":[1,2],"a":{"b":"中文"}}');
  assert.equal(await a.value("结果"), '{\n  "id": 12345678901234567890,\n  "list": [\n    1,\n    2\n  ],\n  "a": {\n    "b": "中文"\n  }\n}');
  await a.sees("格式正确，对象，共 3 个键");
  await a.view.getByLabel("按键排序").check();
  await a.view.getByLabel("格式", { exact: true }).selectOption("0");
  assert.equal(await a.value("结果"), '{"a":{"b":"中文"},"id":12345678901234567890,"list":[1,2]}');
  await a.view.getByLabel("格式", { exact: true }).selectOption("2");
  await shot(a, "json");
  await a.set("JSON", '{\n "a": 1,\n}');
  await a.sees("第 3 行第 1 列：末尾多了一个逗号");
  assert.equal(await a.value("结果"), "");

  // 标题栏让开窗口按钮
  const bar = await a.view.locator("body").evaluate((x) => ({ free: window.free, tabs: x.querySelector("#tabs").getBoundingClientRect().right }));
  assert.ok(bar.free[0] >= bar.tabs && bar.free[1] <= 1100 - 138 + 1 && bar.free[1] - bar.free[0] > 100, JSON.stringify(bar));

  // 时间
  await a.go("时间");
  await a.sees("现在的时间");
  await a.set("时间戳或日期", "1700000000000");
  await a.sees("按毫秒识别");
  assert.equal(await a.row("UTC"), "2023-11-14 22:13:20");
  assert.equal(await a.row("时间 +08:00"), "2023-11-15 06:13:20（星期三）");
  await a.view.getByLabel("时区").selectOption("America/New_York");
  assert.equal(await a.row("ISO 8601"), "2023-11-14T17:13:20-05:00");
  await shot(a, "time");
  await a.set("时间戳或日期", "哪天");
  await a.sees("认不出这个时间");

  // 编码
  await a.go("编码");
  await a.set("输入", "你好 <a>");
  assert.equal(await a.value("结果"), Buffer.from("你好 <a>").toString("base64"));
  await a.click("把结果当作输入");
  assert.equal(await a.value("结果"), "你好 <a>");
  await a.set("输入", "iVBORw0KGgo=");
  await a.sees("内容不是文字");
  await a.view.getByLabel("编码方式").selectOption("html");
  await a.set("输入", "&lt;img src=x onerror=alert(1)&gt; &copy; <b>&hellip;</textarea><script>1</script>");
  assert.equal(await a.value("结果"), "<img src=x onerror=alert(1)> © <b>…</textarea><script>1</script>");
  await a.view.getByLabel("编码方式").selectOption("jwt");
  await a.set("输入", [{ alg: "none" }, { sub: "1", exp: 1700000000 }].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join(".") + ".");
  await a.sees(/没有验证签名。到期于 2023-11-15 06:13:20/);
  await shot(a, "jwt");
  await a.view.getByLabel("编码方式").selectOption("digest");
  await a.set("输入", "abc");
  assert.equal(await a.row("MD5"), "900150983cd24fb0d6963f7d28e17f72");
  await a.click("复制SHA-256");
  await a.sees("已复制");
  await shot(a, "digest");

  // 正则：高亮、分组、替换；停得下来，之后照常可用
  await a.go("正则");
  await a.set("正则表达式", "(?<user>\\w+)@(\\w+)");
  await a.set("要匹配的文字", "amy@home, bob@work\n没有");
  await a.sees("2 个匹配");
  assert.deepEqual(await a.view.locator("mark").allTextContents(), ["amy@home", "bob@work"]);
  assert.match(await a.view.locator(".matches li").first().textContent(), /amy@home.*\$<user>.*amy.*\$2.*home/);
  await a.set("替换为", "$2/$<user>");
  assert.equal(await a.value("替换结果"), "home/amy, work/bob\n没有");
  await shot(a, "regex");
  await a.set("正则表达式", "(");
  await a.sees("表达式有误");
  await a.set("要匹配的文字", "a".repeat(40) + "b");
  await a.set("正则表达式", "^(a+)+$");
  await a.sees("回溯太多，已停止");
  await a.set("正则表达式", "b");
  await a.sees("1 个匹配");

  // 二维码
  await a.go("二维码");
  await a.set("二维码内容", "https://anypath.org/");
  await a.view.getByRole("img", { name: "二维码" }).waitFor();
  await shot(a, "qr");
  await a.set("二维码内容", "x".repeat(3000));
  await a.sees(/内容太长/);
  await a.click("识别二维码");
  assert.equal(await a.value("二维码内容"), "扫到的内容");

  // 重开：记得工具和选项，不记得内容
  for (const text of ["扫到的内容", "amy", "12345678901234567890"]) assert.ok(!a.store.text.includes(text));
  const c = await open({ store: a.store });
  await c.view.getByRole("tab", { name: "二维码", selected: true }).waitFor();
  assert.equal(await c.value("二维码内容"), "");
  await c.go("时间");
  assert.equal(await c.view.getByLabel("时区").inputValue(), "America/New_York");

  // 手机宽度
  for (const name of ["JSON", "时间", "编码", "正则", "二维码"]) {
    await b.go(name);
    if (name === "正则") (await b.set("正则表达式", "\\d+"), await b.set("要匹配的文字", "12 和 34"));
    if (name === "二维码") await b.set("二维码内容", "你好");
    await b.fits();
    await shot(b, "narrow-" + name);
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(errors, []);
  console.log("Devtools view passed");
} catch (e) {
  console.log(errors);
  throw e;
} finally {
  await browser.close();
}
