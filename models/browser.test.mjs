// 「模型价格」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的
// 内容策略），在 Chromium 中操作；价格、汇率和空间的同步数据都是模拟的。
// 从主仓库根目录运行：node ../plugins/models/browser.test.mjs（SHOTS=<目录> 保存截图，
// DATA=<models.dev 的 api.json> 用真实数据只截图）
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sample } from "./sample.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));
const out = join(mkdtempSync(join(tmpdir(), "models-")), "plugin.json");
execFileSync(process.execPath, ["--experimental-strip-types", "packages/sdk-js/build.mjs", here, out], { cwd: host });
const { html } = JSON.parse(readFileSync(out, "utf8"));

// 空间上的收藏，两个页面当作两台设备。
const space = { value: "", revision: 0, offline: false, tabs: new Set(), slow: 0 };
const doc = () => ({ value: space.value, revision: space.revision, time: Date.now() });
async function synced(op, value, revision) {
  if (space.slow) await new Promise((r) => setTimeout(r, space.slow));
  if (op === "get") return { ...doc(), ...(space.offline ? { offline: true } : {}) };
  if (revision !== space.revision) return { ok: false, ...doc() };
  space.value = value;
  space.revision++;
  for (const t of space.tabs) t.evaluate((d) => document.querySelector("iframe").contentWindow.postMessage({ changed: d }, "*"), doc()).catch(() => {});
  return { ok: true, revision: space.revision, time: Date.now() };
}
const net = { data: JSON.stringify(process.env.DATA ? JSON.parse(readFileSync(process.env.DATA, "utf8")) : sample()), rates: '{"rates":{"CNY":7}}', down: false, asked: [] };

const dark = ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [];
async function open({ theme = "", width = 1100, title = { height: 56, left: 0, right: 138 }, store = { text: "" } } = {}) {
  const tab = await browser.newPage({ viewport: { width, height: 820 }, locale: "zh-CN" });
  tab.setDefaultTimeout(6000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await tab.route(/^https:/, (r) => {
    const url = r.request().url();
    net.asked.push(url);
    const headers = { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" };
    if (net.down) return r.abort();
    if (url === "https://models.dev/api.json") return r.fulfill({ body: net.data, headers });
    if (url === "https://anypath.org/data/rates.json" && net.rates) return r.fulfill({ body: net.rates, headers });
    return r.fulfill({ status: 404, headers, body: "" });
  });
  await tab.exposeFunction("toSpace", synced);
  await tab.exposeFunction("toStore", (text) => (text === null ? store.text : ((assert(text.length <= 65536), (store.text = text)), "")));
  const bridge = `(() => { let n = 0, listen; const waiting = new Map();
    addEventListener("message", (e) => { if (e.data.changed) listen?.(e.data.changed); else waiting.get(e.data.n)?.(e.data.r); });
    const send = (m) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, ...m }, "*"); });
    window.anypath = {
      titleBar: async (left, right) => { window.free = [left, right]; for (const [k, v] of Object.entries(${JSON.stringify(title)})) document.documentElement.style.setProperty("--anypath-title-" + k, v + "px"); return null; },
      ready: Promise.resolve({ platform: "windows" }),
      storage: { get: () => send({ store: null }), set: (text) => send({ store: text }) },
      sync: { get: () => send({ sync: "get" }), set: (value, revision) => send({ sync: "set", value, revision }), onChange: (f) => { listen = f; } },
    }; })()`;
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate((text) => {
    const f = document.querySelector("iframe");
    addEventListener("message", async (e) => {
      const { n, sync, value, revision, store } = e.data;
      f.contentWindow.postMessage({ n, r: sync ? await window.toSpace(sync, value, revision) : await window.toStore(store) }, "*");
    });
    f.srcdoc = text;
  }, await prepare(html.replace("</head>", () => `<style>${theme}</style></head>`), bridge));
  space.tabs.add(tab);
  const view = tab.frameLocator("iframe");
  return {
    tab,
    view,
    store,
    click: (name) => view.getByRole("button", { name, exact: true }).click(),
    go: (name) => view.getByRole("tab", { name, exact: true }).click(),
    choose: (name) => view.getByRole("radio", { name, exact: true }).check(),
    row: (name) => view.locator("section:not([hidden]) tr").filter({ has: view.getByRole("button", { name, exact: true }) }),
    names: () => view.locator("section:not([hidden]) .name").allTextContents(),
    sees: (t) => view.getByText(t).first().waitFor(),
    fits: async () => assert.ok(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth), "超出宽度"),
  };
}
const shot = async (w, name) => process.env.SHOTS && (await w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }));
const until = async (check) => {
  for (let i = 0; !(await check()); i++) {
    assert(i < 100, String(check));
    await new Promise((r) => setTimeout(r, 30));
  }
};

