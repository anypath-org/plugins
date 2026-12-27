// 同步到本机：电脑上的「文件」界面，背后是两个真实的文件程序——对方设备（源）
// 和本机（同步方），中间是模拟的设备程序出站入口。界面放进与宿主相同的隔离框架。
// 从主仓库根目录运行：node ../plugins/files/sync.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { reader } from "../native.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const read = reader(here);
const work = mkdtempSync(join(tmpdir(), "files-sync-"));
const program = join(work, "files-service");
execFileSync("go", ["build", "-o", program, "."], { cwd: join(here, "../files-service") });

const nas = "a".repeat(32),
  self = "b".repeat(32);
const token = "program-token",
  peersToken = "peers-token";
const dir = (name) => {
  const p = join(work, name);
  mkdirSync(p, { recursive: true });
  return p;
};
// Files an hour old: settled, synced at once.
function put(root, rel, body) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
  const when = new Date(Date.now() - 3600_000);
  utimesSync(p, when, when);
}

async function start(name, env) {
  const data = dir(name + "-data");
  const all = { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0", ...env };
  const run = (...args) => execFileSync(program, args, { env: all });
  const child = spawn(program, [], { env: all, stdio: ["ignore", "pipe", "inherit"] });
  const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
  return { address, run, child };
}

// The source: NAS shares 照片.
const photos = dir("photos");
put(photos, "2024/海边.jpg", "sea");
put(photos, "2024/山/日出.jpg", "sun");
put(photos, "外面.txt", "outside");
const source = await start("nas", {});
source.run("share", "add", "照片", photos);

// The device program's outbound entry: /d/<device>/files/... to the source.
let offline = false;
const peers = createServer((req, res) => {
  const m = req.url.match(/^\/d\/([a-f0-9]{32})\/files\/(.*)$/);
  if (req.headers["x-anypath-token"] !== peersToken) return res.writeHead(401).end('{"error":"凭据无效"}');
  if (offline || !m || m[1] !== nas) return res.writeHead(503).end('{"error":"对方设备不在线"}');
  const [hostname, port] = source.address.split(":");
  const out = request({ hostname, port, path: "/svc/files/" + m[2], method: req.method, headers: { ...req.headers, "x-anypath-token": token } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  out.on("error", () => res.writeHead(502).end('{"error":"对方设备不在线"}'));
  req.pipe(out);
});
await new Promise((done) => peers.listen(0, "127.0.0.1", done));
const peersURL = "http://127.0.0.1:" + peers.address().port;

// This computer, with a share of its own.
const mine = dir("mine");
const here_ = await start("pc", { ANYPATH_PEERS: peersURL, ANYPATH_PEERS_TOKEN: peersToken });
here_.run("share", "add", "本机文档", mine);
// A computer whose AnyPath is too old to let programs reach other devices.
const old = await start("old", {});

const target = dir("同步/2024");

async function fetchProgram(address, path, method = "GET", body) {
  const [q, s] = path.split("?");
  const url = "http://" + address + q.replace(/[^/]+/g, (x) => encodeURIComponent(decodeURIComponent(x))) + (s ? "?" + s : "");
  const r = await fetch(url, { method, body: body || undefined, headers: { "X-AnyPath-Token": token } });
  return { status: r.status, headers: Object.fromEntries(r.headers), body: [...new Uint8Array(await r.arrayBuffer())] };
}

// A stand-in for the desktop host: the view calls these through the bridge.
const bridge = `
window.anypath = {
  ready: Promise.resolve({ platform: "windows", mesh: true, local: true }),
  devices: () => hostDevices(),
  call: async (device, service, path, init = {}) => {
    const r = await hostCall(device, path, init.method || "GET");
    return { ...r, body: new Uint8Array(r.body).buffer };
  },
  local: async (path, init = {}) => {
    const r = await hostLocal(path, init.method || "GET", init.body || "");
    return { status: r.status, body: new TextDecoder().decode(new Uint8Array(r.body)) };
  },
  pickDirectory: () => hostPick(),
};`;
const page = () =>
  read("index.html")
    .replace('<link rel="stylesheet" href="style.css" />', `<style>${read("style.css")}</style>`)
    .replace("<script src", () => `<script>${bridge}</script><script src`)
    .replace(/<script src="([\w.-]+)"><\/script>/g, (_, name) => `<script>${read(name)}</script>`);

async function open(browser, local) {
  const tab = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  await tab.exposeFunction("hostDevices", () => [
    { id: "c".repeat(32), name: "旧电脑", online: false, services: ["files"] },
    { id: self, name: "PC", self: true, online: true, services: ["files"], route: "local" },
    { id: nas, name: "NAS", online: true, services: ["files"], route: "direct" },
  ]);
  await tab.exposeFunction("hostCall", (device, path, method) =>
    fetchProgram(device === nas ? source.address : local.address, "/svc/files/" + path, method),
  );
  await tab.exposeFunction("hostLocal", (path, method, body) => fetchProgram(local.address, "/local/" + path, method, body));
  await tab.exposeFunction("hostPick", () => target);
  await tab.setContent('<iframe sandbox="allow-scripts" style="width:1060px;height:720px;border:0"></iframe>');
  await tab.locator("iframe").evaluate((f, html) => (f.srcdoc = html), page());
  return { tab, errors, view: tab.frameLocator("iframe") };
}

const until = async (what, ok, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw Error("超时：" + what);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const text = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);

const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const { tab, errors, view } = await open(browser, here_);
  const button = (name) => view.getByRole("button", { name, exact: true });
  const toast = (t) => view.locator("#toasts").getByText(t).first().waitFor({ timeout: 5000 });

  // 设备列表不含本机（本机的共享在「我共享的」里设置），离线设备排在最后。
  await button("照片 · 只读").waitFor();
  assert.deepEqual(await view.locator("#devices .device .name").allTextContents(), ["NAS", "旧电脑"]);
  // 状态与本体「我的设备」一致：直连绿点、离线灰点，都在右侧。
  assert.deepEqual(
    await view.locator("#devices .state").evaluateAll((l) => l.map((e) => e.className + ":" + e.textContent)),
    ["state on:直连", "state off:离线"],
  );
  assert.equal(await button("本机文档 · 只读").count(), 0);

  // 从浏览页面创建：NAS / 照片 / 2024。
  await button("照片 · 只读").click();
  await button("2024").click();
  await button("海边.jpg").waitFor();
  await button("同步到本机").click();
  const dialog = view.getByRole("dialog", { name: "同步到本机" });
  await dialog.getByText("NAS / 照片 / 2024").waitFor();
  await dialog.getByText("对方删除的文件，本机也会删除").waitFor();
  await dialog.getByText("本机改过的文件不会被覆盖").waitFor();
  // Nothing chosen: nothing created.
  await dialog.getByRole("button", { name: "开始同步" }).click();
  await dialog.getByText("请先选择本机文件夹").waitFor();
  await dialog.getByRole("button", { name: "选择…" }).click();
  assert.equal(await dialog.getByLabel("本机文件夹").inputValue(), target);
  await shot(tab, "sync-dialog");
  await dialog.getByRole("button", { name: "开始同步" }).click();
  await toast("已开始同步");
  assert.equal(await dialog.isVisible(), false);

  // 左侧「本机」下只有一项「同步到本机」，标出状态；任务不在左侧重复列出。
  const task = view.locator("#sync-open");
  await until("已同步", async () => /已同步/.test(await task.innerText()));
  assert.match(await task.getAttribute("aria-label"), /^同步到本机 · 已同步/);
  assert.equal(await view.locator("aside").getByText("2024").count(), 0);
  assert.equal(text(join(target, "海边.jpg")), "sea");
  assert.equal(text(join(target, "山/日出.jpg")), "sun");
  assert.equal(existsSync(join(target, "外面.txt")), false);
  await shot(tab, "sync-nav");

  // 文件夹重叠：同一个本机文件夹不能再建任务。
  await button("同步到本机").click();
  await dialog.getByRole("button", { name: "选择…" }).click();
  await dialog.getByRole("button", { name: "开始同步" }).click();
  await dialog.getByText(/重叠/).waitFor();
  await dialog.getByRole("button", { name: "取消" }).click();

  // 改动很快出现。
  put(photos, "2024/新照片.jpg", "new");
  await until("新文件", () => text(join(target, "新照片.jpg")) === "new", 10000);

  // 冲突：两边都改了。任务显示冲突，选「用对方版本」。
  writeFileSync(join(target, "海边.jpg"), "本机改过");
  put(photos, "2024/海边.jpg", "sea v2");
  await until("冲突", async () => /冲突 1 个/.test(await task.innerText()));
  assert.equal(text(join(target, "海边.jpg")), "本机改过");
  await task.click();
  assert.equal(await view.locator("#title").textContent(), "同步到本机");
  const row = view.locator("#syncs li").first();
  await row.getByText("两边都改了").waitFor();
  await row.getByText("来自 NAS / 照片 / 2024 · 保存到 " + target).waitFor();
  // 「我共享的」一页不显示同步任务。
  assert.equal(await view.locator("#shares").isVisible(), false);
  await shot(tab, "sync-conflict");
  // The local version is gone for good: asked first.
  await row.getByRole("button", { name: "用对方版本 · 海边.jpg" }).click();
  const confirm = view.getByRole("dialog", { name: "用对方版本？" });
  await confirm.getByText("无法找回", { exact: false }).waitFor();
  await confirm.getByRole("button", { name: "用对方版本" }).click();
  await until("对方版本", () => text(join(target, "海边.jpg")) === "sea v2");
  assert.equal(existsSync(join(target, ".anypath-trash")), false);

  // 中途离线：等待对方上线，上线后继续。
  offline = true;
  await until("等待对方上线", async () => /等待对方上线/.test(await task.innerText()), 40000);
  put(photos, "2024/离线时.jpg", "while away");
  offline = false;
  await until("恢复", () => text(join(target, "离线时.jpg")) === "while away", 40000);

  // 立即检查在外面，暂停和删除在「更多」里；暂停后外面换成「继续」。
  await row.getByRole("button", { name: "立即检查 · NAS / 照片 / 2024" }).click();
  const more = () => row.getByRole("button", { name: "更多 · NAS / 照片 / 2024" }).click();
  const option = (name) => view.locator("#sheet").getByRole("button", { name }).click();
  await more();
  await option("暂停");
  await until("已暂停", async () => /已暂停/.test(await task.innerText()));
  await row.getByRole("button", { name: "继续 · NAS / 照片 / 2024" }).click();
  await until("继续", async () => /已同步|正在/.test(await task.innerText()));

  // 删除任务：说明不删除本机文件。
  await more();
  await option("删除任务");
  await view.getByText(/中的文件保持原样/).waitFor();
  await button("删除任务").click();
  await toast("已删除同步任务");
  await view.getByText("还没有同步任务", { exact: false }).waitFor();
  assert.match(await task.innerText(), /同步到本机/);
  assert.equal(text(join(target, "海边.jpg")), "sea v2");
  assert.deepEqual(errors, []);
  await english(tab, "files");
  await tab.close();

  // 旧客户端：设备程序不能替程序访问其他设备，提示更新 AnyPath。
  const o = await open(browser, old);
  const ob = (name) => o.view.getByRole("button", { name, exact: true });
  await ob("照片 · 只读").click();
  await ob("2024").click();
  await ob("同步到本机").click();
  await o.view.getByText(/请先更新 AnyPath/).waitFor();
  assert.deepEqual(o.errors, []);
  console.log("files sync ok");
} finally {
  await browser.close();
  for (const p of [source, here_, old]) p.child.kill();
  peers.close();
}
