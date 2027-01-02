// 「两步验证器」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的
// 内容策略），在 Chromium 中操作。AnyPath 的加密、扫码和空间的同步数据是模拟的，
// 真的加密由主仓库测试。从主仓库根目录运行：
// node ../plugins/authenticator/browser.test.mjs（SHOTS=<目录> 保存截图）
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { english } from "../english.mjs";
import { pack as bundle } from "../web.mjs";
import { exported, logic } from "./test.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));
const out = join(mkdtempSync(join(tmpdir(), "authenticator-")), "plugin.json");
bundle("authenticator", out);
const { html } = JSON.parse(readFileSync(out, "utf8"));

const space = { value: "", revision: 0, offline: false, writes: 0, key: 0, skew: 0, tabs: new Set() };
const doc = () => ({ value: space.value, revision: space.revision, time: Date.now() + space.skew });
function put(value) {
  space.value = value;
  space.revision++;
  for (const t of space.tabs) t.evaluate((d) => document.querySelector("iframe").contentWindow.postMessage({ changed: d }, "*"), doc()).catch(() => {});
}
// 每台设备：本机加密保存的内容、有哪些同步密钥、下一次扫到的二维码、备份文件。
function serve(d, op, text, revision) {
  if (op === "sync.get") return { ...doc(), ...(space.offline ? { offline: true } : {}) };
  if (op === "sync.set") {
    if (space.offline) throw "无法连接空间，未能同步";
    if (revision !== space.revision) return { ok: false, ...doc() };
    space.writes++;
    put(text);
    return { ok: true, revision: space.revision, time: Date.now() };
  }
  if (op === "secret.get") {
    if (d.lost) throw "本机加密保存的数据打不开：系统安全存储里的密钥不在了或无法读取";
    return d.text;
  }
  if (op === "secret.set") {
    if (d.full) throw "无法写入本机加密数据，请检查磁盘空间";
    return (d.text = text), null;
  }
  if (op === "secret.setup") {
    space.key ||= 1;
    if (d.keys[0] !== space.key) d.keys.unshift(space.key);
    return true;
  }
  if (op === "secret.seal") {
    if (!d.keys.length) throw "这台设备还没有同步密钥";
    return `2.${d.keys[0]}.${Buffer.from(text).toString("base64")}`;
  }
  if (op === "secret.open") {
    const [, key, body] = text.split(".");
    return d.keys.includes(+key) ? { text: Buffer.from(body, "base64").toString(), current: +key === d.keys[0] } : null;
  }
  if (op === "secret.backup") return (d.file = text), "两步验证器-2026-12-28.anypath-backup";
  if (op === "secret.restore") return d.file ?? null;
  if (op === "request") {
    const next = d.scans.shift();
    if (next === undefined) throw null;
    return next;
  }
  throw op;
}

