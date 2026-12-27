// 在 AnyPath 宿主里按规范场景走一遍，后端是真实的文件服务插件程序。
// 从主仓库根目录运行，需先构建 web/dist：
//   node ../plugins/files/browser.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reader } from "../native.mjs";
// The confirm button names what happens: 安装, 升级到 x, 重新安装 or 降级到 x.
const confirmInstall = /^(安装|重新安装|[升降]级到 \S+)$/;

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { pack } = await import(pathToFileURL(join(host, "packages/sdk-js/sign.mjs")));
const { nativeOrigin, nativeSpace, officialMarket, spaceInfo } = await import(
  pathToFileURL(join(host, "web/test-space.mjs"))
);
const work = mkdtempSync(join(tmpdir(), "files-"));
// The view as files/build.mjs bundles it, with a program listed for a
// desktop target: browsers and Android install the view alone.
const read = reader(here);
const source = join(work, "source");
mkdirSync(source);
for (const name of ["index.html", "language.js", "en.js", "logic.js", "product.js", "main.js", "local.js", "sync.js", "style.css"])
  writeFileSync(join(source, name), read(name));
writeFileSync(
  join(source, "manifest.json"),
  JSON.stringify({
    ...JSON.parse(readFileSync(join(here, "manifest.json"), "utf8")),
    programs: {
      "windows-x64": {
        url: "https://releases.anypath.org/plugins/org.example.files/2.0.0/windows-x64.exe",
        size: 1,
        sha256: "0".repeat(64),
      },
    },
  }),
);
execFileSync(process.execPath, ["--experimental-strip-types", "packages/sdk-js/build.mjs", source, join(work, "plugin.json")], {
  cwd: host,
});
// 官方命名空间只接受官方密钥，测试换一个标识用临时密钥签名。
const manifest = { ...JSON.parse(readFileSync(join(work, "plugin.json"), "utf8")), id: "org.example.files" };
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
// Native plugins need a trusted publisher; test pages name the temporary key.
const fingerprint = createHash("sha256")
  .update(createPublicKey(key).export({ format: "der", type: "spki" }))
  .digest("hex");
