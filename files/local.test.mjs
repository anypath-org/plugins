// 「本机共享」放进与宿主相同的隔离框架（sandbox="allow-scripts"），在 Chromium
// 中操作。Windows 的 WebView2 不允许这种框架提交表单，界面不能依赖提交事件。
// 从主仓库根目录运行：node ../plugins/files/local.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const read = (name) => readFileSync(join(here, name), "utf8");

// A stand-in for the host bridge: shares live in the frame. `local` says
// whether this device runs the plugin's program.
const bridge = (local) => `
let saved = [];
window.anypath = {
  ready: Promise.resolve({ platform: "windows", mesh: true, local: ${local} }),
  devices: async () => [],
  pickDirectory: async () => "E:\\\\Downloads",
  local: async (path, init) => {
    if (path === "trash") return { status: 200, body: JSON.stringify([{ id: "t1", share: "旧", path: "a.txt", deleted: 0 }]) };
    if (path === "trash/restore") return { status: 200, body: "{}" };
    if (init.method === "PUT") {
      const next = JSON.parse(init.body);
      if (next.some((s) => !s.name || !s.path))
        return { status: 400, body: JSON.stringify({ error: "名称和路径不能为空" }) };
      saved = next;
    }
    return { status: 200, body: JSON.stringify(saved) };
  },
};`;
const page = (local) =>
  read("index.html")
    .replace('<link rel="stylesheet" href="style.css" />', `<style>${read("style.css")}</style>`)
    .replace(
      '<script src="logic.js"></script>',
      `<script>${bridge(local)}</script><script>${read("logic.js")}</script>`,
    )
    .replace('<script src="product.js"></script>', `<script>${read("product.js")}</script>`)
    .replace('<script src="main.js"></script>', `<script>${read("main.js")}</script>`)
    .replace('<script src="local.js"></script>', `<script>${read("local.js")}</script>`);

const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const tab = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  await tab.setContent('<iframe sandbox="allow-scripts" style="width:960px;height:660px"></iframe>');
  // Without a program here there is nothing to share.
  await tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(false));
  const view = tab.frameLocator("iframe");
  await view.getByText("还没有设备共享文件").waitFor({ timeout: 3000 });
  assert.equal(await view.getByRole("button", { name: "本机共享" }).count(), 0);

  await tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(true));
  await view.getByRole("button", { name: "本机共享" }).click();
  const toast = (text) => view.locator("#toasts").getByText(text).waitFor({ timeout: 3000 });
  await view.getByText("回收站为空", { exact: false }).or(view.getByText("旧/a.txt")).first().waitFor({ timeout: 3000 });

  // Nothing typed: the page says what is missing and saves nothing.
  await view.getByRole("button", { name: "添加共享" }).click();
  await toast("请先选择或填写文件夹");
  assert.equal(await view.locator("#shares li").count(), 0);

  await view.getByRole("button", { name: "选择文件夹" }).click();
  await view.getByLabel("共享方式", { exact: true }).selectOption("rw");
  assert.equal(await view.getByLabel("共享名称").inputValue(), "Downloads");
  await view.getByRole("button", { name: "添加共享" }).click();
  await toast("已共享");
  assert.equal(await view.locator("#shares li").count(), 1);
  assert.equal(await view.getByLabel("文件夹完整路径").inputValue(), "");

  // Enter in a field adds as well.
  await view.getByLabel("文件夹完整路径").fill("D:\\Docs");
  await view.getByLabel("共享名称").fill("文档");
  await view.getByLabel("共享名称").press("Enter");
  await view.locator("#shares li").nth(1).waitFor({ timeout: 3000 });

  // The trash restores through the local channel.
  await view.getByRole("button", { name: "还原 · a.txt" }).click();
  await toast("已还原 a.txt");

  // Narrow windows step back to the device list.
  await tab.setViewportSize({ width: 420, height: 700 });
  await tab.locator("iframe").evaluate((f) => (f.style.width = "400px"));
  await view.getByRole("button", { name: "返回" }).click();
  await view.getByRole("button", { name: "本机共享" }).waitFor({ timeout: 3000 });
  assert.deepEqual(errors, []);
  console.log("local: ok");
} finally {
  await browser.close();
}