const dark = ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const errors = [];
async function open(d, { theme = "", width = 1000, platform = "windows", clock } = {}) {
  Object.assign(d, { text: "", keys: [], scans: [], ...d });
  const context = await browser.newContext({ viewport: { width, height: 760 }, locale: "zh-CN", permissions: ["clipboard-read"] });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  tab.on("pageerror", (e) => errors.push(e));
  tab.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  if (clock) await tab.clock.install({ time: clock });
  await tab.exposeFunction("toHost", (op, text, revision) => {
    try {
      return { value: serve(d, op, text, revision) };
    } catch (error) {
      if (error instanceof Error) errors.push(error);
      return { error: String(error) };
    }
  });
  const bridge = `(() => { let n = 0, listen; const waiting = new Map();
    addEventListener("message", (e) => { if (e.data.changed) listen?.(e.data.changed); else waiting.get(e.data.n)?.(e.data.r); });
    const send = (op, text, revision) => new Promise((done, fail) => { waiting.set(++n, (r) => ("error" in r ? fail(Error(r.error)) : done(r.value))); parent.postMessage({ n, op, text, revision }, "*"); });
    window.anypath = {
      ready: Promise.resolve({ platform: "${platform}", device: "${d.name}" }),
      request: (op) => send("request"),
      sync: { get: () => send("sync.get"), set: (value, revision) => send("sync.set", value, revision), onChange: (f) => { listen = f; } },
      secret: Object.fromEntries(["get", "set", "setup", "seal", "open", "backup", "restore"].map((op) => [op, (text) => send("secret." + op, text)])),
    }; })()`;
  await tab.setContent(`<style>body{margin:0;background:${theme ? "#12171d" : "#f7f9fb"}}iframe{border:0;width:100%;height:100vh;display:block}</style><iframe sandbox="allow-scripts"></iframe>`);
  await tab.evaluate((text) => {
    const f = document.querySelector("iframe");
    addEventListener("message", async (e) => {
      const { n, op, text, revision } = e.data;
      f.contentWindow.postMessage({ n, r: await window.toHost(op, text, revision) }, "*");
    });
    f.srcdoc = text;
  }, await prepare(html.replace("</head>", () => `<style>${theme}</style></head>`), bridge));
  space.tabs.add(tab);
  const view = tab.frameLocator("iframe");
  return {
    d,
    tab,
    view,
    click: (name) => view.getByRole("button", { name, exact: true }).last().click(), // 对话框在最后
    type: async (label, text) => {
      await view.getByLabel(label, { exact: true }).click();
      await tab.keyboard.press("Control+A");
      await tab.keyboard.type(text);
    },
    names: () => view.locator("#list b").allTextContents(),
    sees: (t) => view.getByText(t).first().waitFor(),
    close: () => (space.tabs.delete(tab), context.close()),
    fits: async () => assert.ok(await view.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth), "超出宽度"),
  };
}
const shot = async (w, name) => process.env.SHOTS && (await w.tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }));
const until = async (check) => {
  for (let i = 0; !(await check()); i++) {
    assert(i < 150, String(check));
    await new Promise((r) => setTimeout(r, 30));
  }
};
const same = async (w, names) => until(async () => (await w.names()).join() === names.join());
const link = (name, secret, more = "") => `otpauth://totp/${encodeURIComponent(name)}?secret=${secret}${more}`;

