// 「RSS 阅读」的界面放进与宿主相同的隔离框架，在 Chromium 中操作。程序是真实的，
// 网上的订阅源、空间的同步数据和设备间通道是模拟的。
// 从主仓库根目录运行：node ../plugins/rss/browser.test.mjs（SHOTS=<目录> 保存截图）
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { view as bundle, reader } from "../native.mjs";
import { names } from "./build.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));

const work = mkdtempSync(join(tmpdir(), "rss-"));
execFileSync("go", ["build", "-tags", "fake", "-o", join(work, "program"), "."], { cwd: join(here, "../rss-service") });
const read = reader(here);
const program = { url: "https://releases.anypath.org/plugins/org.anypath.business.rss/1.0.0/linux-x64", size: 1, sha256: "0".repeat(64) };
bundle({ ...JSON.parse(read("manifest.json")), programs: { "linux-x64": program } }, Object.fromEntries(names.map((n) => [n, read(n)])), join(work, "plugin.json"));
const { html } = JSON.parse(readFileSync(join(work, "plugin.json"), "utf8"));

const token = randomBytes(16).toString("hex");
const child = spawn(join(work, "program"), [], { env: { ...process.env, ANYPATH_DATA: join(work, "data"), ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" }, stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const address = (await lines.next()).value;
const web = async (pages = {}) => (child.stdin.write(JSON.stringify(pages) + "\n"), JSON.parse((await lines.next()).value));
const program_ = async (path, init = {}) => {
  const r = await fetch(`http://${address}${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
  return { status: r.status, body: await r.text() };
};

const now = Date.now();
const post = (n, title, body, hours = n) => `<item><guid>${n}</guid><title>${title}</title><link>https://blog.example/${n}</link><pubDate>${new Date(now - hours * 3600000).toUTCString()}</pubDate><description><![CDATA[${body}]]></description></item>`;
const feed = (title, ...items) => `<rss version="2.0"><channel><title>${title}</title><link>https://blog.example/</link>${items.join("")}</channel></rss>`;
const nasty = `<h1>大标题</h1><p onclick="window.hacked=1">正文 <a href="/about?a=1">关于</a> <a href="javascript:window.hacked=2">坏链接</a></p><script>window.hacked=3</script><img src="http://img.example/a.png" onerror="window.hacked=4"><img src="x" width="1" height="1"><style>body{display:none}</style><iframe src="https://video.example/v"></iframe><form action="/x"><input name=q></form><svg><script>window.hacked=5</script></svg><section><custom-x>自定义<b>粗</b></custom-x></section><pre>code  x</pre><table><tr><td colspan="2">格</td></tr></table>`;
await web({
  "https://blog.example/feed": feed("小明的博客", post(1, "第一篇 &amp;lt;b&amp;gt;", nasty), post(2, "第二篇", "<p>二</p>"), post(3, "第三篇", ""), post(4, "很久以前", "old", 24 * 30)),
  "https://blog.example": '<!doctype html><link rel="alternate" type="application/rss+xml" href="/feed">',
  "https://news.example": '<!doctype html><link rel="alternate" type="application/rss+xml" title="要闻" href="/a"><link rel="alternate" type="application/rss+xml" title="评论" href="/b">',
  "https://news.example/a": feed("新闻要闻", post(11, "新闻一", "x", 0.2), post(12, "新闻二", "x", 5)),
  "https://news.example/b": feed("新闻评论", post(21, "评论一", "x", 6)),
  "https://none.example": "<html>nothing</html>",
  "https://sspai.com/feed": feed("少数派官方", post(41, "派文一", "<p>" + "全文".repeat(400) + "</p>", 5), post(42, "派文二", "<p>" + "全文".repeat(400) + "</p>", 30), ...Array.from({ length: 10 }, (_, i) => post(60 + i, "较早的派文，标题长到需要换行才能放得下，用来检查日期的位置 " + i, "<p>" + "全文".repeat(400) + "</p>", 60 + i * 24))),
  "https://cloud.feedly.com/v3/search/feeds?count=20&locale=zh&query=%E5%81%9A%E9%A5%AD": JSON.stringify({ results: [{ feedId: "feed/https://cook.example/rss", title: "厨房", description: "每天一道菜", subscribers: 12345, velocity: 21, lastUpdated: now }] }),
  "https://cook.example/rss": feed("厨房", post(51, "红烧肉", "x", 3)),
  "http://nas.lan/feed": feed("家里的", post(31, "内网文章", "x", 7)),
});

// 空间上的同步数据；每个页面当作一台设备。
const space = { value: "", revision: 0, down: false, slow: 0, tabs: new Set(), writes: 0 };
const doc = () => ({ value: space.value, revision: space.revision, time: Date.now() });
async function synced(op, value, revision, from) {
  if (space.slow) await new Promise((r) => setTimeout(r, space.slow));
  if (op === "get") return { ...doc(), ...(space.down ? { offline: true } : {}) };
  if (space.down) return { fail: "连不上空间" };
  assert(value.length <= 65536);
  if (revision !== space.revision) return { ok: false, ...doc() };
  space.value = value;
  space.revision++;
  space.writes++;
  for (const t of space.tabs) if (t !== from) t.evaluate((d) => document.querySelector("iframe").contentWindow.postMessage({ changed: d }, "*"), doc()).catch(() => {});
  return { ok: true, revision: space.revision, time: Date.now() };
}

const dark = ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [];
const devices = { list: [] };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
async function open({ theme = "", width = 1200, title = { height: 56, left: 0, right: 138 }, ready = { local: true, platform: "windows" }, store = { text: "" } } = {}) {
  const tab = await browser.newPage({ viewport: { width, height: 800 }, locale: "zh-CN" });
  tab.setDefaultTimeout(8000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await tab.route(/^https?:/, (r) => (r.request().url() === "https://img.example/a.png" ? r.fulfill({ body: png, contentType: "image/png" }) : r.abort()));
  await tab.exposeFunction("host", async (m) => {
    if (m.sync) return synced(m.sync, m.value, m.revision, tab);
    if ("store" in m) return m.store === null ? store.text : ((store.text = m.store), "");
    if (m.local) return program_("/local/" + m.local, m.init);
    if (m.devices) return devices.list;
    if (m.call) {
      const d = devices.list.find((x) => x.id === m.call[0]);
      if (!d?.online || d.dead) return { fail: "设备无法访问" };
      assert.equal(m.call[1], "rss", { data: ["新闻", "正文"] });
      return program_("/svc/rss/" + m.call[2], m.call[3]);
    }
  });
  const bridge = `(() => { let n = 0, listen; const waiting = new Map();
    addEventListener("message", (e) => { if (e.data.changed) listen?.(e.data.changed); else waiting.get(e.data.n)?.(e.data.r); });
    const send = (m) => new Promise((done, fail) => { waiting.set(++n, (r) => r?.fail ? fail(Error(r.fail)) : done(r)); parent.postMessage({ n, m }, "*"); });
    const local = ${!!ready.local};
    window.anypath = {
      titleBar: async (left, right) => { window.free = [left, right]; for (const [k, v] of Object.entries(${JSON.stringify(title)})) document.documentElement.style.setProperty("--anypath-title-" + k, v + "px"); return null; },
      ready: Promise.resolve(${JSON.stringify(ready)}),
      storage: { get: () => send({ store: null }), set: (text) => send({ store: text }) },
      sync: { get: () => send({ sync: "get" }), set: (value, revision) => send({ sync: "set", value, revision }), onChange: (f) => { listen = f; } },
      local: (path, init) => local ? send({ local: path, init }) : Promise.reject(Error("没有程序")),
      devices: () => send({ devices: true }),
      call: async (...a) => { const r = await send({ call: a }); return { status: r.status, headers: {}, body: new TextEncoder().encode(r.body).buffer }; },
    }; })()`;
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate((text) => {
    const f = document.querySelector("iframe");
    addEventListener("message", async (e) => f.contentWindow.postMessage({ n: e.data.n, r: await window.host(e.data.m) }, "*"));
    f.srcdoc = text;
  }, await prepare(html.replace("</head>", () => `<style>${theme}</style></head>`), bridge));
  space.tabs.add(tab);
  const view = tab.frameLocator("iframe");
  const w = {
    tab,
    view,
    store,
    click: (name, where = view) => where.getByRole("button", { name, exact: true }).click(),
    feed: (name) => view.locator("#tabs button, #feeds button").filter({ hasText: name }).first(),
    item: (name) => view.locator("#items button").filter({ hasText: name }),
    titles: () => view.locator("#items b").allTextContents(),
    unread: () => view.locator("#items li:not(.more) button:not(.read) b").allTextContents(),
    sees: (t) => view.getByText(t).filter({ visible: true }).first().waitFor(),
    fits: async () => assert.ok(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth), "超出宽度"),
    // 在「发现」里输入网址查找
    find: async (text) => {
      await w.feed("发现").click();
      await view.getByLabel("搜索订阅源").fill(text);
      await view.getByLabel("搜索订阅源").press("Enter");
    },
  };
  return w;
}
const shot = async (w, name) => {
  // 各栏铺满并排，不会有一栏被挤到下面
  const rows = await w.view.locator("#panes").evaluate((x) => [...x.children].filter((n) => n.offsetParent).map((n) => [n.offsetTop, n.offsetHeight === x.clientHeight]));
  assert.ok(rows.length && rows.every(([top, full]) => top === rows[0][0] && full), name + JSON.stringify(rows));
  const top = await w.view.locator("#top > :not(#tabs, #space)").evaluateAll((x) => x.filter((n) => n.offsetParent).map((n) => n.getBoundingClientRect()).map((r) => r.top + r.height / 2));
  assert.ok(Math.max(...top) - Math.min(...top) < 4, name + top);
  if (process.env.SHOTS) await w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") });
};
const until = async (check, why = String(check)) => {
  for (let i = 0; !(await check()); i++) {
    assert(i < 200, why);
    await new Promise((r) => setTimeout(r, 40));
  }
};

try {
  const a = await open();
  // 还没有订阅时先看到「发现」：预览、订阅、搜索
  const offers = a.view.locator("#offers li");
  await offers.filter({ hasText: "少数派" }).waitFor();
  const firsts = await offers.count();
  assert.ok(firsts >= 8 && firsts <= 20, firsts);
  await shot(a, "discover");
  await a.click("预览 少数派");
  await a.sees("派文一");
  await a.sees(/每周约 \d+ 篇 · 有全文|每天约 \d+ 篇 · 有全文/);
  // 文章再多，订阅按钮、搜索和分类也一直看得到
  const seen = await a.view.locator("#discover").evaluate((x) => {
    const at = (q) => x.querySelector(q).getBoundingClientRect(), list = x.querySelector("#peek .scroll"), picks = x.querySelector("#picks .scroll");
    picks.scrollTop = list.scrollTop = 1e4;
    return { scrolls: list.scrollTop > 0 && picks.scrollTop > 0, words: at("#words").top >= at("#picks").top, topics: at("#topics").bottom <= picks.getBoundingClientRect().top, head: at("#peek header .btn.primary").top >= at("#peek").top, whole: x.scrollHeight <= x.clientHeight };
  });
  assert.deepEqual(seen, { scrolls: true, words: true, topics: true, head: true, whole: true });
  assert.ok(!(await a.view.locator("#feeds").isVisible()));
  await shot(a, "peek");
  // 看过的不再读
  const asks = async () => (await web()).asked.filter((x) => x.includes("sspai")).length;
  const before = await asks();
  await a.click("预览 阮一峰的网络日志");
  await a.view.locator("#peek h2").getByText("阮一峰的网络日志").waitFor();
  await a.click("再试一次");
  await a.click("预览 少数派");
  await a.sees("派文一");
  assert.ok(before > 0);
  assert.equal(await asks(), before);
  // 点空白关闭；点框里、从框里拖到外面都不关
  await a.click("管理");
  const box = a.view.locator("#box"), mouse = a.tab.mouse, edge = await box.boundingBox();
  await mouse.click(edge.x + 6, edge.y + 6);
  await mouse.move(edge.x + 40, edge.y + 30);
  await mouse.down();
  await mouse.move(5, 5);
  await mouse.up();
  assert.ok(await box.isVisible());
  await mouse.click(5, 5);
  await box.waitFor({ state: "hidden" });
  // 填了内容的不关
  await a.click("管理");
  await a.view.getByLabel("OPML").fill("half");
  await mouse.click(5, 5);
  assert.equal(await a.view.getByLabel("OPML").inputValue(), "half");
  await a.click("关闭");
  await a.click("订阅 少数派", a.view.locator("#peek"));
  await a.sees("已订阅，放在「科技」分组");
  await a.click("查看 少数派", a.view.locator("#picks"));
  await a.item("派文一").waitFor();
  assert.equal(await a.view.locator("#list-title").textContent(), "少数派");
  await a.feed("发现").click();
  await a.view.getByRole("radio", { name: "独立博客" }).check();
  await a.sees("卢昌海个人主页");
  await a.view.getByLabel("搜索订阅源").fill("做饭");
  await a.sees("目录里没有");
  assert.ok(!(await web()).asked.some((x) => x.includes("feedly")));
  await a.click("在 Feedly 搜索");
  await a.sees("12,345 人订阅");
  await a.click("订阅 厨房");
  await a.click("查看 厨房");
  await a.item("红烧肉").waitFor();
  await a.feed("发现").click();
  await a.view.getByLabel("搜索订阅源").fill("编程 rust");
  assert.deepEqual(await offers.locator(".pick b").allTextContents(), ["Rust Blog"]);
  // 清空，下面从头开始
  await a.feed("全部").click();
  for (const name of ["厨房", "少数派"]) {
    await a.feed(name).click();
    await a.click("修改订阅");
    await a.click("取消订阅");
    await a.click("确定取消订阅");
  }
  await a.sees("还没有订阅");

  // 输入网站，自动找到订阅源；一周前的不算未读
  await a.find("blog.example");
  await a.sees("这个网站的订阅源");
  await a.view.locator("#peek").getByText("第二篇").waitFor(); // 只有一个，直接预览
  await a.click("订阅 小明的博客", a.view.locator("#peek"));
  await shot(a, "site");
  await a.click("查看 小明的博客", a.view.locator("#peek"));
  await a.item("第一篇").waitFor();
  assert.equal(await a.view.locator("#list-title").textContent(), "小明的博客");
  assert.deepEqual(await a.titles(), ["第一篇 <b>", "第二篇", "第三篇", "很久以前"]);
  assert.deepEqual(await a.unread(), ["第一篇 <b>", "第二篇", "第三篇"]);
  // 多个订阅源，挑着订阅；分组在「修改」里
  await a.find("https://news.example");
  await a.click("订阅 要闻");
  await a.click("订阅 评论");
  await shot(a, "choose");
  for (const [name, title] of [["要闻", "新闻要闻"], ["评论", "新闻评论"]]) {
    await a.feed("发现").click();
    await a.click("查看 " + name, a.view.locator("#picks"));
    await until(async () => (await a.view.locator("#list-title").textContent()) === title);
    await a.click("修改订阅");
    await a.view.getByLabel("分组").fill("新闻");
    await a.click("保存");
  }
  await a.find("none.example");
  await a.sees("这个网站没有提供订阅源");
  await a.view.getByRole("button", { name: "在 Feedly 搜索" }).waitFor();
  // 已经订阅的显示为已订阅
  await a.find("https://blog.example/feed");
  await a.view.locator("#picks").getByRole("button", { name: /^查看 / }).waitFor();

  // 正文：只留内容
  await a.feed("未读").click();
  await a.item("第一篇").click();
  const body = a.view.locator(".content");
  await body.getByText("自定义粗").waitFor();
  assert.equal(await body.locator("script, style, iframe, form, input, svg, custom-x").count(), 0);
  assert.equal(await a.view.locator("body").evaluate(() => window.hacked), undefined);
  assert.equal(await body.getByText("关于").getAttribute("href"), "https://blog.example/about?a=1");
  assert.equal(await body.getByText("坏链接").getAttribute("href"), null);
  assert.equal(await body.locator("img").count(), 1);
  assert.equal(await body.locator("img").getAttribute("src"), "https://img.example/a.png");
  assert.equal(await body.locator("[onclick], [onerror]").count(), 0);
  await body.getByText("关于").click();
  await a.click("打开原文");
  await until(async () => (await web()).opened.length === 2);
  assert.deepEqual((await web()).opened, ["https://blog.example/about?a=1", "https://blog.example/1"]);
  await shot(a, "article");

  // 读过的在「未读」里留到离开为止；另一台设备同步到
  assert.ok((await a.titles()).includes("第一篇 <b>"));
  assert.ok(!(await a.unread()).includes("第一篇 <b>"));
  await until(() => JSON.parse(space.value || "{}").f?.length === 3 && /"[0-9a-z]{10}"/.test(space.value));
  devices.list = [
    { id: "d1", name: "旧电脑", platform: "windows", online: true, dead: true, services: ["rss"] },
    { id: "d2", name: "书房", platform: "windows", online: true, services: ["files", "rss"] },
    { id: "d3", name: "离线", platform: "server", online: false, services: ["rss"] },
  ];
  const b = await open({ theme: dark, width: 390, title: { height: 56, left: 52, right: 0 }, ready: { platform: "android" } });
  await b.item("第二篇").waitFor();
  assert.ok(!(await b.titles()).includes("第一篇 <b>"));
  await shot(b, "narrow-list");
  await b.click("选择订阅");
  await b.sees("经「书房」读取");
  await b.fits();
  await shot(b, "narrow-feeds");
  await b.feed("发现").click();
  await b.view.locator("#offers li").first().waitFor();
  await b.fits();
  await shot(b, "narrow-discover");
  await b.click("预览 少数派");
  await b.sees("派文一");
  await shot(b, "narrow-peek");
  await b.fits();
  await b.click("返回");
  await b.feed("未读").click();
  await b.click("选择订阅");
  await b.feed("小明的博客").click();
  await b.item("第二篇").click();
  await b.sees("复制原文地址");
  await b.fits();
  await shot(b, "narrow-article");
  await b.click("‹ 返回");
  await until(async () => !(await a.unread()).includes("第二篇"));

  // 两台同时改：都保留
  space.slow = 80;
  await a.item("新闻一").click();
  await b.item("第三篇").click();
  await b.sees("订阅源没有提供正文");
  await b.click("☆ 收藏");
  await a.click("☆ 收藏");
  await until(() => JSON.parse(space.value).s.length === 2);
  await a.feed("收藏").click();
  await until(async () => (await a.titles()).length === 2);
  assert.deepEqual((await a.titles()).sort(), ["新闻一", "第三篇"]);
  space.slow = 0;
  await a.feed("未读").click();
  await until(async () => !/第三篇|新闻一/.test((await a.unread()).join()));

  // 标回未读，全部已读
  await a.feed("新闻要闻").click();
  await a.item("新闻一").click();
  await a.click("标为未读");
  await until(async () => (await a.unread()).join() === "新闻一,新闻二");
  await a.click("全部已读");
  assert.deepEqual(await a.unread(), []);
  await until(async () => !(await b.view.locator("#feeds button").filter({ hasText: "新闻要闻" }).textContent()).match(/\d/));

  // 断网：本机照常显示已读，恢复后补上；没同步完就关掉也不丢
  space.down = true;
  await a.feed("新闻评论").click();
  await a.item("评论一").click();
  await a.sees("连不上空间，已读和收藏会在恢复后同步");
  assert.deepEqual(await a.unread(), []);
  const writes = space.writes;
  await a.tab.close();
  space.tabs.delete(a.tab);
  space.down = false;
  const c = await open({ store: a.store, width: 860, title: { height: 0, left: 0, right: 0 } });
  await until(() => space.writes > writes);
  await c.feed("新闻评论").click();
  assert.deepEqual(await c.titles(), ["评论一"]);
  assert.deepEqual(await c.unread(), []);
  assert.equal(JSON.parse(c.store.text).queue.length, 0);
  await c.item("评论一").click();
  await shot(c, "two-panes");
  await c.click("‹ 返回");
  await c.fits();
  for (const width of [820, 760, 660, 600]) {
    await c.tab.setViewportSize({ width, height: 800 });
    await c.fits();
    await shot(c, "width-" + width);
  }
  await c.tab.setViewportSize({ width: 860, height: 800 });

  // 修改、分组、取消订阅
  await c.click("新闻");
  assert.equal(await c.view.locator("#list-title").textContent(), "新闻");
  await c.feed("新闻评论").click();
  await c.click("修改订阅");
  await c.view.getByLabel("名称").fill("");
  await c.view.getByLabel("名称").pressSequentially("abc 1");
  assert.equal(await c.view.getByLabel("名称").inputValue(), "abc 1");
  await c.view.getByLabel("名称").fill("我的评论");
  await c.view.getByLabel("分组").fill("");
  await c.click("保存");
  await c.sees("我的评论");
  await until(async () => (await b.view.locator("#feeds").textContent()).includes("我的评论"));
  await c.click("修改订阅");
  await c.click("取消订阅");
  await c.click("确定取消订阅");
  await until(async () => (await c.view.locator("#feeds button").count()) === 3);

  // 导出、导入；局域网的订阅在本机可以，其他设备也能看
  await c.click("管理");
  await c.click("导出全部订阅");
  const opml = await c.view.getByLabel("OPML").inputValue();
  assert.match(opml, /<outline text="新闻" title="新闻">\n\s+<outline type="rss" text="新闻要闻"/);
  await c.view.getByLabel("OPML").fill("<html>");
  await c.click("导入");
  await c.sees("这不是 OPML 文件");
  await c.view.getByLabel("OPML").fill(opml.replace("</body>", '<outline text="家"><outline text="内网 &amp; 家" xmlUrl="http://nas.lan/feed"/><outline text="坏" xmlUrl="javascript:1"/></outline></body>'));
  await shot(c, "opml");
  await c.click("导入");
  await c.sees("添加了 1 个订阅，2 个已经有了");
  await c.feed("内网 & 家").click();
  await c.item("内网文章").waitFor();

  // 订阅源坏了：说明原因，旧文章还在
  await web({ "https://blog.example/feed": "down" });
  await c.click("刷新");
  await c.feed("小明的博客").click();
  // 20 秒内刚抓过，不会马上再抓；等到能再抓时显示原因
  assert.equal((await c.titles()).length, 4);

  // 标题栏的空处
  const [l, r] = await b.view.locator("body").evaluate(() => window.free);
  assert.ok(r - l > 60, `${l}–${r}`);

  // 电脑都不在线
  devices.list = [];
  const d = await open({ width: 390, ready: { platform: "android" } });
  await d.sees("没有在线的电脑可以读取文章");
  await d.fits();
  await shot(d, "narrow-nobody");

  const wide = await open({ theme: dark });
  await wide.feed("全部").click();
  await wide.item("第一篇").click();
  await wide.view.locator(".content").getByText("自定义粗").waitFor();
  await wide.tab.keyboard.press("j");
  await until(async () => (await wide.view.locator("#article h2").textContent()) === "第二篇");
  const bar = await wide.view.locator("body").evaluate((x) => ({ free: window.free, add: x.querySelector("#more").getBoundingClientRect().right }));
  assert.ok(bar.add <= 1200 - 138 && bar.free[1] - bar.free[0] > 200, JSON.stringify(bar));
  await shot(wide, "dark");
  await english(wide.tab, "rss", { data: ["新闻", "正文"] });
  assert.deepEqual(errors, []);
  console.log("RSS view passed");
} catch (e) {
  let n = 0;
  if (process.env.SHOTS) for (const tab of space.tabs) await tab.screenshot({ path: join(process.env.SHOTS, `failed-${n++}.png`) }).catch(() => {});
  console.log(errors);
  throw e;
} finally {
  await browser.close();
  child.kill();
}
