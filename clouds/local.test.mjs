// 「云资源」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的内容
// 策略），在 Chromium 中操作；后端是真实的插件程序，云是本机的模拟服务。两个
// 程序当作同一账号的两台电脑，空间服务器上的同步数据由本文件模拟。
// 从主仓库根目录运行：node ../plugins/clouds/local.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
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

const work = mkdtempSync(join(tmpdir(), "clouds-"));
const cwd = join(here, "../clouds-service");
execFileSync("go", ["build", "-tags", "fake", "-o", join(work, "program"), "."], { cwd });
execFileSync("go", ["build", "-o", join(work, "server"), "./testdata/server"], { cwd });
const server = spawn(join(work, "server"), [], { stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
const answer = async () => JSON.parse((await answers.next()).value);
const cloud = await answer();
const change = (c) => (server.stdin.write(JSON.stringify(c) + "\n"), answer());

const children = [server];
async function program(name) {
  const data = join(work, name),
    token = randomBytes(16).toString("hex");
  mkdirSync(data);
  const child = spawn(join(work, "program"), [], {
    env: { ...process.env, HTTPS_PROXY: "", https_proxy: "", ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0", FAKE_CLOUD: cloud.address },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const lines = [],
    calls = [];
  const address = await new Promise((done) =>
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (lines.push(l) === 1) done(l);
    }),
  );
  return {
    lines,
    calls,
    local: async (path, init = {}) => {
      calls.push(path);
      const r = await fetch(`http://${address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
      return { status: r.status, body: await r.text() };
    },
  };
}

// 空间服务器上的一份同步数据。
const space = { value: "", revision: 0, writes: 0, offline: false, tabs: new Set() };
function synced(op, value, revision) {
  const doc = () => ({ value: space.value, revision: space.revision, time: Date.now() });
  if (op === "get") return { ...doc(), ...(space.offline ? { offline: true } : {}) };
  if (revision !== space.revision) return { ok: false, ...doc() };
  space.value = value;
  space.revision++;
  space.writes++;
  for (const t of space.tabs) t.evaluate((d) => document.querySelector("iframe").contentWindow.postMessage({ changed: d }, "*"), doc()).catch(() => {});
  return { ok: true, revision: space.revision, time: Date.now() };
}

// AnyPath 保管的同步密钥：加密由主仓库测试，这里只标明用的是哪个密钥。
const account = { key: 0 };
const vaults = new Map();
function secret(name, op, text) {
  const own = vaults.get(name) ?? [];
  vaults.set(name, own);
  if (op === "setup") {
    account.key ||= 1;
    if (own[0] !== account.key) own.unshift(account.key);
    return { value: true };
  }
  if (op === "seal") return own.length ? { value: "2." + own[0] + "." + Buffer.from(text).toString("base64") } : { error: "这台设备还没有同步密钥" };
  const [, key, body] = text.split(".");
  return { value: text.startsWith("2.") && own.includes(Number(key)) ? { text: Buffer.from(body, "base64").toString(), current: Number(key) === own[0] } : null };
}

const read = reader(here);
const page = (theme, title) => {
  const bridge = `(() => { let n = 0, listen; const waiting = new Map();
    addEventListener("message", (e) => { if (e.data.changed) listen?.(e.data.changed); else waiting.get(e.data.n)?.(e.data.r); });
    const send = (m) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, ...m }, "*"); });
    window.anypath = {
      titleBar: async (left, right) => { window.free = [left, right]; for (const [k, v] of Object.entries(${JSON.stringify(title)})) document.documentElement.style.setProperty("--anypath-title-" + k, v + "px"); return null; },
      ready: Promise.resolve({ local: true, platform: "windows" }),
      local: (path, init) => send({ path, init }),
      sync: { get: () => send({ sync: "get" }), set: (value, revision) => send({ sync: "set", value, revision }), onChange: (f) => { listen = f; } },
      secret: Object.fromEntries(["setup", "seal", "open"].map((op) => [op, async (text) => { const r = await send({ secret: op, text }); if (r.error) throw Error(r.error); return r.value; }])),
    }; })()`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "main.js", "settings.js", "style.css"]);
  let html = read("index.html").replace('<link rel="stylesheet" href="style.css" />', () => `<style>${theme || ""}</style><style>${read("style.css")}</style>`);
  html = html.replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);
  return prepare(html, bridge);
};
const dark =
  ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [];
async function open(p, theme, width = 1100, title = { height: 56, left: 0, right: 138 }) {
  const tab = await browser.newPage({ viewport: { width, height: 820 }, locale: "zh-CN" });
  tab.setDefaultTimeout(8000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await tab.exposeFunction("toProgram", p.local);
  await tab.exposeFunction("toSpace", synced);
  await tab.exposeFunction("toVault", (op, text) => secret(p, op, text));
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate((html) => {
    const f = document.querySelector("iframe");
    addEventListener("message", async (e) => {
      const { n, path, init, sync, value, revision, secret, text } = e.data;
      const r = secret ? await window.toVault(secret, text) : sync ? await window.toSpace(sync, value, revision) : await window.toProgram(path, init);
      f.contentWindow.postMessage({ n, r }, "*");
    });
    f.srcdoc = html;
  }, await page(theme, title));
  space.tabs.add(tab);
  const view = tab.frameLocator("iframe");
  const click = (name) => view.getByRole("button", { name, exact: true }).click();
  const go = (name) => view.getByRole("tab", { name }).click();
  // 逐键输入，快捷键处理不当时能发现丢字。
  const type = async (label, text) => {
    await view.getByLabel(label, { exact: true }).click();
    await tab.keyboard.press("Control+A");
    await tab.keyboard.type(text);
  };
  return { tab, view, click, go, type, sees: (t) => view.getByText(t).first().waitFor() };
}
const shot = (w, name) => (process.env.SHOTS ? w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);

try {
  const p1 = await program("one");
  const a = await open(p1);
  await a.sees("先添加一个云账号");
  await shot(a, "empty");

  // 阿里云：错的密钥不保存，对的保存后读出服务器和费用
  await a.click("添加阿里云");
  await shot(a, "add-aliyun");
  // 必填的都在窗口内，不用滚动；去看步骤再回来，已填的还在
  const fits = () => a.view.locator(".page:visible .body").evaluate((e) => e.scrollHeight <= e.clientHeight);
  assert.ok(await fits(), "表单需要滚动");
  await a.tab.keyboard.type("LTAIwrongwrong");
  await a.type("名称（可选）", "Company 1");
  await a.view.getByRole("radio", { name: "国际站" }).click();
  await a.click("还没有只读密钥？ 按三步创建 ›");
  await a.sees("创建权限策略");
  assert.ok(await fits(), "说明需要滚动");
  await shot(a, "guide-aliyun");
  await a.click("复制策略");
  await a.sees("已复制");
  await a.tab.keyboard.press("Escape");
  assert.equal(await a.view.getByLabel("AccessKey ID", { exact: true }).inputValue(), "LTAIwrongwrong");
  assert.ok(await a.view.getByRole("radio", { name: "国际站" }).isChecked());
  await a.view.getByRole("radio", { name: "国内站" }).click();
  await a.type("AccessKey Secret", cloud.secret);
  await a.click("添加");
  await a.sees("找不到这个 AccessKey ID");
  await shot(a, "add-error");
  await a.type("AccessKey ID", cloud.id);
  await a.type("余额低于时提醒（可选）", "2000");
  await a.tab.keyboard.press("Enter");
  await a.sees("低于提醒值 ¥2,000.00");
  await a.sees("¥220.05");
  await a.sees("30 天内到期");

  // 谷歌云
  await a.go("设置");
  await a.click("添加谷歌云");
  await a.view.locator("input[type=file]").setInputFiles({ name: "k.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await a.click("添加");
  await a.sees("请使用谷歌云「服务账号」的 JSON 密钥");
  await a.view.locator("input[type=file]").setInputFiles({ name: "k.json", mimeType: "application/json", buffer: Buffer.from(cloud.key) });
  await a.sees("viewer@demo-project.iam.gserviceaccount.com");
  assert.equal(await a.view.getByLabel("项目 ID（多个用逗号分开）").inputValue(), "demo-project");
  await shot(a, "add-google");
  await a.click("添加");
  await a.view.getByRole("button", { name: "移除 谷歌云" }).waitFor();
  await a.go("总览");
  await a.sees("本月花费（USD）");
  await a.sees("5 台");
  await a.view.locator(".chart").first().hover();
  await a.view.locator(".tip:visible").waitFor();
  await shot(a, "overview");

  // 服务器：搜索、详情、备注
  await a.go("服务器");
  await a.view.locator("tr[data-id]").nth(4).waitFor();
  await shot(a, "servers");
  await a.view.getByLabel("搜索服务器").click();
  await a.tab.keyboard.type("8.210 xianggang");
  await a.sees("没有符合的服务器");
  await a.view.getByLabel("搜索服务器").fill("");
  await a.tab.keyboard.type("47.96");
  assert.equal(await a.view.locator("tr[data-id]").count(), 1);
  await a.click("web-1");
  // 备注平时是一行字：点了才能写，Esc 只放弃这次修改
  const note = (w) => w.view.getByLabel("备注", { exact: true });
  assert.equal(await note(a).count(), 0);
  await shot(a, "note-empty");
  await a.click("添加备注");
  await a.tab.keyboard.type("nothing");
  await a.tab.keyboard.press("Escape");
  await a.view.getByRole("button", { name: "添加备注" }).waitFor();
  assert.ok(await a.view.locator("#server").isVisible());
  await a.click("添加备注");
  await a.tab.keyboard.type("website main");
  // 负载：曲线、指着某一刻、换时间范围
  const metric = (w, name) => w.view.locator(".metric", { hasText: name });
  await metric(a, "公网流量").waitFor();
  assert.match(await metric(a, "内存使用率").textContent(), /62%|61%/);
  assert.equal(await a.view.locator(".metric path").count(), 7);
  await a.sees("快满了 93%");
  await a.sees("已用 16.5 GB / 共 40 GB");
  await a.sees("已用 1.9 TB / 共 2 TB");
  await shot(a, "server");
  await metric(a, "CPU").locator(".plot").hover({ position: { x: 60, y: 40 } });
  assert.equal(await a.view.locator(".cross:visible").count(), 5);
  // 数值是哪一刻的写在竖线下，标题旁始终是最新数据的时间
  assert.match(await metric(a, "CPU").locator(".cross").textContent(), /^\d\d:\d\d$/);
  await a.view.getByText(/^最新/).waitFor();
  assert.equal(await a.view.locator("#updated").textContent(), "");
  await shot(a, "server-hover");
  // 分组：基本信息只在概览里；每组的图、平均和最高
  const show = async (w, name, titles) => {
    await w.view.getByRole("radio", { name, exact: true }).click();
    await w.view.locator(".metric-head", { hasText: titles.at(-1) }).waitFor();
    await w.view.locator(".load:not([aria-busy])").waitFor();
    assert.deepEqual(await w.view.locator(".metric-head > span:first-child").allTextContents(), titles);
    const wide = await w.view.locator("body").evaluate((b) => b.ownerDocument.documentElement.scrollWidth > innerWidth || [...b.querySelectorAll(".metric")].some((m) => m.scrollWidth > m.clientWidth + 1));
    assert.ok(!wide, name + " 超出宽度");
  };
  await show(a, "CPU", ["CPU 使用率", "系统负载（共 2 核）", "CPU 时间构成"]);
  assert.equal(await a.view.locator(".facts").isVisible(), false);
  assert.match(await metric(a, "系统负载").locator("tbody").textContent(), /1 分钟1\.251\.251\.255 分钟0\.900/);
  await shot(a, "group-cpu");
  await metric(a, "CPU 时间构成").locator(".plot").hover({ position: { x: 60, y: 40 } });
  assert.match(await metric(a, "系统负载").locator("thead").textContent(), /\d\d:\d\d平均最高/);
  await show(a, "内存", ["内存使用率", "内存构成"]);
  assert.match(await metric(a, "内存构成").locator("tbody").textContent(), /已用2 GB.*缓存1 GB.*空闲1 GB/);
  await shot(a, "group-memory");
  await show(a, "磁盘", ["磁盘读写", "磁盘读写次数", "空间使用率"]);
  await a.sees("已用 16.5 GB / 共 40 GB");
  await shot(a, "group-disk");
  await show(a, "网络", ["公网流量", "内网流量", "数据包", "TCP 连接"]);
  await shot(a, "group-network");
  await a.view.getByRole("radio", { name: "概览" }).click();
  await metric(a, "系统负载").waitFor();
  assert.ok(await a.view.locator(".facts").isVisible());
  await a.view.getByRole("radio", { name: "7 天" }).click();
  await a.view.locator(".load:not([aria-busy])").waitFor();
  await a.view.getByText(/^最新/).waitFor();
  await shot(a, "server-week");
  // 点了别处，写的内容已经存好
  assert.equal(await note(a).count(), 0);
  await a.sees("website main");
  await shot(a, "note");
  // 定时更新不重画图、不清掉正在写的内容；Esc 返回列表并回到那一行
  await a.view.locator(".metric").first().evaluate((e) => (e.dataset.same = "1"));
  await a.click("修改备注");
  await shot(a, "note-writing");
  await a.type("备注", "draft");
  await a.view.locator("body").evaluate(() => load());
  assert.equal(await note(a).inputValue(), "draft");
  assert.equal(await a.view.locator('.metric[data-same="1"]').count(), 1);
  await a.tab.keyboard.press("Escape");
  await a.sees("website main");
  await a.tab.keyboard.press("Escape");
  await a.view.locator("#server").waitFor({ state: "hidden" });
  assert.equal(await a.view.locator(".name:focus").textContent(), "web-1");
  await a.view.getByLabel("搜索服务器").fill("website");
  await a.view.locator("tr[data-id]", { hasText: "website main" }).waitFor();

  // 标签与名称同一行，不压到窗口按钮；空着的一段告诉宿主，滚动后仍在顶上
  const bar = (w) =>
    w.view.locator("body").evaluate((b) => {
      const at = (q) => b.querySelector(q).getBoundingClientRect().toJSON();
      return { free: window.free, name: at("#top h1"), tabs: at("#tabs"), refresh: at("#refresh"), top: at("#top"), width: innerWidth };
    });
  let t = await bar(a);
  assert.ok(t.name.width > 0 && t.tabs.left > t.name.right && Math.abs(t.tabs.y + t.tabs.height / 2 - t.name.y - t.name.height / 2) < 3, JSON.stringify(t));
  assert.ok(t.refresh.right <= t.width - 138 && t.free[0] >= t.tabs.right && t.free[1] <= t.refresh.left && t.free[1] - t.free[0] > 100, JSON.stringify(t));

  assert.equal(await a.view.locator("body").evaluate((b) => getComputedStyle(b).backgroundColor), "rgb(247, 249, 251)");

  // 费用：两种货币分开；按账号筛选
  await a.go("费用");
  await a.sees("本月 按产品（CNY），共 ¥220.05");
  await a.sees("本月 按产品（USD）");
  await shot(a, "costs");
  await a.view.locator("body").evaluate(() => scrollTo(0, 300));
  assert.equal((await bar(a)).top.y, 0);
  await shot(a, "scrolled");
  await a.view.locator("body").evaluate(() => scrollTo(0, 0));
  await a.view.getByLabel("账号", { exact: true }).selectOption({ label: "谷歌云" });
  assert.equal(await a.view.getByText("按产品（CNY）").count(), 0);

  // 金额再大、货币名再长，刻度也在卡片内，且不压住图
  const outside = await a.view.locator("#costs, main").first().evaluate((main) => {
    const bad = [];
    for (const top of [0.013, 2, 2712.5, 49300, 12345678]) {
      const card = main.ownerDocument.createElement("div");
      card.className = "card";
      card.append(columns([{ label: "12月", full: "2026-12", value: top * 1e6 }], "SGD", "x"));
      main.append(card);
      const box = card.getBoundingClientRect();
      const plot = card.querySelector(".chart").getBoundingClientRect();
      for (const t of card.querySelectorAll(".grid span")) {
        const r = t.getBoundingClientRect();
        if (r.left < box.left + 12 || r.right > plot.left) bad.push(t.textContent);
      }
      if (top !== 49300) card.remove();
      else card.id = "sample";
    }
    return bad;
  });
  assert.deepEqual(outside, []);
  await a.view.locator("#sample").scrollIntoViewIfNeeded();
  await shot(a, "large");
  await a.view.locator("#sample").evaluate((e) => e.remove());

  // 程序发出余额和到期提醒
  const told = p1.lines.slice(1).map((l) => JSON.parse(l).notify.title);
  assert.ok(told.includes("余额不足") && told.includes("服务器即将到期"), told.join());

  // 没有开启同步时不写空间服务器；开启后只有密文
  assert.equal(space.writes, 0);
  await a.go("设置");
  await shot(a, "settings");
  await a.click("开启同步");
  await a.click("开启");
  await a.sees("已同步");
  assert.equal(space.writes, 1);
  assert.match(space.value, /^2\.1\./);

  // 第二台电脑开启后得到账号和备注
  const p2 = await program("two");
  const b = await open(p2, dark, 390, { height: 56, left: 52, right: 0 });
  await b.click("已在另一台电脑上开启同步？在这里也开启");
  await b.sees("账号里已有的配置会和本机的合并");
  await b.click("开启");
  await b.sees("¥220.05");
  await b.sees("本月花费（USD）");
  await shot(b, "narrow-overview");
  await b.go("服务器");
  await b.view.locator("tr[data-id]", { hasText: "website main" }).waitFor();
  await shot(b, "narrow-servers");
  t = await bar(b);
  assert.ok(t.name.left >= 52 && t.tabs.top >= t.name.bottom && t.free[1] - t.free[0] > 100, JSON.stringify(t));
  const wide = await b.view.locator("body").evaluate((e) => e.ownerDocument.documentElement.scrollWidth);
  assert.ok(wide <= 390, "横向溢出 " + wide);

  // 窄屏深色：修改账号不显示创建密钥的入口
  await b.go("设置");
  await b.click("修改 Company 1");
  assert.equal(await b.view.locator(".guide").count(), 0);
  await shot(b, "narrow-edit");
  await b.click("关闭");
  await b.click("添加谷歌云");
  await shot(b, "narrow-google");
  await b.click("还没有只读密钥？ 按三步创建 ›");
  await shot(b, "narrow-guide");
  await b.click("已拿到密钥，去填写");
  await b.click("取消");

  // 第二台移除账号，第一台自动跟上
  await b.go("设置");
  await b.view.getByRole("button", { name: "移除 谷歌云" }).click();
  await b.click("移除");
  await a.view.getByRole("button", { name: "移除 谷歌云" }).waitFor({ state: "detached" });
  await shot(b, "narrow-settings");

  // 服务器数据被清空：不影响本机，可以重新上传
  synced("set", "", space.revision);
  await a.sees("已被清空");
  await a.view.getByRole("button", { name: "移除 Company 1" }).waitFor();
  await a.click("用本机的配置重新上传");
  await a.click("上传");
  await a.sees("已同步");
  await b.sees("已同步");
  assert.ok(space.value);

  // 换过密钥：换的那台自动用新密钥重写，另一台要先输入
  account.key = 2;
  secret(p1, "setup");
  await a.click("立即同步");
  await b.sees("没有账号现在的同步密钥");
  assert.match(space.value, /^2\.2\./);
  await shot(b, "locked");
  await b.click("设置同步密钥");
  await b.sees("已同步");
  // 密钥丢了：确认后用本机的配置覆盖
  synced("set", "2.9.AAAA", space.revision);
  await a.sees("没有账号现在的同步密钥");
  await a.click("设置同步密钥");
  await a.sees("用的是已经换掉的密钥");
  await a.click("上传");
  await a.sees("已同步");
  await b.sees("已同步");
  assert.match(space.value, /^2\.2\./);
  // 1.6 写的内容：用本机的配置重新写
  synced("set", "1.AAAA", space.revision);
  for (let i = 0; !space.value.startsWith("2.") && i < 50; i++) await a.tab.waitForTimeout(100);
  assert.match(space.value, /^2\.2\./);

  // 关闭并删除密文
  await a.click("关闭同步");
  await a.view.getByLabel("同时删除空间服务器上的密文（其他电脑也会停止同步）").check();
  await a.view.getByRole("dialog").getByRole("button", { name: "关闭同步" }).click();
  await a.view.getByRole("button", { name: "开启同步" }).waitFor();
  assert.equal(space.value, "");
  assert.equal((await b.view.getByRole("button", { name: "移除 Company 1" }).count()) > 0, true);

  // 读取失败：说明原因，旧结果还在；没有账单导出时给出步骤
  await change({ fail: { DescribeInstances: "Forbidden.RAM" } });
  await a.click("刷新");
  await a.sees("请给这个 RAM 用户授予 AliyunECSReadOnlyAccess");
  await a.go("服务器");
  await a.view.getByLabel("搜索服务器").fill("");
  assert.equal(await a.view.locator("tr[data-id]").count(), 3);
  await shot(a, "problem");
  // 负载：没有权限、没有装监控程序、已停止
  await b.go("服务器");
  await b.click("香港跳板");
  await metric(b, "磁盘读写").waitFor();
  await b.sees("已用 5 GB / 共 20 GB");
  await b.view.locator(".disks").scrollIntoViewIfNeeded();
  await shot(b, "narrow-server");
  await show(b, "网络", ["公网流量"]);
  await shot(b, "narrow-network");
  await b.click("返回服务器列表");
  await a.go("设置");
  await a.click("添加谷歌云");
  await a.view.locator("input[type=file]").setInputFiles({ name: "k.json", mimeType: "application/json", buffer: Buffer.from(cloud.key) });
  await a.sees("viewer@demo-project.iam.gserviceaccount.com");
  await a.click("添加");
  await a.go("服务器");
  await a.click("gce-old");
  await a.sees("服务器没有运行");
  await a.click("返回服务器列表");
  await a.click("gce-main");
  await a.sees("系统负载、磁盘空间要在服务器上安装谷歌的 Ops Agent 才能看到");
  await shot(a, "server-google");
  await a.view.getByRole("radio", { name: "CPU" }).click();
  await a.sees("系统负载、CPU 时间构成要在服务器上安装");
  await shot(a, "google-cpu-missing");
  await change({ agent: true });
  await a.view.getByRole("radio", { name: "24 小时" }).click();
  await show(a, "CPU", ["CPU 使用率", "系统负载（共 2 核）", "CPU 时间构成", "进程数"]);
  await shot(a, "google-cpu");
  await show(a, "磁盘", ["磁盘读写", "磁盘读写次数", "磁盘忙碌时间占比", "空间使用率"]);
  await show(a, "内存", ["内存使用率", "内存构成", "交换空间使用率"]);
  await shot(a, "google-memory");
  await show(a, "网络", ["网络", "数据包", "TCP 连接"]);
  await change({ agent: false });
  await a.click("返回服务器列表");
  await change({ fail: { "monitoring.googleapis.com": "forbidden" } });
  await a.click("gce-main");
  await a.view.getByRole("radio", { name: "1 小时" }).click();
  await a.sees("请给这个服务账号授予 Monitoring Viewer");
  await shot(a, "server-denied");
  // 自动刷新：默认关闭；打开后每分钟读一次，正指着某一刻时先不换曲线，关掉就停。
  await change({ fail: {} });
  await b.go("服务器");
  await b.click("香港跳板");
  await metric(b, "磁盘读写").waitFor();
  await b.tab.mouse.move(5, 5);
  const reads = () => p2.calls.filter((c) => c === "load").length;
  const later = () =>
    b.view.locator("body").evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 61000;
    });
  const until = async (n) => {
    for (let i = 0; reads() < n && i < 40; i++) await b.tab.waitForTimeout(100);
    assert.equal(reads(), n);
  };
  const auto = b.view.getByRole("checkbox", { name: "自动刷新" });
  assert.equal(await auto.isChecked(), false);
  const first = reads();
  await later();
  await b.tab.waitForTimeout(1500);
  assert.equal(reads(), first);
  await auto.check();
  await until(first + 1);
  await b.tab.waitForTimeout(1500);
  assert.equal(reads(), first + 1);
  await b.view.locator(".plot").first().hover();
  await later();
  await b.tab.waitForTimeout(1500);
  assert.equal(reads(), first + 1);
  await shot(b, "narrow-auto");
  // 鼠标停着不动也不会一直挡住刷新，之后仍显示最新的
  await b.view.locator(".cross:visible").first().waitFor({ state: "detached", timeout: 9000 });
  await until(first + 2);
  await b.tab.waitForTimeout(500);
  assert.equal(await b.view.locator(".cross:visible").count(), 0);
  await b.tab.mouse.move(200, 640);
  await b.tab.mouse.move(5, 5);
  await metric(b, "磁盘读写").waitFor();
  // 重新打开页面后还是打开的
  const c = await open(p2);
  await c.go("服务器");
  await c.click("香港跳板");
  await metric(c, "磁盘读写").waitFor();
  assert.equal(await c.view.getByRole("checkbox", { name: "自动刷新" }).isChecked(), true);
  await shot(c, "auto");
  await c.view.getByRole("checkbox", { name: "自动刷新" }).uncheck();
  await c.tab.close();
  // 一直停在同一页、数据也没有变化时，更新时间照样在走。
  await a.click("返回服务器列表");
  await a.view.locator("body").evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 180000;
  });
  await a.view.locator("#updated", { hasText: "3 分钟前更新" }).waitFor({ timeout: 20000 });
  await english(a.tab, "clouds", { data: ["谷歌云"] });
  assert.deepEqual(errors, []);
  console.log("Clouds view passed");
} catch (e) {
  console.log(errors);
  throw e;
} finally {
  await browser.close();
  for (const c of children) c.kill();
}
