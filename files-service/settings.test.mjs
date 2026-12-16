// 设置界面放进与宿主相同的隔离框架（sandbox="allow-scripts"），在 Chromium
// 中操作。Windows 的 WebView2 不允许这种框架提交表单，界面不能依赖提交事件。
// 从主仓库根目录运行：node ../plugins/files-service/settings.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const read = (name) => readFileSync(join(here, name), "utf8");

// A stand-in for the host bridge: shares live in the frame.
const bridge = `
let saved = [];
window.anypath = {
  ready: Promise.resolve({ platform: "windows" }),
  pickDirectory: async () => "E:\\\\Downloads",
  local: async (path, init) => {
    if (path === "trash") return { status: 200, body: "[]" };
    if (init.method === "PUT") {
      const next = JSON.parse(init.body);
      if (next.some((s) => !s.name || !s.path))
        return { status: 400, body: JSON.stringify({ error: "名称和路径不能为空" }) };
      saved = next;
    }
    return { status: 200, body: JSON.stringify(saved) };
  },
};`;
const page = read("index.html")
  .replace('<link rel="stylesheet" href="style.css" />', "")
  .replace(
    '<script src="settings.js"></script>',
    `<script>${bridge}</script><script>${read("settings.js")}</script>`,
  );

const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const tab = await browser.newPage();
  await tab.setContent('<iframe sandbox="allow-scripts" style="width:900px;height:600px"></iframe>');
  await tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page);
  const view = tab.frameLocator("iframe");
  const status = view.getByRole("status");

  // Nothing typed: the page says what is missing and saves nothing.
  await view.getByRole("button", { name: "添加共享" }).click();
  await assert.doesNotReject(status.filter({ hasText: "请先选择或填写文件夹" }).waitFor({ timeout: 3000 }));
  assert.equal(await view.locator("#shares li").count(), 0);

  await view.getByRole("button", { name: "选择文件夹" }).click();
  await view.getByLabel("共享方式").selectOption("rw");
  assert.equal(await view.getByLabel("共享名称").inputValue(), "Downloads");
  await view.getByRole("button", { name: "添加共享" }).click();
  await status.filter({ hasText: "已共享" }).waitFor({ timeout: 3000 });
  assert.equal(await view.locator("#shares li").count(), 1);
  assert.equal(await view.getByLabel("文件夹完整路径").inputValue(), "");

  // Enter in a field adds as well.
  await view.getByLabel("文件夹完整路径").fill("D:\\Docs");
  await view.getByLabel("共享名称").fill("文档");
  await view.getByLabel("共享名称").press("Enter");
  await view.locator("#shares li").nth(1).waitFor({ timeout: 3000 });
  console.log("settings: ok");
} finally {
  await browser.close();
}
