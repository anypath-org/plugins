// 「我共享的」放进与宿主相同的隔离框架（sandbox="allow-scripts"），在 Chromium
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
    if (path.startsWith("trash")) throw Error("no trash: " + path);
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

// SHOTS=<目录> 保存截图。
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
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
  assert.equal(await view.getByRole("button", { name: "我共享的" }).count(), 0);

  await tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(true));
  await view.getByRole("button", { name: "我共享的" }).click();
  const toast = (text) => view.locator("#toasts").getByText(text).waitFor({ timeout: 3000 });
  assert.equal(await view.locator("#title").textContent(), "我共享的");
  await view.getByText("还没有共享任何文件夹").waitFor({ timeout: 3000 });
  // No rules on the page: what read-write means is said where it is chosen.
  assert.equal(await view.getByText("只读和读写有什么区别", { exact: false }).count(), 0);
  assert.equal(await view.getByText("回收站", { exact: false }).count(), 0);
  // The form is not on the page: it opens in a dialog.
  assert.equal(await view.getByLabel("文件夹完整路径").isVisible(), false);
  const dialog = view.getByRole("dialog", { name: "添加共享" });

  // Nothing typed: the dialog says what is missing and saves nothing.
  await view.getByRole("button", { name: "添加共享" }).click();
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await dialog.getByText("请先选择或填写文件夹").waitFor();
  assert.equal(await view.locator("#shares li").count(), 0);

  await dialog.getByText("读写时还能上传、改名和删除，删除无法找回").waitFor();
  await dialog.getByRole("button", { name: "选择…" }).click();
  assert.equal(await dialog.getByLabel("共享名称").inputValue(), "Downloads");
  await dialog.getByRole("radio", { name: "读写" }).check();
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await toast("已共享");
  assert.equal(await dialog.isVisible(), false);
  assert.equal(await view.locator("#shares li").count(), 1);
  assert.match(await view.locator("#shares li").first().innerText(), /Downloads[\s\S]*E:\\Downloads[\s\S]*读写/);

  // Opened again: empty, read-only by default; Enter in a field adds.
  await shot(tab, "local-shares");
  await view.getByRole("button", { name: "添加共享" }).click();
  assert.equal(await dialog.getByLabel("文件夹完整路径").inputValue(), "");
  await shot(tab, "local-add");
  assert.equal(await dialog.getByRole("radio", { name: "只读" }).isChecked(), true);
  await dialog.getByLabel("文件夹完整路径").fill("D:\\Docs");
  await dialog.getByLabel("共享名称").fill("文档");
  await dialog.getByLabel("共享名称").press("Enter");
  await view.locator("#shares li").nth(1).waitFor({ timeout: 3000 });
  // Read-only is the default and is not labelled.
  assert.doesNotMatch(await view.locator("#shares li").nth(1).innerText(), /只读/);

  // Changing the mode and stopping are in the row menu.
  await view.getByRole("button", { name: "更多 · 文档" }).click();
  await view.locator("#sheet").getByRole("button", { name: "改为读写" }).click();
  await toast("已改为读写");
  await view.getByRole("button", { name: "更多 · Downloads" }).click();
  await view.locator("#sheet").getByRole("button", { name: "停止共享" }).click();
  await toast("已停止共享");
  assert.equal(await view.locator("#shares li").count(), 1);

  // Narrow windows step back to the device list.
  await tab.setViewportSize({ width: 420, height: 700 });
  await tab.locator("iframe").evaluate((f) => (f.style.width = "400px"));
  await shot(tab, "local-narrow");
  await view.getByRole("button", { name: "返回" }).click();
  await view.getByRole("button", { name: "我共享的" }).waitFor({ timeout: 3000 });
  assert.deepEqual(errors, []);
  console.log("local: ok");
} finally {
  await browser.close();
}
