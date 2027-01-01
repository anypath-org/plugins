// 「表情包」在 Linux 上的完整测试：真实的程序和剪贴板，识别文字是假的（src/sys/fake.rs），
// 插件页放进与宿主相同的隔离框架，在 Chromium 中操作。窗口需要 X11：
//   cd <主仓库> && xvfb-run -a node ../plugins/stickers/local.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { english } from "../english.mjs";
import { mockHotkeys } from "../hotkeys.mock.mjs";
import { reader } from "../native.mjs";
import { names } from "./build.mjs";
import { gif, png } from "./pictures.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const data = mkdtempSync(join(tmpdir(), "stickers-"));
const service = join(here, "../stickers-service");
execFileSync("cargo", ["build", "--locked", "--features", "drive", "--bins", "--examples"], { cwd: service, stdio: "inherit" });
const program = join(service, "target/debug/stickers-service");
const token = randomBytes(16).toString("hex");

async function start() {
  const child = spawn(program, [], {
    env: { ...process.env, ANYPATH_DATA: join(data, "data"), ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0", STICKERS_TEXT: "我 太 难 了" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
  return { child, address, ended: new Promise((done) => child.once("exit", done)) };
}
async function until(what, f, ms = 15000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 50))) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}
mkdirSync(join(data, "data"));
let run = await start();
const local = async (path, init = {}, given = token) => {
  const r = await fetch(`http://${run.address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": given } });
  return { status: r.status, body: await r.text() };
};
const send = (path, method, value) => local(path, { method, body: JSON.stringify(value) });
const hotkey = () => send("hotkey", "POST", { action: "toggle" });
const drive = async (value) => JSON.parse((await send("drive", "POST", value)).body);
const win = () => drive({});
const input = (...list) => drive({ input: list });
const visible = (on) => until(on ? "窗口打开" : "窗口关闭", async () => (await win()).visible === on);
const items = async () => JSON.parse((await local("items")).body).items;
const kept = (dir) => readdirSync(join(data, "data", dir)).length;

// 另一个程序放进剪贴板的内容，由它一直拿着
const clipper = join(service, "target/debug/examples/clip");
const held = () => execFileSync(clipper, ["get"], { encoding: "utf8", timeout: 5000 }).trim();
let holder;
async function clip(kind, content, expect = kind) {
  holder?.kill();
  if (kind === "image") writeFileSync(join(data, "clip.png"), content), (content = join(data, "clip.png"));
  holder = spawn(clipper, [kind, content], { stdio: ["ignore", "ignore", "inherit"] });
  await until("剪贴板", () => held().startsWith(expect));
}

const read = reader(here);
const page = (ready, folder) => {
  const bridge = `let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      pickDirectory: async () => ${JSON.stringify(folder ?? null)},
      hotkeys: ${mockHotkeys([{ id: "toggle", title: "打开或关闭表情包", key: "Ctrl+Alt+E", state: "ok" }])},
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    };`;
  return read("index.html")
    .replace(/<link rel="stylesheet" href="([\w.-]+)" \/>/g, (_, name) => `<style>${read(name)}</style>`)
    .replace("<script src", () => `<script>${bridge}</script><script src`)
    .replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);
};

const browser = await chromium.launch({ executablePath: process.env.CHROME });
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png"), fullPage: true }) : null);
const shotWindow = (name) => (process.env.SHOTS ? drive({ file: join(process.env.SHOTS, name + ".png") }) : null);
try {
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "hotkeys.js", "main.js", "style.css", "hotkeys.css"]);
  const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  tab.setDefaultTimeout(8000);
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  await tab.exposeFunction("toProgram", (path, init) => local(path, init));
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) => e.source.postMessage({ n: e.data.n, r: await window.toProgram(e.data.path, e.data.init) }, "*")),
  );
  const open = (ready, folder) => tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page(ready, folder));
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });
  const cards = (n) => until(n + " 张", async () => (await v.locator(".card").count()) === n);
  await open({ platform: "android", local: false });
  await v.getByText("只能在 Windows 和 Mac 电脑上使用", { exact: false }).waitFor();
  await open({ platform: "windows", local: false });
  await v.getByText("插件程序还没有就绪", { exact: false }).waitFor();

  // 空的时候
  const folder = join(data, "我的表情");
  await open({ platform: "windows", local: true }, folder);
  await v.getByText("还没有收藏。", { exact: false }).waitFor();
  await shot(tab, "stickers-empty");
  await hotkey();
  await visible(true);
  await shotWindow("stickers-window-empty");

  // 在小窗口里粘贴：图片、动图文件、文字
  await clip("image", png(40, 30, [200, 30, 30]), "image 40x30");
  await input(["paste"]);
  await until("收藏", async () => (await items()).length === 1);
  await until("列出", async () => (await win()).ids.length === 1);
  const moving = join(data, "猫猫点头.gif");
  writeFileSync(moving, gif(60, 40));
  await clip("file", moving);
  await input(["paste"]);
  await until("收藏动图", async () => (await items()).length === 2);
  let all = await items();
  assert.deepEqual([all[0].name, all[0].animated, all[0].w, all[1].animated], ["猫猫点头", true, 60, false], "新的在前，动图仍是动图");
  await input(["paste"]);
  await until("重复", async () => /已经收藏过/.test((await win()).note));
  assert.equal((await items()).length, 2);
  await clip("text", "maomao");
  await input(["paste"]);
  await until("查找", async () => ((w) => w.query === "maomao" && w.ids.length === 1)(await win()));
  // 选中的动图在动
  await until("动图的各帧", async () => (await win()).frames > 1);
  await shotWindow("stickers-window");

  // 回车复制动图文件，窗口关闭
  await input(["enter"]);
  await visible(false);
  const cat = join(data, "data/images", all[0].id + ".gif");
  assert.equal(held(), "file " + cat);
  assert.ok(readFileSync(cat).equals(readFileSync(moving)), "内容原样保留");
  // 右键换成静态图
  await hotkey();
  await visible(true);
  assert.equal((await win()).query, "", "再次打开时是空的");
  let now = await input(["menu", 0]);
  assert.deepEqual(now.menu.map((l) => l[0]), ["复制", "复制为静态图", "编辑标签…", "删除"]);
  await shotWindow("stickers-window-menu");
  await input(["pick", "复制为静态图"]);
  await visible(false);
  assert.equal(held(), "image 60x40 [255, 0, 0, 255]");
  // 静态图复制为图片
  await hotkey();
  await input(["right"], ["enter"]);
  await visible(false);
  assert.equal(held(), "image 40x30 [200, 30, 30, 255]");

  // 图上的文字和标签；拼音首字母
  await until("识别文字", async () => JSON.parse((await local("state")).body).unread === 0);
  await hotkey();
  now = await input(["text", "wtnl"]);
  assert.equal(now.ids.length, 2, "按图上的文字找到");
  await input(["all"], ["text", ""], ["escape"]);
  await hotkey();
  await visible(true);
  await input(["menu", 0], ["pick", "编辑标签…"]);
  await input(["text", "无语 猫"], ["enter"]);
  assert.deepEqual((await items())[0].tags, ["无语", "猫"]);
  now = await input(["text", "wy"]);
  assert.deepEqual(now.ids, [all[0].id]);
  // 删除要再点一次
  await input(["all"], ["text", "wtnl"], ["menu", 1], ["pick", "删除"]);
  assert.equal((await items()).length, 2);
  await input(["pick", "确认删除"]);
  assert.equal((await items()).length, 1);
  await hotkey();
  await visible(false);

  // 插件页：导入文件夹，子文件夹的名称是标签
  await cards(1);
  for (let i = 0; i < 90; i++) {
    const dir = join(folder, i % 2 ? "震惊" : ".", i % 10 ? "." : "更深/狗狗");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `图${i}.png`), png(20 + i, 30, [i * 2, 200 - i, 90]));
  }
  writeFileSync(join(folder, "坏的.png"), "not a picture");
  writeFileSync(join(folder, "同一张.gif"), readFileSync(moving));
  await button("导入文件夹").click();
  await v.getByText("导入完成：新增 90 张，重复 1 张，1 个不能识别").waitFor();
  await cards(91).catch(async () => {
    await v.locator("#more").scrollIntoViewIfNeeded();
    await cards(91);
  });
  await until("缩略图", async () => (await v.locator(".card img[src^='data:image/png']").count()) === 91);
  assert.ok((await items()).some((i) => i.tags.join() === "狗狗"));
  assert.equal(kept("images"), 91);
  assert.equal(kept("thumbs"), 91);

  // 选择图片、粘贴
  const some = (name, buffer) => ({ name, mimeType: "image/png", buffer });
  await v.locator("#files").setInputFiles([some("加油.png", png(50, 50, [1, 2, 3])), some("坏.png", Buffer.from("x")), some("大.png", Buffer.alloc((10 << 20) + 1))]);
  await v.getByText("坏.png：不是能识别的图片", { exact: false }).waitFor();
  await v.getByText("大.png：图片超过 10 MB", { exact: false }).waitFor();
  await until("排在最前", async () => (await items())[0].name === "加油");
  await clip("image", png(33, 44, [9, 9, 200]), "image 33x44");
  await button("粘贴图片").click();
  await v.getByText("已收藏 1 张", { exact: true }).waitFor();
  await clip("text", "只有文字");
  await button("粘贴图片").click();
  await v.getByText("剪贴板里没有图片").waitFor();
  // 网页里的动图只复制到一帧时说明；这里的剪贴板一次只能放一种格式，由系统测试覆盖。

  // 搜索和批量加标签
  const search = v.getByLabel("搜索", { exact: true });
  await search.pressSequentially("zhenj");
  await cards(45);
  await search.fill("没有这样的图");
  await v.getByText("没有找到").waitFor();
  await search.fill("zj");
  await cards(45);
  await shot(tab, "stickers-search");
  for (const n of [0, 1, 2]) {
    await v.locator(".card").nth(n).hover();
    await v.locator(".card input").nth(n).check();
  }
  await v.getByText("已选 3 张").waitFor();
  await v.getByLabel("要加的标签").pressSequentially("惊讶，挑选");
  await shot(tab, "stickers-bulk");
  await button("加标签").click();
  await v.getByText("已给 3 张加上标签").waitFor();
  assert.ok((await items()).filter((i) => i.tags.includes("挑选") && i.tags.includes("震惊")).length >= 2);
  await search.fill("挑选");
  await cards(3);

  // 单张：看大图、改名、复制、删除；点空白处关闭
  await v.locator(".look").first().click();
  const detail = v.locator("#detail");
  await detail.getByText("图上的文字：", { exact: false }).waitFor();
  await shot(tab, "stickers-detail");
  await detail.getByLabel("名称").pressSequentially("吓一跳");
  await detail.getByLabel("名称").press("Enter");
  await detail.waitFor({ state: "hidden" });
  await v.getByRole("button", { name: "吓一跳" }).click();
  await detail.getByRole("button", { name: "复制" }).click();
  await v.getByText("已复制").waitFor();
  assert.match(held(), /^image /);
  await tab.mouse.click(20, 400);
  await detail.waitFor({ state: "hidden" });
  await v.getByRole("button", { name: "吓一跳" }).click();
  await detail.getByRole("button", { name: "删除" }).click();
  await button("取消").click();
  assert.equal((await items()).length, 93);
  await detail.getByRole("button", { name: "删除" }).click();
  await v.locator("#yes").click();
  await detail.waitFor({ state: "hidden" });
  await cards(2);
  for (const n of [0, 1]) {
    await v.locator(".card").nth(n).hover();
    await v.locator(".card input").nth(n).check();
  }
  await v.locator("#drop").click();
  await v.locator("#yes").click();
  await v.getByText("已删除 2 张").waitFor();
  assert.equal((await items()).length, 90);
  assert.equal(kept("images"), 90);
  await search.fill("");

  // 小窗口由页面打开；再按快捷键关闭
  await button("打开小窗口").click();
  await visible(true);
  await until("缩略图", async () => (await win()).pictures > 10);
  await shotWindow("stickers-window-many");
  await hotkey();
  await visible(false);

  // 无效的请求
  assert.equal((await send("item", "PUT", { id: "gone", name: "a", tags: "" })).status, 409);
  assert.equal((await send("copy", "POST", { id: "../../x" })).status, 409);
  assert.equal((await send("add", "POST", { name: "a", data: "***" })).status, 400);
  assert.equal((await send("import", "POST", { dir: "/没有" })).status, 409);
  assert.equal((await local("open", { method: "POST", body: "{" })).status, 400);
  assert.equal((await local("nothing")).status, 404);
  assert.equal((await local("state", {}, "wrong")).status, 401);

  // 窗口跟着界面换成英文
  await local("state", { headers: { "Accept-Language": "en" } });
  await hotkey();
  await visible(true);
  assert.deepEqual((await win()).parts.at(-1), "All");
  await shotWindow("stickers-window-en");
  await hotkey();
  await local("state", { headers: { "Accept-Language": "zh" } });

  // 被强制结束后，收藏还在
  const before = await items();
  run.child.kill("SIGKILL");
  await run.ended;
  run = await start();
  assert.deepEqual(await items(), before);
  await hotkey();
  await visible(true);
  assert.equal((await win()).parts[0], "常用");
  await input(["escape"]);
  await visible(false);

  await open({ platform: "macos", local: true });
  await until("列出", async () => (await v.locator(".card").count()) >= 60);
  for (const [name, width, scheme] of [["wide", 1000, "light"], ["dark", 1000, "dark"], ["narrow", 360, "light"]]) {
    const colors = { bg: "#11171d", paper: "#1a222b", text: "#e8edf2", muted: "#93a1af", line: "#2b3641", accent: "#35c4a5", "on-accent": "#06221c" };
    await v.locator("html").evaluate((n, c) => {
      n.style.colorScheme = c ? "dark" : "light";
      for (const [k, x] of Object.entries(c ?? {})) n.style.setProperty("--anypath-" + k, x);
      if (!c) n.removeAttribute("style");
    }, scheme === "dark" ? colors : null);
    await tab.setViewportSize({ width, height: 800 });
    assert.ok(await v.locator("html").evaluate((n) => n.scrollWidth <= n.clientWidth), "没有横向滚动");
    await shot(tab, "stickers-" + name);
  }
  // 留几张，免得逐个点开每一张图
  const rest = (await items()).map((i) => i.id);
  await send("remove", "POST", { ids: rest.slice(2) });
  await english(tab, "stickers", { data: ["狗狗", "震惊"] });
  assert.deepEqual(errors, []);
  assert.ok(existsSync(join(data, "data/library.json")));
  console.log("stickers local ok");
} catch (e) {
  for (const p of browser.contexts().flatMap((c) => c.pages())) await shot(p, "stickers-failed");
  console.log(JSON.stringify(await win().catch(() => null))?.slice(0, 1500));
  throw e;
} finally {
  await browser.close();
  holder?.kill();
  run.child.kill("SIGINT");
  await run.ended;
}