try {
  const [a, b] = await Promise.all([open(), open({ theme: dark, width: 390, title: { height: 56, left: 52, right: 0 } })]);
  if (process.env.DATA) {
    await Promise.all([a, b].map((w) => w.view.locator(".name").first().waitFor()));
    await a.choose("$"), await shot(a, "real-prices"), await shot(b, "real-narrow");
    await a.view.getByLabel("搜索模型或厂商").fill("opus 5.6");
    await a.click("Claude Opus 5.6"), await a.sees("各平台报价"), await shot(a, "real-detail");
    await a.go("算费用"), await shot(a, "real-costs");
    console.log(await a.names());
    await b.view.getByLabel("搜索模型或厂商").fill("glm-5.4");
    await b.click("GLM-5.4"), await b.sees("各平台报价"), await shot(b, "real-narrow-detail"), await b.fits();
  } else {
    // 列表：人民币是换算的，切到美元是原价；筛选、排序、搜索
    await a.row("Claude Opus 9").waitFor();
    assert.deepEqual(await a.names(), ["Claude Opus 9", "DeepSeek V9 Flash", "GPT-9", "GLM-9", "Claude Old 4.5"]);
    await until(async () => /¥28.*¥140.*¥1\.4/.test(await a.row("Claude Opus 9").textContent()));
    await a.sees("人民币按汇率换算，为约数");
    await shot(a, "prices");
    await a.choose("$");
    assert.match(await a.row("Claude Opus 9").textContent(), /\$4.*\$20.*\$0\.2.*100 万/);
    await a.view.getByLabel("排序").selectOption("input");
    assert.equal((await a.names())[0], "DeepSeek V9 Flash");
    await a.view.getByLabel("厂商", { exact: true }).selectOption("zhipu");
    assert.deepEqual(await a.names(), ["GLM-9"]);
    await a.view.getByLabel("厂商", { exact: true }).selectOption("");
    const query = a.view.getByLabel("搜索模型或厂商");
    await query.click();
    await a.tab.keyboard.type("claude opus");
    assert.deepEqual(await a.names(), ["Claude Opus 9", "Claude Opus 3"]);
    assert.match(await a.row("Claude Opus 3").textContent(), /即将停用/);
    await query.fill("mystery");
    assert.match(await a.row("Mystery").textContent(), /最低价：Cheap Cloud/);
    await query.fill("没有的");
    await a.sees("没有找到");
    await query.fill("");

    // 标题栏：不压窗口按钮，空处告诉宿主
    const bar = await a.view.locator("body").evaluate((b) => {
      const at = (q) => b.querySelector(q).getBoundingClientRect().toJSON();
      return { free: window.free, tabs: at("#tabs"), currency: at("#currency"), width: innerWidth };
    });
    assert.ok(bar.currency.right <= bar.width - 138 && bar.free[0] >= bar.tabs.right && bar.free[1] <= bar.currency.left + 1 && bar.free[1] - bar.free[0] > 100, JSON.stringify(bar));

    // 详情：两个站点、分档、平台从低到高、远低于官方价；Esc 回到那一行
    await a.click("GLM-9");
    await a.sees("官方价 · 国内站");
    await a.sees("官方价 · 国际站");
    await a.tab.keyboard.press("Escape");
    assert.equal(await a.view.locator(".name:focus").textContent(), "GLM-9");
    await a.click("GPT-9");
    await a.sees("超过 20 万");
    await shot(a, "detail-tiers");
    await a.click("返回列表");
    await a.row("Claude Opus 9").locator("td").nth(1).click();
    const offers = a.view.locator(".offers tbody tr");
    assert.equal(await offers.count(), 15);
    assert.match(await offers.first().textContent(), /Cheap Cloud.*远低于官方价/);
    assert.equal(await a.view.getByText("官方", { exact: true }).count(), 1);
    await a.choose("按输出价");
    assert.equal(await a.view.locator("[name=order]:focus").getAttribute("value"), "output");
    await a.view.getByRole("button", { name: /^再显示/ }).click();
    assert.equal(await offers.count(), 32);
    await a.click("复制价格页地址");
    await a.sees("已复制");
    await shot(a, "detail");

    // 收藏：同步到另一台；两台同时收藏都保留
    await a.click("收藏 Claude Opus 9");
    await b.go("收藏");
    await b.row("Claude Opus 9").waitFor();
    space.slow = 60;
    await a.click("返回列表");
    await b.go("价格");
    await Promise.all([a.click("收藏 GPT-9"), b.click("收藏 GLM-9")]);
    await until(() => JSON.parse(space.value).favorites.length === 3);
    space.slow = 0;
    await a.go("收藏");
    await a.row("GLM-9").waitFor();
    assert.deepEqual((await a.names()).sort(), ["Claude Opus 9", "GLM-9", "GPT-9"]);
    await a.fits();
    await shot(a, "favorites");
    await b.go("收藏");
    await b.fits();
    await shot(b, "narrow-favorites");
    space.offline = true;
    await a.click("取消收藏 GPT-9");
    await a.sees("连不上空间，收藏没有改变");
    space.offline = false;
    await a.click("取消收藏 GPT-9");
    await until(async () => (await a.names()).length === 2);

    // 算费用：逐键输入不丢焦点；分档、超出上下文；填错的恢复
    await a.go("算费用");
    await a.choose("全部在售");
    assert.match(await a.row("Claude Opus 9").textContent(), /\$0\.06.*\$180\.00/);
    const input = a.view.getByLabel("每次输入");
    await input.click();
    await a.tab.keyboard.type("300000");
    assert.match(await a.row("GPT-9").textContent(), /按超过 20 万的价格.*\$1\.22/);
    await a.sees("没有列出：Claude Old 4.5");
    await shot(a, "costs");
    await input.fill("abc");
    assert.equal(await input.getAttribute("aria-invalid"), "true");
    await a.view.getByLabel("缓存命中").click();
    assert.equal(await input.inputValue(), "300,000");
    await a.tab.keyboard.type("50");
    await until(async () => /\$0\.6[45]/.test(await a.row("GPT-9").textContent()));
    await a.choose("我的收藏");
    assert.equal((await a.names()).length, 2);
    await b.go("算费用");
    await b.fits();
    await shot(b, "narrow-costs");
    await b.go("价格");
    await shot(b, "narrow-prices");
    await b.click("GPT-9");
    await b.fits();
    await shot(b, "narrow-detail");

    // 重开：断网时显示缓存，设置都在；重试后恢复
    await until(() => JSON.parse(a.store.text).usage.hit === 50);
    net.down = true;
    const c = await open({ store: a.store });
    await c.sees(/没能读取最新价格：连不上，请检查网络。显示的是 20\d\d-\d\d-\d\d 的官方价/);
    assert.match(await c.row("GPT-9").textContent(), /\$2/);
    await c.click("GPT-9");
    await c.sees("各平台的报价要读到最新数据后显示");
    await shot(c, "offline");
    net.down = false;
    await c.click("重试");
    await c.sees("各平台报价（1）");
    await c.go("算费用");
    assert.equal(await c.view.getByLabel("每次输入").inputValue(), "300,000");
    // 没有汇率时用美元；格式变了要说明
    net.rates = "";
    net.data = "[]";
    const d = await open();
    await d.sees("价格数据的格式变了");
    await d.sees("还没有汇率，暂时显示美元");
    assert.deepEqual([...new Set(net.asked)].sort(), ["https://anypath.org/data/rates.json", "https://models.dev/api.json"]);
  }
  assert.deepEqual(errors, []);
  console.log("Models view passed");
} catch (e) {
  console.log(errors);
  throw e;
} finally {
  await browser.close();
}