try {
  const [a, b] = await Promise.all([open({ name: "a" }), open({ name: "b" }, { theme: dark, width: 360, platform: "android" })]);

  // 空列表；扫码添加；无效的二维码说明原因；取消不报错
  await a.sees("还没有账号");
  await shot(a, "empty");
  await a.click("添加账号");
  await shot(a, "add");
  a.d.scans.push("https://example.org", link("GitHub:me@example.org", "JBSWY3DPEHPK3PXP", "&issuer=GitHub"));
  await a.click("识别二维码");
  await a.sees("这不是两步验证的二维码或链接");
  await a.click("识别二维码");
  await a.sees("已添加 1 个账号");
  const main = a.view.getByRole("button", { name: /^复制验证码 · GitHub/ });
  const item = logic.parse(link("x", "JBSWY3DPEHPK3PXP")).items[0];
  const now = () => [0, 1].map((n) => logic.code(item, logic.step(item, Date.now() - n * 1000)));
  await until(async () => now().includes((await a.view.locator(".code").textContent()).replace(" ", "")));
  await main.click();
  await a.sees("已复制");
  assert.ok(now().includes(await a.tab.evaluate(() => navigator.clipboard.readText()).catch(() => now()[0])));

  // 手动填写：逐键输入，回车保存；错误留在表单里；也能粘贴链接
  await a.click("添加");
  await a.type("密钥或链接", "jbsw y3dp 0");
  await a.type("网站", "Example");
  await a.tab.keyboard.press("Enter");
  await a.sees("密钥里有不该出现的字符");
  await a.type("密钥或链接", "JBSWY3DPEHPK3PXP");
  await a.tab.keyboard.press("Enter");
  await a.sees("「GitHub」已经有了");
  await a.type("密钥或链接", "gezd gnbv gy3t qojq");
  await a.type("账号", "alice");
  await a.view.getByText("更多选项").click();
  await a.view.getByLabel("位数").selectOption("8");
  await shot(a, "add-manual");
  await a.tab.keyboard.press("Tab");
  await a.click("添加");
  await a.view.locator("dialog").waitFor({ state: "hidden" });
  await same(a, ["GitHub", "Example"]);
  assert.match(await a.view.locator(".code").nth(1).textContent(), /^\d{4} \d{4}$/);
  assert.equal(space.writes, 0, "没有开启同步时不写服务器");

  // Google 导出分成两张
  await a.click("添加");
  const lots = [exported([{ secret: "one1234567", name: "微博:张三", issuer: "微博" }, { secret: "counter123", name: "旧系统", type: 1, counter: 4 }], { size: 2, index: 0 }), exported([{ secret: "two1234567", name: "Cloudflare:very-long-address-for-testing@subdomain.example.org", issuer: "Cloudflare" }], { size: 2, index: 1 })];
  a.d.scans.push(...lots);
  await a.click("识别二维码");
  await a.sees("还差 1 张");
  await shot(a, "import");
  await a.click("识别下一张");
  await a.view.locator("dialog").waitFor({ state: "hidden" });
  await same(a, ["GitHub", "Example", "微博", "旧系统", "Cloudflare"]);

  // 按次数：先记下再显示，再点是复制，下一个才换
  const old = logic.account({ type: "hotp", secret: logic.base32(Buffer.from("counter123")), name: "旧系统" });
  const row = a.view.locator("li").filter({ hasText: "旧系统" });
  const codeOf = async () => (await row.locator(".code").textContent()).replace(" ", "");
  a.d.full = true;
  await a.click("显示验证码 · 旧系统");
  await a.sees("无法写入本机加密数据");
  assert.equal(await codeOf(), "••••••");
  a.d.full = false;
  await a.click("显示验证码 · 旧系统");
  await until(async () => (await codeOf()) === logic.code(old, 5));
  await row.locator(".item").click();
  assert.equal(await codeOf(), logic.code(old, 5));
  await a.click("下一个 · 旧系统");
  await until(async () => (await codeOf()) === logic.code(old, 6));
  await shot(a, "list");

  // 搜索、排序、改名、删除
  await a.type("搜索", "cloud");
  await same(a, ["Cloudflare"]);
  await a.type("搜索", "zzz");
  await a.sees("没有找到「zzz」");
  await a.tab.keyboard.press("Escape");
  const boxes = (w) => w.view.locator("#list li").evaluateAll((all) => all.map((n) => { const r = n.getBoundingClientRect(); return [r.x, r.width, r.height].map(Math.round).join(); }));
  await until(async () => (await a.names()).length === 5);
  const places = await boxes(a);
  await a.click("整理");
  assert.deepEqual(await boxes(a), places, "整理时卡片不挪位置、不变大小");
  assert.equal(await a.view.getByRole("button", { name: "添加", exact: true }).count(), 0);
  // 键盘：左右一个，上下一行（1000 宽是三列），到头不动
  await a.view.getByRole("button", { name: "移动 · Cloudflare" }).focus();
  await a.tab.keyboard.press("ArrowLeft");
  await same(a, ["GitHub", "Example", "微博", "Cloudflare", "旧系统"]);
  await until(() => a.view.getByRole("button", { name: "移动 · Cloudflare" }).evaluate((n) => n === document.activeElement));
  await a.tab.keyboard.press("ArrowUp");
  await same(a, ["Cloudflare", "GitHub", "Example", "微博", "旧系统"]);
  await until(() => a.view.getByRole("button", { name: "移动 · Cloudflare" }).evaluate((n) => n === document.activeElement));
  await a.tab.keyboard.press("ArrowUp");
  await a.tab.keyboard.press("ArrowRight");
  await same(a, ["GitHub", "Cloudflare", "Example", "微博", "旧系统"]);
  // 鼠标拖整张卡片；途中按 Esc 取消；只点一下不改
  const card = (name) => a.view.locator("#list li").filter({ has: a.view.locator("b").getByText(name, { exact: true }) });
  const lift = async (from, to) => {
    const [p, q] = [await card(from).boundingBox(), await card(to).boundingBox()];
    await a.tab.mouse.move(p.x + 80, p.y + 20);
    await a.tab.mouse.down();
    await a.tab.mouse.move(q.x + 150, q.y + 40, { steps: 6 });
    await a.view.locator(".dragging").waitFor();
  };
  await lift("旧系统", "GitHub");
  await shot(a, "drag");
  await a.tab.keyboard.press("Escape");
  await a.tab.mouse.up();
  await a.view.locator(".dragging").waitFor({ state: "detached" });
  await same(a, ["GitHub", "Cloudflare", "Example", "微博", "旧系统"]);
  const saved = a.d.text;
  await card("GitHub").click({ position: { x: 80, y: 20 } });
  assert.equal(a.d.text, saved);
  await lift("GitHub", "Example");
  await a.tab.mouse.up();
  await same(a, ["Cloudflare", "Example", "GitHub", "微博", "旧系统"]);
  await lift("Cloudflare", "GitHub");
  await a.tab.mouse.up();
  await same(a, ["Example", "GitHub", "Cloudflare", "微博", "旧系统"]);
  await a.click("修改 · 微博");
  await a.type("网站", "Weibo");
  await a.view.getByText("转到别的验证器").click();
  await a.sees(/^otpauth:\/\/totp\//);
  await shot(a, "edit");
  await a.view.getByLabel("网站", { exact: true }).press("Enter");
  await same(a, ["Example", "GitHub", "Cloudflare", "Weibo", "旧系统"]);
  await a.click("删除 · Example");
  await a.sees("请先在网站上关闭两步验证");
  await shot(a, "delete");
  await a.tab.mouse.click(5, 5); // 点空白处等于取消
  await a.view.locator("dialog").waitFor({ state: "hidden" });
  assert.equal((await a.names()).length, 5);
  await a.click("删除 · Example");
  await a.click("删除");
  await same(a, ["GitHub", "Cloudflare", "Weibo", "旧系统"]);
  assert.ok(!a.d.text.includes("GEZDGNBVGY3TQOJQ"), "密钥已清除");
  await shot(a, "arrange");
  await a.click("完成");

  // 另一台（手机）自己有一个账号；两台都开启同步后内容合并
  b.d.scans.push(link("Phone:me", "MFRGGZDFMZTWQ2LK"));
  await b.click("添加账号");
  await b.click("识别二维码");
  await same(b, ["Phone"]);
  const enable = async (w) => {
    await w.click("同步与备份");
    await w.click("开启同步");
    await w.sees("把同步密钥抄下来");
    await shot(w, "enable-" + w.d.name);
    await w.click("开启");
    await w.sees("已开启同步");
  };
  await enable(a);
  assert.match(space.value, /^2\.1\./);
  await enable(b);
  const all = ["Cloudflare", "GitHub", "Phone", "Weibo", "旧系统"];
  for (const w of [a, b]) await until(async () => (await w.names()).sort().join() === all.join());
  assert.equal((await a.names()).join(), (await b.names()).join());
  await b.tab.waitForTimeout(100);
  const settled = space.writes;
  await b.tab.waitForTimeout(300);
  assert.equal(space.writes, settled, "没有变化时不反复写");
  await shot(b, "narrow");
  await b.fits();

  // 断网时修改，本机立即生效，恢复后同步；其间另一台的修改也保留
  space.offline = true;
  await b.click("整理");
  await shot(b, "narrow-arrange");
  await b.fits();
  // 触屏：拖点排序，拖卡片其他地方不排序
  const touch = await b.tab.context().newCDPSession(b.tab);
  const swipe = async (from, to) => {
    const send = (type, p) => touch.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [p] : [] });
    const [p, q] = [await from.boundingBox(), await to.boundingBox()].map((r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }));
    await send("touchStart", p);
    for (let n = 1; n <= 8; n++) await send("touchMove", { x: p.x, y: p.y + ((q.y - p.y) * n) / 8 });
    await b.tab.waitForTimeout(60);
    await send("touchEnd");
  };
  const order = await b.names();
  const cards = b.view.locator("#list li");
  await swipe(cards.nth(0).locator(".text"), cards.nth(2).locator(".text"));
  assert.deepEqual(await b.names(), order);
  await b.view.locator("body").evaluate(() => scrollTo(0, 0));
  await swipe(cards.nth(0).locator(".grip"), cards.nth(2).locator(".grip"));
  await same(b, [order[1], order[2], order[0], ...order.slice(3)]);
  await b.click("删除 · GitHub");
  await b.click("删除");
  await until(async () => !(await b.names()).includes("GitHub"));
  await b.click("完成");
  await b.click("同步与备份");
  await b.sees("连不上空间服务器");
  await shot(b, "narrow-settings");
  await b.fits();
  space.offline = false;
  a.d.scans.push(link("New", "NBSWY3DPEB3W64TM"));
  await a.click("添加");
  await a.click("识别二维码");
  await until(async () => (await a.names()).includes("New"));
  await b.click("立即同步");
  for (const w of [a, b]) await until(async () => (await w.names()).sort().join() === ["Cloudflare", "New", "Phone", "Weibo", "旧系统"].join());
  await b.click("关闭");

  // 重新打开：断网也能看到
  space.offline = true;
  await b.close();
  const c = await open(b.d, { platform: "android", width: 360 });
  await until(async () => (await c.names()).length === 5);
  space.offline = false;

  // 换过密钥：验证码照常，输入新密钥后合并
  space.key = 2;
  serve(a.d, "secret.setup");
  await a.click("同步与备份");
  await a.click("立即同步");
  await until(() => space.value.startsWith("2.2."));
  await a.click("关闭");
  await c.sees("这台设备没有账号现在的同步密钥");
  assert.equal((await c.names()).length, 5);
  await shot(c, "locked");
  await c.fits();
  await c.click("设置同步密钥");
  await until(async () => !(await c.view.locator("#notice").isVisible()));
  // 数据是用丢掉的密钥加密的：确认后覆盖
  put("2.9.AAAA");
  await a.sees("这台设备没有账号现在的同步密钥");
  await a.click("设置同步密钥");
  await a.sees("用的是已经换掉的密钥");
  await a.click("上传");
  await until(() => space.value.startsWith("2.2."));

  // 时钟不准
  space.skew = 95_000;
  await a.click("同步与备份");
  await a.click("立即同步");
  await a.sees(/相差 9\d 秒/);
  space.skew = 0;
  await a.click("立即同步");
  await until(async () => !(await a.view.locator("#notice").isVisible()));
  await shot(a, "settings");

  // 从其他验证器导入：说明原因可重试；核对后才加入；再导入时跳过已有的
  const other = await open({ name: "o" }, { width: 360, theme: dark });
  await other.click("从其他验证器导入");
  await shot(other, "bring");
  await other.fits();
  const file = other.view.locator("input[type=file]");
  const give = (name, text) => file.setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  await give("authenticator.json", JSON.stringify({ k: { dataType: "Key", id: "k" } }));
  await other.sees("这个文件是加密的");
  await shot(other, "bring-encrypted");
  await give("empty.txt", "");
  await other.sees("内容是空的");
  const lines = [link("GitHub:me", "JBSWY3DPEHPK3PXP", "&issuer=GitHub"), link("Very long name for a narrow screen:somebody.with.a.long.address@example.org", "MFRGGZDF"), link("坏的", "018")];
  await give("authenticator.txt", lines.join("\r\n"));
  await other.sees("将添加 2 个账号");
  await other.sees("不能导入：");
  assert.equal(other.d.text, "", "核对之前不保存");
  await shot(other, "review");
  await other.fits();
  await other.click("返回");
  await other.view.getByLabel("粘贴链接，每行一个").fill(lines[0]);
  await other.click("下一步");
  await other.sees("将添加 1 个账号");
  await other.click("添加");
  await same(other, ["GitHub"]);
  // 往单行输入框里粘贴几行，直接进入核对
  await other.click("添加");
  await other.view.getByLabel("密钥或链接").evaluate((input, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, lines.join("\n"));
  await other.sees("已有，跳过");
  await other.click("添加");
  await until(async () => (await other.names()).length === 2);
  // 复制为通用文本
  await other.click("同步与备份");
  await shot(other, "bring-settings");
  await other.click("复制为通用文本");
  await other.sees("内容没有加密");
  await shot(other, "plain");
  await other.view.locator("body").evaluate(() => document.addEventListener("copy", () => (window.copied = document.activeElement.value), true));
  await other.click("复制");
  await other.sees("已复制");
  const copied = await other.view.locator("body").evaluate(() => window.copied);
  assert.equal(logic.imported(copied).items.length, 2);
  await other.close();

  // 备份：恢复只加入没有的
  await a.click("导出备份");
  await a.sees("已导出：");
  await a.click("从 AnyPath 备份恢复");
  await a.sees("备份里的账号都已经有了");
  const fresh = await open({ name: "f", file: a.d.file });
  await fresh.click("从 AnyPath 备份恢复");
  await until(async () => (await fresh.names()).length === 5);
  const [x, y] = [a, fresh].map((w) => logic.listed(JSON.parse(w.d.text).items).map((i) => [i.issuer, i.name, i.secret, i.counter]));
  assert.deepEqual(x, y);

  // 关闭并删除服务器上的密文：另一台保留账号，由用户决定要不要重新上传
  await a.click("关闭同步");
  await a.view.getByLabel("同时删除空间服务器上的密文（其他设备也会停止同步）").check();
  await a.click("关闭同步");
  await until(() => space.value === "");
  await c.sees("已被清空");
  assert.equal((await c.names()).length, 5);
  await c.click("重新上传");
  await c.click("上传");
  await until(() => space.value.startsWith("2.2."));

  // 本机内容打不开：说明原因，不当作空列表；确认后才重新开始
  const lost = await open({ name: "l", text: a.d.text, lost: true });
  await lost.sees("系统安全存储里的密钥不在了");
  assert.equal(await lost.view.locator("#app").isVisible(), false);
  await shot(lost, "lost");
  await lost.click("重新开始");
  await lost.sees("从空列表开始");
  await lost.view.getByRole("dialog").getByRole("button", { name: "重新开始" }).click();
  await lost.sees("还没有账号");
  const web = await open({ name: "w" }, { platform: "web" });
  await web.sees("只能在 AnyPath 客户端里使用");

  // 倒计时：最后 5 秒变色，到点换码
  const timed = await open({ name: "t", text: a.d.text }, { clock: new Date("2027-01-01T00:00:20Z") });
  const first = timed.view.locator("li").first();
  await first.locator(".code").waitFor();
  const before = await first.locator(".code").textContent();
  assert.equal(await timed.view.locator(".late").count(), 0);
  await timed.tab.clock.runFor(6000);
  await timed.view.locator(".late").first().waitFor();
  await shot(timed, "late");
  await timed.tab.clock.runFor(5000);
  await until(async () => (await first.locator(".code").textContent()) !== before && !(await timed.view.locator(".late").count()));
  await Promise.all([lost, web, timed, c].map((w) => w.close()));

  await english(a.tab, "authenticator", { data: ["旧系统"], time: 12000, skip: ["Scan QR code"] });
  assert.deepEqual(errors, []);
  console.log("Authenticator view passed");
} finally {
  await browser.close();
}