const pluginFile = { name: "plugin.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(pack(manifest, key))) };

// The real file service with a read-only and a read-write share.
const program = join(work, "files-service");
execFileSync("go", ["build", "-o", program, "."], { cwd: join(here, "../files-service") });
const data = join(work, "data"),
  videos = join(work, "videos"),
  docs = join(work, "docs");
for (const d of [data, videos, docs]) mkdirSync(d);
writeFileSync(join(videos, "说明.txt"), "你好，文件管理");
writeFileSync(join(videos, "trip.mp4"), randomBytes(4096));
// One second of silence that Chromium plays without proprietary codecs.
const wav = Buffer.alloc(44 + 16000);
wav.write("RIFF", 0);
wav.writeUInt32LE(36 + 16000, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(16000, 40);
writeFileSync(join(videos, "片段.wav"), wav);
writeFileSync(join(videos, "setup.exe"), randomBytes(64));
writeFileSync(join(videos, ".DS_Store"), "finder");
writeFileSync(join(videos, "Thumbs.db"), "thumbs");
const token = randomBytes(16).toString("hex");
const env = { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" };
execFileSync(program, ["share", "add", "视频", videos], { env });
execFileSync(program, ["share", "add", "--rw", "文档", docs], { env });
const service = spawn(program, [], { env, stdio: ["ignore", "pipe", "inherit"] });
const address = await new Promise((done) => createInterface({ input: service.stdout }).once("line", done));

const nas = "a".repeat(32),
  old = "c".repeat(32);
let offline = false,
  forwarded = 0;
// Forwards a device service request as the device program would.
async function forward(r, rest, peer) {
  forwarded++;
  if (offline) return r.fulfill({ status: 503, body: "设备未连接" });
  if (rest === "info") return r.fulfill({ json: { id: nas, services: ["files"] }, headers: cors });
  const res = await r.fetch({
    url: `http://${address}/svc/${rest}`,
    headers: { ...r.request().headers(), "x-anypath-token": token, "x-anypath-peer": peer },
  });
  return r.fulfill({ response: res, headers: { ...res.headers(), ...cors } });
}
const cors = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "X-AnyPath-Route, Content-Type, Content-Range",
};

// SHOTS=<目录> 时在几个关键画面截图，供人工查看界面。
const shot = (page, name) => (process.env.SHOTS ? page.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  // ---- Browser: everything goes through the space server ----
  const p = await browser.newPage({ locale: "zh-CN", viewport: { width: 1100, height: 820 }, acceptDownloads: true });
  p.setDefaultTimeout(8000);
  p.on("pageerror", (e) => console.error(e));
  // A controllable clock shows the plugin does not refresh on a timer.
  await p.clock.install();
  const origin = "https://files.test";
  await officialMarket(p);
  await p.addInitScript((fp) => (window.__ANYPATH_TEST_PUBLISHER__ = fp), fingerprint);
  await p.route(origin + "/**", (r) => {
    const url = new URL(r.request().url());
    if (url.pathname === "/workspace/info") return r.fulfill({ json: { ...spaceInfo, mesh: true } });
    if (url.pathname === "/api/session") return r.fulfill({ status: 204 });
    if (url.pathname === "/api/events") return r.abort();
    if (url.pathname === "/api/devices")
      return r.fulfill({
        json: [
          { id: nas, name: "NAS", platform: "server", online: true },
          { id: old, name: "旧电脑", platform: "windows", online: false },
        ],
      });
    const m = url.pathname.match(/^\/api\/devices\/([a-f0-9]{32})\/svc\/(.*)$/);
    if (m && m[1] === nas) return forward(r, decodeURIComponent(m[2]).replace(/[^/]+/g, encodeURIComponent) + url.search, "session");
    if (url.pathname.startsWith("/api/")) return r.fulfill({ status: 404 });
    return r.fulfill({ path: join(host, "web/dist", url.pathname === "/" ? "index.html" : url.pathname) });
  });
  await p.goto(origin + "/");
  const click = (name) => p.getByRole("button", { name, exact: true }).first().click();
  await click("插件中心");
  await p.getByLabel("导入插件").setInputFiles(pluginFile);
  await p.getByText("访问账号内设备的 files 服务").first().waitFor();
  await click(confirmInstall);
  await click("文件");
  const v = p.frameLocator("iframe.web-view");
  const button = (name) => v.getByRole("button", { name, exact: true });

  // Devices with the file service and their shares; offline devices without
  // a known service are not listed.
  await button("视频 · 只读").waitFor();
  assert.equal(await v.getByText("旧电脑").count(), 0);
  // No program runs in a browser: nothing to share from here.
  assert.equal(await v.getByRole("button", { name: "我共享的" }).count(), 0);
  await v.getByText("经服务器转发").first().waitFor();
  // 与本体「我的设备」一致：状态在右侧，经服务器转发或中继为黄点。只读是默认，不另标；读写标出。
  assert.match(await v.locator("#devices .state").first().getAttribute("class"), /\bslow\b/);
  assert.equal((await button("视频 · 只读").innerText()).trim(), "视频");
  assert.equal((await button("文档 · 读写").innerText()).replace(/\s+/g, " ").trim(), "文档 读写");

  // Read-only share: browse, preview, download; no write operations.
  await button("视频 · 只读").click();
  await button("说明.txt").waitFor();
  // 隐藏文件默认不显示，列表底部的开关可以显示和再隐藏。
  assert.equal(await button(".DS_Store").count(), 0);
  assert.equal(await button("Thumbs.db").count(), 0);
  await v.getByText("2 个隐藏文件未显示").waitFor();
  await button("显示隐藏文件").click();
  await button(".DS_Store").waitFor();
  await button("Thumbs.db").waitFor();
  await button("不显示隐藏文件").click();
  await button(".DS_Store").waitFor({ state: "detached" });
  // 浏览器版没有本机程序：不能同步到本机。
  assert.equal(await button("同步到本机").isVisible(), false);
  assert.equal(await v.locator("#sync-open").isVisible(), false);
  assert.equal(await v.getByRole("button", { name: "上传文件" }).count(), 0);
  assert.equal(await v.getByRole("button", { name: /^(改名|删除) / }).count(), 0);
  await v.locator("#tools").waitFor({ state: "hidden" });
  await button("说明.txt").click();
  await v.getByText("你好，文件管理").waitFor();
  await button("关闭预览").click();
  // 播放: clicking audio or video opens AnyPath's player over the server.
  await button("片段.wav").click();
  const player = p.getByRole("dialog", { name: "片段.wav" });
  await p.waitForFunction(() => document.querySelector("dialog audio")?.readyState >= 1);
  assert.match(await player.locator("audio").getAttribute("src"), new RegExp(`^/api/devices/${nas}/svc/files/`));
  await player.getByText("经服务器转发").waitFor();
  await shot(p, "player");
  await player.getByRole("button", { name: "关闭" }).click();
  // The phone menu offers both; random bytes are not a video the player can decode.
  const wide = p.viewportSize();
  await p.setViewportSize({ width: 420, height: wide.height });
  await button("更多 trip.mp4").click();
  await v.locator("#sheet").getByRole("button", { name: "下载", exact: true }).waitFor();
  await v.locator("#sheet").getByRole("button", { name: "播放", exact: true }).click();
  await p.setViewportSize(wide);
  await p.getByRole("dialog", { name: "trip.mp4" }).getByText(/无法在 AnyPath 内播放/).waitFor();
  await shot(p, "player-unsupported");
  await p.getByRole("dialog", { name: "trip.mp4" }).getByRole("button", { name: "关闭" }).click();
  // 下载: the host saves it; the plugin shows the result.
  const download = p.waitForEvent("download");
  await button("下载 trip.mp4").click();
  const d = await download;
  assert.equal(d.suggestedFilename(), "trip.mp4");
  // Playwright does not route download requests; fetch the same address.
  const bytes = await p.evaluate(async (u) => [...new Uint8Array(await (await fetch(u)).arrayBuffer())], d.url());
  assert.deepEqual(Buffer.from(bytes), readFileSync(join(videos, "trip.mp4")));
  await d.cancel().catch(() => {});
  // A toast says what happened, and the transfer panel keeps the task.
  await v.locator("#toasts").getByText("已交给浏览器下载：trip.mp4").waitFor();
  await v.locator("#jobs").getByText("trip.mp4").waitFor();
  // 长列表中下载: the panel is in view without scrolling, however short the window.
  const size = p.viewportSize();
  await p.setViewportSize({ width: size.width, height: 300 });
  const shown = await v.locator("#tray").evaluate((t) => {
    const r = t.getBoundingClientRect();
    return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight + 1;
  });
  assert.ok(shown, "传输面板不在可见范围内");
  await p.setViewportSize(size);

  // Every type icon sits inside its tile.
  const stray = await v.locator("#entries .kind").evaluateAll((tiles) =>
    tiles
      .filter((t) => {
        const box = t.getBoundingClientRect(),
          mark = t.querySelector("svg").getBoundingClientRect();
        return box.width !== 32 || mark.left < box.left || mark.right > box.right || mark.top < box.top || mark.bottom > box.bottom;
      })
      .map((t) => t.className),
  );
  assert.deepEqual(stray, [], "类型图标位置不对");

  // 筛选: by name, cleared when the folder changes.
  await v.getByLabel("筛选当前文件夹").fill("TRIP");
  await button("trip.mp4").waitFor();
  assert.equal(await button("说明.txt").count(), 0);
  await v.getByLabel("筛选当前文件夹").fill("没有这个");
  await v.getByText("没有匹配的文件").waitFor();
  await v.getByLabel("筛选当前文件夹").fill("");
  await button("说明.txt").waitFor();

  // 对方新增文件: it shows after a quiet refresh, without leaving the folder,
  // and an unchanged folder is not redrawn.
  const first = await v.locator("#entries li").first().elementHandle();
  await v.locator("body").evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await p.waitForTimeout(600);
  assert.ok(await first.evaluate((n) => n.isConnected), "内容没变时不应重绘");
  writeFileSync(join(videos, "新来的.txt"), "刚放进来");
  await v.locator("body").evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await button("新来的.txt").waitFor();
  // The refresh button does the same on demand.
  writeFileSync(join(videos, "又一个.txt"), "x");
  await button("刷新").click();
  await button("又一个.txt").waitFor();
  await shot(p, "desktop-readonly");
  // 不定时刷新: staying on a folder reads nothing more, so a sleeping disk
  // on the sharing device can stay asleep.
  await p.waitForTimeout(600);
  const before = forwarded;
  await p.clock.runFor(5 * 60 * 1000);
  await p.waitForTimeout(600);
  assert.equal(forwarded, before, "停留时不应定时读取文件夹");

  // Read-write share through the server: marked as relayed.
  await button("文档 · 读写").click();
  await v.getByText("当前经服务器转发").waitFor();
  await v.getByText("文件夹为空").waitFor();
  const big = randomBytes(20 * 1024 * 1024 + 123);
  await v.locator("#upload").setInputFiles({ name: "大文件.bin", mimeType: "application/octet-stream", buffer: big });
  await v.getByText("已上传（经服务器转发）").waitFor({ timeout: 30000 });
  assert.deepEqual(readFileSync(join(docs, "大文件.bin")), big);
  await button("大文件.bin").waitFor();

  // 上传同名文件: keep both, then overwrite (the original is gone for good).
  const small = Buffer.from("第二版");
  await v.locator("#upload").setInputFiles({ name: "大文件.bin", mimeType: "text/plain", buffer: small });
  await v.getByText("「大文件.bin」已存在").waitFor();
  await button("保留两者").click();
  await button("大文件 (1).bin").waitFor();
  assert.deepEqual(readFileSync(join(docs, "大文件 (1).bin")), small);
  await v.locator("#upload").setInputFiles({ name: "大文件.bin", mimeType: "text/plain", buffer: small });
  await v.getByText("覆盖会替换原文件，无法找回。").waitFor();
  await button("覆盖").click();
  await v.getByText("已上传（经服务器转发）").nth(2).waitFor();
  assert.deepEqual(readFileSync(join(docs, "大文件.bin")), small);
  assert.equal(existsSync(join(docs, ".anypath-trash")), false);

  // New folder, rename, delete with a confirmation saying it cannot be undone.
  await button("新建文件夹").click();
  await v.getByLabel("名称", { exact: true }).fill("照片");
  await button("新建").click();
  await button("照片").waitFor();
  await button("改名 大文件 (1).bin").click();
  await v.getByLabel("名称", { exact: true }).fill("副本.bin");
  await button("确定").click();
  await button("副本.bin").waitFor();
  await button("删除 副本.bin").click();
  await v.getByText("文件会从「NAS」上直接删除，无法找回。").waitFor();
  await button("删除").click();
  await v.locator("#toasts").getByText("已从「NAS」删除").waitFor();
  await shot(p, "desktop-readwrite");
  assert.deepEqual(readdirSync(docs).filter((n) => !n.startsWith(".")).sort(), ["大文件.bin", "照片"]);
  // Invalid names never reach the service.
  await button("新建文件夹").click();
  await v.getByLabel("名称", { exact: true }).fill("CON");
  await button("新建").click();
  await v.locator("#toasts").getByText("文件夹名称无效").waitFor();

  // 设备离线: no stale listing.
  offline = true;
  await button("照片").click();
  await v.getByText("设备离线").waitFor();
  assert.equal(await v.locator("#entries li").count(), 0);
  // Back online: a refresh brings the device and the folder back.
  offline = false;
  await button("刷新").click();
  await v.getByText("文件夹为空").waitFor();
  await button("文档 · 读写").waitFor();
  offline = false;
  await p.close();

  // ---- Android: only browse, preview and download ----
  const a = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 400, height: 820 },
    userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36",
  });
  a.setDefaultTimeout(8000);
  await a.route("**/*", (r) => {
    const url = new URL(r.request().url());
    if (url.origin === "http://127.0.0.1:9") {
      if (r.request().method() === "OPTIONS")
        return r.fulfill({
          status: 204,
          headers: { ...cors, "access-control-allow-headers": "*", "access-control-allow-methods": "*" },
        });
      const m = url.pathname.match(/^\/d\/([a-f0-9]{32})\/(.*)$/);
      return forward(r, m[2] + url.search, "b".repeat(32));
    }
    if (url.origin !== "http://tauri.localhost") return r.abort();
    return r.fulfill({ path: join(host, "web/dist", url.pathname === "/" ? "index.html" : url.pathname) });
  });
  await a.addInitScript((fp) => (window.__ANYPATH_TEST_PUBLISHER__ = fp), fingerprint);
  await a.addInitScript(
    ([nas]) => {
      window.__ANYPATH_ARCH__ = "aarch64";
      window.__ANYPATH_OS__ = "android";
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        metadata: { currentWindow: { label: "main" } },
        invoke: async (cmd, args) => {
          if (window !== top) throw Error("refused");
          if (cmd === "service_save") return args.name;
          if (cmd === "node_join" || cmd === "node_status")
            return { status: { id: "b".repeat(32), proxy: "http://127.0.0.1:9", token: "proxy", mesh: "online" } };
          return null;
        },
      };
    },
    [nas],
  );
  await nativeSpace(a);
  // The space answers the device list; nativeSpace answers the rest.
  await a.addInitScript((nas) => {
    if (window !== top) return;
    const inner = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) =>
      cmd === "workspace_request" && args.path === "devices"
        ? { status: 200, body: JSON.stringify([{ id: nas, name: "NAS", platform: "server", online: true }]) }
        : inner(cmd, args);
  }, nas);
  await a.route(nativeOrigin + "/workspace/info", (r) =>
    r.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, json: { ...spaceInfo, mesh: true } }),
  );
  await a.goto("http://tauri.localhost/");
  await a.getByRole("button", { name: "打开导航" }).click().catch(() => {});
  await a.getByRole("button", { name: "插件中心", exact: true }).first().click();
  await a.getByLabel("导入插件").setInputFiles(pluginFile);
  await a.getByRole("button", { name: confirmInstall }).click();
  await a.getByRole("button", { name: "打开导航" }).click().catch(() => {});
  await a.getByRole("button", { name: "文件", exact: true }).first().click();
  const av = a.frameLocator("iframe.web-view");
  // 手机进入共享: devices and shares first, then only the file list.
  const ab = (name) => av.getByRole("button", { name, exact: true });
  await ab("文档 · 读写").waitFor();
  await shot(a, "phone-devices");
  await ab("文档 · 读写").click();
  await ab("大文件.bin").waitFor();
  assert.equal(await av.locator("aside").isVisible(), false);
  assert.equal(
    await av.locator("html").evaluate((h) => h.scrollWidth <= h.clientWidth),
    true,
    "窄屏不应出现横向滚动",
  );
  // Android 打开读写共享: browse, preview and download only, no syncing.
  assert.equal(await av.locator("#tools").isVisible(), false);
  assert.equal(await ab("同步到本机").isVisible(), false);
  assert.equal(await av.getByRole("button", { name: /^(改名|删除) / }).count(), 0);
  await ab("更多 大文件.bin").click();
  await shot(a, "phone-menu");
  assert.equal(await av.locator("#sheet").getByRole("button", { name: /改名|删除/ }).count(), 0);
  await av.locator("#sheet").getByRole("button", { name: "下载", exact: true }).click();
  await av.locator("#toasts").getByText("已保存到手机的「下载」文件夹：大文件.bin").waitFor();
  assert.equal(await av.locator("#tray").isVisible(), true);
  await shot(a, "phone-downloaded");
  // 手机返回: a subfolder goes up one level, the share root goes to the devices.
  await ab("照片").click();
  await av.getByText("文件夹为空").waitFor();
  await ab("返回").click();
  await ab("大文件.bin").waitFor();
  await ab("返回").click();
  await ab("文档 · 读写").waitFor();
  assert.equal(await av.locator("main").isVisible(), false);
  await a.close();
  console.log("files plugin ok");
} finally {
  await browser.close();
  service.kill();
}
