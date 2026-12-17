// 「本机网盘」放进与宿主相同的隔离框架（sandbox="allow-scripts"），在 Chromium
// 中操作；后端是真实的插件程序，网盘是本地 WebDAV（rclone 测试用的 Go 服务）。
// 从主仓库根目录运行：node ../plugins/drives/local.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, start } from "./rig.mjs";
import { files } from "./assemble.mjs";

const { drive, dav, local, stop } = await start();
mkdirSync(join(dav.dir, "电影"));
writeFileSync(join(dav.dir, "电影", "a.txt"), "hi");
const parts = files();
// A stand-in for the host bridge; local requests reach the real program.
const page = (hasLocal) => {
  let html = parts["index.html"].replace('<link rel="stylesheet" href="style.css" />', () => `<style>${parts["style.css"]}</style>`);
  for (const name of ["logic.js", "product.js", "main.js", "local.js"])
    html = html.replace(`<script src="${name}"></script>`, () => `<script>${parts[name]}</script>`);
  const bridge = `let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve({ platform: "macos", mesh: true, local: ${hasLocal} }),
      devices: async () => [],
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    };`;
  return html.replace("<script>", () => `<script>${bridge}</script><script>`);
};

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
try {
  const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  await tab.exposeFunction("toProgram", local);
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) =>
      e.source.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*"),
    ),
  );
  const open = (hasLocal) => tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(hasLocal));
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });
  const toast = (text) => v.locator("#toasts").getByText(text).first().waitFor();

  // No program here: only a hint where to add drives.
  await open(false);
  await v.getByText("在一台电脑上安装「网盘」").waitFor();
  assert.equal(await button("本机网盘").count(), 0);

  await open(true);
  await button("本机网盘").click();
  await v.getByText("还没有添加网盘。").waitFor();
  await button("添加网盘").click();
  assert.equal(await v.getByRole("radio").count(), 4);
  await shot(tab, "drives-add-pikpak");
  await v.getByRole("radio", { name: "S3" }).click();
  await v.getByLabel("Secret Access Key").waitFor();
  await v.getByRole("radio", { name: "SMB" }).click();
  // SMB never uses a proxy; the others may.
  assert.equal(await v.getByRole("checkbox").count(), 0);
  await v.getByRole("radio", { name: "WebDAV" }).click();
  await v.getByRole("checkbox").waitFor();

  // Required fields, then a wrong password: nothing is saved, the form stays.
  await button("验证并添加").click();
  await v.getByText("请填写地址").waitFor();
  await v.getByLabel("地址", { exact: true }).fill(dav.url);
  await v.getByLabel("用户名（可不填）").fill("test");
  await v.getByLabel("密码").fill("wrong");
  await v.getByLabel("显示名称").fill("家里");
  await v.getByRole("checkbox").check();
  await button("验证并添加").click();
  await v.getByText("网盘登录失败", { exact: false }).waitFor();
  await shot(tab, "drives-add-failed");
  assert.equal(await v.getByLabel("地址", { exact: true }).inputValue(), dav.url);
  assert.deepEqual(await drive(), []);
  await v.getByLabel("密码").fill("testpw");
  await v.getByLabel("密码").press("Enter");
  await toast("已添加「家里」");
  assert.deepEqual(await drive(), [{ mode: "ro", name: "家里", type: "webdav" }]);
  await v.getByText("WebDAV · 不走代理").waitFor();

  await v.getByLabel("读写方式 · 家里").selectOption("rw");
  await toast("已改为读写");
  // The password is not sent back; empty keeps it.
  await button("修改 · 家里").click();
  assert.equal(await v.getByLabel("密码").inputValue(), "");
  await v.getByLabel("起始目录（可不填）").fill("没有");
  await button("验证并保存").click();
  await v.getByText("不存在", { exact: false }).waitFor();
  await v.getByLabel("起始目录（可不填）").fill("电影");
  await v.getByLabel("显示名称").fill("影片");
  await button("验证并保存").click();
  await toast("已保存「影片」");
  await v.getByText("WebDAV · 电影 · 不走代理").waitFor();
  await shot(tab, "drives-list");

  // A new name alone needs no connection.
  await dav.stop();
  await button("修改 · 影片").click();
  await v.getByLabel("显示名称").fill("归档");
  await button("验证并保存").click();
  await toast("已保存「归档」");

  await tab.setViewportSize({ width: 400, height: 800 });
  await button("修改 · 归档").click();
  await shot(tab, "drives-edit-narrow");
  assert.equal(await v.locator("#local").evaluate((n) => n.scrollWidth <= n.clientWidth), true, "横向溢出");
  await button("取消").click();

  await button("移除 · 归档").click();
  await v.getByText("网盘中的文件不受影响", { exact: false }).waitFor();
  await button("移除").click();
  await toast("已移除「归档」");
  assert.deepEqual(await drive(), []);
  assert.deepEqual(errors, []);
  console.log("drives local ok");
} finally {
  await browser.close();
  await stop();
}
