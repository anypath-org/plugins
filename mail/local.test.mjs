// 「邮箱」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的内容
// 策略），在 Chromium 中操作；后端是真实的插件程序，邮箱是本机的模拟服务。
// 从主仓库根目录运行：node ../plugins/mail/local.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
const me = "me@example.com";

const work = mkdtempSync(join(tmpdir(), "mail-"));
const data = join(work, "data"),
  saves = join(work, "附件"),
  pages = join(work, "pages"),
  ca = join(work, "ca.pem");
mkdirSync(data);
mkdirSync(saves);
const cwd = join(here, "../mail-service");
execFileSync("go", ["build", "-tags", "fake", "-o", join(work, "program"), "."], { cwd });
execFileSync("go", ["build", "-o", join(work, "server"), "./testdata/server"], { cwd });

const server = spawn(join(work, "server"), [me, ca], { stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
const answer = async () => JSON.parse((await answers.next()).value);
const ports = await answer();
const mailbox = (c) => (server.stdin.write(JSON.stringify(c) + "\n"), answer());
const deliver = (raw, folder = "INBOX") => mailbox({ add: folder, raw: raw.replaceAll("\n", "\r\n") });

const token = randomBytes(16).toString("hex");
const child = spawn(join(work, "program"), [], {
  env: {
    ...process.env,
    HOME: work,
    ANYPATH_DATA: data,
    ANYPATH_TOKEN: token,
    ANYPATH_LISTEN: "127.0.0.1:0",
    FAKE_CA: ca,
    FAKE_MICROSOFT: ports.microsoft,
    FAKE_IMAP: ports.imap,
    FAKE_SUBMIT: ports.submit,
    FAKE_BROWSER: pages,
  },
  stdio: ["ignore", "pipe", "inherit"],
});
const lines = [];
const address = await new Promise((done) =>
  createInterface({ input: child.stdout }).on("line", (l) => {
    if (lines.push(l) === 1) done(l);
  }),
);
const local = async (path, init = {}) => {
  const r = await fetch(`http://${address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
  return { status: r.status, body: await r.text() };
};
async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}

const read = reader(here);
// 与宿主相同的处理：加上内容策略，只放行包里的脚本。
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));
const page = (ready, theme) => {
  const bridge = `(() => { let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      pickDirectory: () => Promise.resolve(${JSON.stringify(saves)}),
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    }; })()`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "main.js", "compose.js", "style.css"]);
  let html = read("index.html").replace(
    '<link rel="stylesheet" href="style.css" />',
    () => `<style>${theme || ""}</style><style>${read("style.css")}</style>`,
  );
  html = html.replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);
  return prepare(html, bridge);
};
const dark =
  ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const b64 = (s) => Buffer.from(s).toString("base64");
await deliver(`From: ann@example.org\nTo: ${me}\nSubject: hello\nMessage-ID: <hello@example.org>\n\nplain text, see https://example.org/a?b=1&c=2.\n`);
await deliver(`From: =?utf-8?B?${b64("小林")}?= <lin@example.org>
To: ${me}, =?utf-8?B?${b64("同事")}?= <mate@example.org>
Subject: =?utf-8?B?${b64("设计稿和报告")}?=
Message-ID: <rich@example.org>
References: <first@example.org>
Content-Type: multipart/mixed; boundary=A

--A
Content-Type: multipart/related; boundary=B

--B
Content-Type: text/html; charset=utf-8

<style>#app{display:none}</style><script>parent.hacked=1;top.hacked=1</script>
<div style="position:fixed;inset:0;z-index:99;background:red"><h2>你好</h2><p onclick="hacked=1">请看<b>附件</b>。</p></div>
<p><a href="https://example.org/真的?x=1">https://bank.example/</a> <a href="mailto:boss@example.org?subject=hi&bcc=spy@example.org">写信</a> <a href="javascript:alert(1)">坏</a></p>
<img src="cid:p@x" width="40" height="40"><img src="https://track.example/pixel.png" onerror="hacked=1">
<table border="1" width="1400"><tr><td>很宽的表格</td><td>右边</td></tr></table>
--B
Content-Type: image/png
Content-ID: <p@x>
Content-Transfer-Encoding: base64

${png}
--B--
--A
Content-Type: application/pdf
Content-Disposition: attachment; filename="=?utf-8?B?${b64("报告.pdf")}?="
Content-Transfer-Encoding: base64

${b64("pdf data")}
--A--
`);

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
try {
  const tab = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  const outside = [];
  await tab.route(/^https?:/, (r) => (outside.push(r.request().url()), r.fulfill({ contentType: "image/png", body: Buffer.from(png, "base64") })));
  await tab.exposeFunction("toProgram", local);
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) => e.source.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*")),
  );
  const open = async (ready, theme) => tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), await page(ready, theme));
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });
  const toast = async (text) => {
    await v.locator("#toasts").getByText(text).first().waitFor();
    await v.locator("#toasts").evaluate((n) => n.replaceChildren());
  };
  const row = (text) => v.locator("#rows li").filter({ hasText: text });
  const inside = (f, x) => v.locator("body").evaluate(f, x);
  const fits = async (what) => assert.equal(await inside(() => document.documentElement.scrollWidth <= innerWidth), true, what + "横向溢出");

  await open({ platform: "android", local: false });
  await v.getByText("只能在 Windows、macOS 或 Linux 电脑上使用", { exact: false }).waitFor();
  assert.equal(await button("写信").count(), 0);
  await open({ platform: "windows", local: false });
  await v.getByText("插件程序还没有就绪", { exact: false }).waitFor();

  // 添加账号：按域名选类型；失败时表单保留、什么也没存。
  const pc = { platform: "windows", local: true };
  await open(pc);
  await v.getByText("还没有邮箱账号", { exact: false }).waitFor();
  assert.equal(await button("返回").isVisible(), false);
  await button("添加邮箱").click();
  await v.getByLabel("邮箱地址", { exact: true }).fill("x@163.com");
  await v.getByLabel("邮箱地址", { exact: true }).press("Tab");
  assert.equal(await v.getByRole("radio", { name: "163 邮箱" }).isChecked(), true);
  await v.getByLabel("授权码").waitFor();
  await shot(tab, "mail-add");
  await v.getByRole("radio", { name: "其他邮箱" }).click();
  await v.getByLabel("邮箱地址", { exact: true }).fill(me);
  await v.getByLabel("密码", { exact: true }).fill("wrong");
  await v.getByLabel("显示名称", { exact: false }).fill("张三");
  await v.getByLabel("收信服务器（IMAP）").fill("localhost");
  await v.getByLabel("收信端口").fill(String(ports.imap));
  await v.getByLabel("发信服务器（SMTP）").fill("localhost");
  await v.getByLabel("发信端口").fill(String(ports.smtp));
  await button("验证并添加").click();
  await v.getByText("收信服务器：邮箱拒绝登录", { exact: false }).waitFor();
  await shot(tab, "mail-add-failed");
  assert.equal(await v.getByLabel("邮箱地址", { exact: true }).inputValue(), me);
  assert.equal(JSON.parse((await local("state")).body).accounts.length, 0);
  await v.getByLabel("密码", { exact: true }).fill("right");
  await v.getByLabel("密码", { exact: true }).press("Enter");
  await toast("已添加 " + me);

  // 看信：读过的变已读；清理后的内容碰不到界面，网络图片要点了才加载。
  await row("设计稿和报告").waitFor();
  assert.equal(await v.locator("#rows li.unseen").count(), 2);
  await button("收件箱 2").waitFor();
  await row("设计稿和报告").getByRole("button").click();
  await v
    .getByRole("heading", { name: "你好" })
    .waitFor({ timeout: 2000 })
    .catch(() => {}); // 封闭的影子树，下面按文字核对
  await v.locator("#people").getByText("小林 <lin@example.org>").waitFor();
  await v.locator("#rows li.unseen").filter({ hasText: "hello" }).waitFor();
  await until("已读", async () => (await v.locator("#rows li.unseen").count()) === 1);
  await v.getByText("没有加载邮件里的网络图片", { exact: false }).waitFor();
  await shot(tab, "mail-read");
  assert.deepEqual(outside, []);
  assert.equal(await inside(() => window.hacked === undefined && getComputedStyle(document.getElementById("app")).display), "grid");
  assert.equal(await tab.evaluate(() => window.hacked), undefined);
  await fits("三栏");
  await button("显示图片").click();
  await until("图片", () => outside.length);
  assert.deepEqual(outside, ["https://track.example/pixel.png"]);

  // 链接：点正文里真实坐标上的链接。影子树封闭，用坐标找。
  const click = async (find) => {
    const box = await v.locator(".sheet-of-mail").boundingBox();
    for (let y = box.y + 8; y < box.y + box.height; y += 8)
      for (let x = box.x + 20; x < box.x + 400; x += 12) {
        await tab.mouse.move(x, y);
        await tab.mouse.click(x, y);
        if (await find()) return;
      }
    throw Error("没有点到链接");
  };
  await click(() => existsSync(pages));
  assert.match(readFileSync(pages, "utf8").split("\n")[0], /^https:\/\/example\.org\/%E7%9C%9F%E7%9A%84\?x=1$/);
  await click(() => v.locator("#compose").isVisible());
  assert.equal(await v.getByLabel("收件人", { exact: true }).inputValue(), "boss@example.org");
  assert.equal(await v.getByLabel("主题", { exact: true }).inputValue(), "hi");
  assert.equal(await inside(() => document.getElementById("c-bcc").value), "");
  await button("关闭").click(); // 没改过，直接关

  // 附件
  await button("账号与设置").click();
  await button("更改").click();
  await toast("已更改");
  await shot(tab, "mail-settings");
  await button("返回").click();
  await button("保存 · 报告.pdf").click();
  await toast("已保存「报告.pdf」");
  await button("保存 · 报告.pdf").click();
  await toast("已保存「报告 (2).pdf」");
  assert.equal(readFileSync(join(saves, "报告.pdf"), "utf8"), "pdf data");

  // 全部回复：收件人、引用和会话头。
  await button("全部回复").click();
  assert.equal(await v.getByLabel("收件人", { exact: true }).inputValue(), "小林 <lin@example.org>");
  assert.equal(await v.getByLabel("抄送", { exact: true }).inputValue(), "同事 <mate@example.org>");
  assert.equal(await v.getByLabel("主题", { exact: true }).inputValue(), "Re: 设计稿和报告");
  const text = v.getByLabel("正文");
  assert.match(await text.inputValue(), /小林 <lin@example\.org> 写道：\n(> .*\n)*> 请看附件。/);
  await tab.keyboard.type("收到，谢谢。");
  await v.getByLabel("密送", { exact: true }).fill("secret@example.org");
  await v.locator("#c-input").setInputFiles([{ name: "图 1.txt", mimeType: "text/plain", buffer: Buffer.alloc(3 << 20, "a") }]);
  await v.locator("#c-files").getByText("3.0 MB").waitFor();
  await shot(tab, "mail-compose");
  await v.getByLabel("收件人", { exact: true }).fill("nobody@example.org");
  await button("发送").click();
  await v.getByText("不接受收件人 nobody@example.org", { exact: false }).waitFor();
  assert.match(await text.inputValue(), /^收到，谢谢。/);
  await v.getByLabel("收件人", { exact: true }).fill("小林 <lin@example.org>");
  await button("发送").click();
  await toast("已发送");
  const [sent] = await mailbox({ sent: true });
  assert.deepEqual(sent.To, ["lin@example.org", "mate@example.org", "secret@example.org"]);
  assert.match(sent.Raw, /In-Reply-To: <rich@example\.org>\r\nReferences: <first@example\.org>\r\n <rich@example\.org>/);
  assert.doesNotMatch(sent.Raw, /secret@/);
  await button("已发送").click();
  await row("同事").or(row("小林")).waitFor();
  assert.equal(await v.locator("#rows li").count(), 1);

  // 关闭写了一半的信：存草稿，再打开继续写。
  await button("写信").click();
  await v.getByLabel("主题", { exact: true }).fill("草稿一");
  await text.fill("写到一半");
  await v.locator("#c-input").setInputFiles([{ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("file") }]);
  await v.locator("#c-files").getByText("4 B").waitFor();
  await button("关闭").click();
  await v.getByRole("dialog").getByRole("button", { name: "存草稿" }).click();
  await toast("已存草稿");
  await button("草稿箱").click();
  await row("草稿一").getByRole("button").click();
  await button("继续编辑").click();
  assert.equal(await text.inputValue(), "写到一半");
  await v.locator("#c-files").getByText("a.txt").waitFor();
  await v.getByLabel("收件人", { exact: true }).fill("ann@example.org");
  await button("存草稿").click();
  await toast("已存草稿");
  await button("发送").click();
  await toast("已发送");
  await v.getByText("没有邮件。").waitFor();
  const second = (await mailbox({ sent: true }))[1];
  assert.match(second.Raw, new RegExp(b64("file")));

  // 新邮件自己出现，并提醒；之后批量操作。
  await button("收件箱 1").click();
  await deliver(`From: Bob <bob@example.org>\nSubject: news\n\nx\n`);
  await row("news").waitFor();
  await until("提醒", () => lines.some((l) => l.includes('"Bob"') && l.includes('"news"')));
  await v.getByRole("checkbox", { name: "选择 · news" }).check();
  await v.getByRole("checkbox", { name: "选择 · hello" }).check();
  await v.getByText("已选 2 封").waitFor();
  await shot(tab, "mail-picked");
  await button("标为已读").click();
  await until("都已读", async () => (await v.locator("#rows li.unseen").count()) === 0);
  await v.getByLabel("把所选邮件移到").selectOption({ label: "其他文件夹" });
  await toast("已移动");
  await until("移走", async () => (await v.locator("#rows li").count()) === 1);
  await mailbox({ cut: true });
  await button("其他文件夹").click();
  await row("hello").getByRole("button").click();
  await button("加星标").click();
  await button("取消星标").waitFor();
  await v.locator("#read").getByRole("button", { name: "删除", exact: true }).click();
  await toast("已移到「已删除」");
  await button("已删除").click();
  await row("hello").getByRole("button").click();
  await v.locator("#read").getByRole("button", { name: "删除", exact: true }).click();
  await v.getByRole("dialog").getByRole("button", { name: "永久删除" }).click();
  await toast("已永久删除");
  await v.getByText("没有邮件。").waitFor();
  await v.getByLabel("搜索此文件夹").fill("xyz");
  await v.getByLabel("搜索此文件夹").press("Enter");
  await v.getByText("没有找到邮件。").waitFor();

  // 移除后可以用微软登录同一个地址（模拟的登录页立即同意）。
  await button("账号与设置").click();
  await button("修改 · " + me).click();
  assert.equal(await v.getByLabel("密码", { exact: false }).inputValue(), "");
  await v.getByLabel("显示名称", { exact: false }).fill("李四");
  await button("保存").click();
  await toast("已保存");
  await button("移除 · " + me).click();
  await v.getByRole("dialog").getByRole("button", { name: "移除" }).click();
  await toast("已移除");
  await button("添加邮箱").click();
  await v.getByRole("radio", { name: "Outlook" }).click();
  await v.getByLabel("邮箱地址", { exact: true }).fill(me);
  const opened = () =>
    readFileSync(pages, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.includes("/authorize"));
  await button("用微软账号登录").click();
  await until("登录页", () => opened().length === 1);
  await button("取消登录").click();
  await until("取消", () => button("用微软账号登录").isEnabled());
  await button("用微软账号登录").click();
  await until("登录页", () => opened().length === 2);
  await shot(tab, "mail-outlook");
  execFileSync("curl", ["-sfL", "--cacert", ca, "-o", "/dev/null", opened()[1]]);
  await toast("已添加 " + me);
  await row("设计稿和报告").waitFor();

  // 窄屏：一次一栏；深色。
  await tab.setViewportSize({ width: 380, height: 760 });
  await open(pc, dark);
  await row("设计稿和报告").waitFor();
  await fits("窄屏列表");
  await shot(tab, "mail-narrow-list");
  await button("文件夹").click();
  await button("收件箱").click();
  await row("设计稿和报告").getByRole("button").click();
  await v.locator("#people").getByText("小林 <lin@example.org>").waitFor();
  await fits("窄屏邮件");
  await shot(tab, "mail-narrow-read");
  await button("回复").click();
  await fits("窄屏写信");
  await shot(tab, "mail-narrow-compose");
  await button("关闭").click();
  await button("返回列表").click();
  await row("设计稿和报告").waitFor();
  await tab.setViewportSize({ width: 1200, height: 800 });
  await row("设计稿和报告").getByRole("button").click();
  await v.locator("#people").getByText("小林 <lin@example.org>").waitFor();
  await shot(tab, "mail-dark");
  await tab.setViewportSize({ width: 800, height: 700 });
  await fits("中等宽度");
  await shot(tab, "mail-medium");

  await english(tab, "mail");
  assert.deepEqual(errors, []);
  console.log("mail local.test 通过");
} catch (e) {
  for (const p of browser.contexts().flatMap((c) => c.pages())) await p.screenshot({ path: "/tmp/mail/failed.png" }).catch(() => {});
  throw e;
} finally {
  await browser.close();
  child.kill();
  server.kill();
}
