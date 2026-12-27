// 「自动下载」：真实的插件程序从本地 WebDAV 下载到临时文件夹，界面在与宿主
// 相同的隔离框架中操作。从主仓库根目录运行：
// node ../plugins/drives/downloads.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, openLocal, start } from "./rig.mjs";

const { dav, local, stop } = await start();
mkdirSync(join(dav.dir, "下载", "剧集"), { recursive: true });
mkdirSync(join(dav.dir, "空"));
writeFileSync(join(dav.dir, "下载", "a.mp4"), "movie");
writeFileSync(join(dav.dir, "下载", "说明.txt"), "text");
writeFileSync(join(dav.dir, "下载", "剧集", "第1集.mp4"), "one");
const to = mkdtempSync(join(tmpdir(), "to-"));

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
try {
  const tab = await browser.newPage({ viewport: { width: 1000, height: 860 } });
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  const open = await openLocal(tab, local, to);
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });
  const toast = (text) => v.locator("#toasts").getByText(text).first().waitFor();
  const field = (name) => v.getByLabel(name, { exact: true });
  const arrives = async (...path) => {
    for (let i = 0; i < 80 && !existsSync(join(to, ...path)); i++) await tab.waitForTimeout(100);
    return readFileSync(join(to, ...path), "utf8");
  };

  await open(true);
  await button("本机网盘").click();
  await v.getByText("先添加网盘，再设置自动下载。").waitFor();
  assert.equal(await button("添加自动下载").isDisabled(), true);
  const added = await local("drives", {
    method: "POST",
    body: JSON.stringify({ name: "家里", type: "webdav", mode: "ro", direct: true, options: { url: dav.url, user: "test", pass: "testpw" } }),
  });
  assert.equal(added.status, 201, added.body);
  await open(true);
  await button("本机网盘").click();
  await v.getByText("还没有自动下载任务。").waitFor();

  await button("添加自动下载").click();
  assert.equal(await v.getByText("还没有自动下载任务。").isVisible(), false);
  await button("添加并开始").click();
  await v.getByText("请选择本地文件夹").waitFor();
  await button("选择网盘目录").click();
  await button("空").waitFor();
  await button("下载").click();
  await button("剧集").waitFor();
  await button("上一级").click();
  await button("下载").click();
  await button("剧集").waitFor();
  await shot(tab, "downloads-choose");
  await button("选这个目录").click();
  assert.equal(await field("网盘目录").inputValue(), "下载");
  await button("选择本地文件夹").click();
  assert.equal(await field("本地文件夹").inputValue(), to);
  await field("文件类型").selectOption("video");
  await field("最小（MB）").fill("x");
  await button("添加并开始").click();
  await v.getByText("大小请填写数字").waitFor();
  await field("最小（MB）").fill("");
  await shot(tab, "downloads-form");
  await button("添加并开始").click();
  await toast("已添加，开始检查");
  assert.equal(await arrives("a.mp4"), "movie");
  assert.equal(await arrives("剧集", "第1集.mp4"), "one");
  await v.getByText("下载了 2 个文件", { exact: false }).waitFor();
  assert.equal(existsSync(join(to, "说明.txt")), false);
  const name = "家里 / 下载";
  await v.getByText("只下载新文件 · 每 15 分钟 · 视频和字幕").waitFor();

  writeFileSync(join(dav.dir, "下载", "b.mp4"), "second");
  await button("立即检查 · " + name).click();
  assert.equal(await arrives("b.mp4"), "second");
  await v.getByText("下载了 1 个文件", { exact: false }).waitFor();

  await button("暂停 · " + name).click();
  await v.getByText("已暂停", { exact: true }).first().waitFor();
  assert.equal(await button("立即检查 · " + name).count(), 0);
  await button("继续 · " + name).click();
  await button("立即检查 · " + name).waitFor();

  // Mirror: what goes away on the drive is deleted here too, for good.
  await button("修改 · " + name).click();
  await v.getByRole("radio", { name: "与网盘保持一致" }).click();
  await v.getByText("被替换和删掉的本地文件无法找回", { exact: false }).waitFor();
  assert.equal(await v.getByRole("checkbox").count(), 0);
  await field("检查间隔").selectOption("60");
  await field("文件类型").selectOption("custom");
  await field("扩展名").fill(".MP4, txt");
  await button("保存").click();
  await v.getByText("与网盘保持一致 · 每小时 · mp4、txt").waitFor();
  assert.equal(await arrives("说明.txt"), "text");
  await button("立即检查 · " + name).waitFor();
  rmSync(join(dav.dir, "下载", "b.mp4"));
  await button("立即检查 · " + name).click();
  await v.getByText("删除 1 个", { exact: false }).waitFor();
  assert.equal(existsSync(join(to, "b.mp4")), false);
  assert.equal(existsSync(join(to, ".anypath-trash")), false);
  assert.equal(await v.getByText("回收站", { exact: false }).count(), 0);
  await shot(tab, "downloads-list");
  await tab.setViewportSize({ width: 400, height: 860 });
  await shot(tab, "downloads-narrow");
  const fits = () => v.locator("#local").evaluate((n) => n.scrollWidth <= n.clientWidth);
  assert.equal(await fits(), true, "横向溢出");
  await button("修改 · " + name).click();
  await shot(tab, "downloads-form-narrow");
  assert.equal(await fits(), true, "表单横向溢出");
  await button("取消").click();
  await tab.setViewportSize({ width: 1000, height: 860 });

  // Failures are shown with their reason, the drive offline as well.
  await dav.stop();
  await button("立即检查 · " + name).click();
  await v.getByText("无法连接网盘", { exact: false }).waitFor();
  await shot(tab, "downloads-failed");

  await button("移除 · 家里").click();
  await v.getByText("1 个自动下载任务也会移除", { exact: false }).waitFor();
  await button("取消").click();
  await button("移除 · " + name).click();
  await v.getByText("已下载的文件保留在", { exact: false }).waitFor();
  await button("移除").click();
  await v.getByText("还没有自动下载任务。").waitFor();
  assert.equal(existsSync(join(to, "a.mp4")), true);
  await english(tab, "drives");
  assert.deepEqual(errors, []);
  console.log("drives downloads ok");
} catch (e) {
  for (const p of browser.contexts().flatMap((c) => c.pages())) await shot(p, "downloads-error");
  throw e;
} finally {
  await browser.close();
  await stop();
  rmSync(to, { recursive: true });
}
