// 在 AnyPath 宿主里，浏览器和 Android 经一台电脑使用网盘。电脑上是真实的
// 插件程序，网盘是本地 WebDAV。从主仓库根目录运行，需先构建 web/dist：
//   node ../plugins/drives/browser.test.mjs
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { view } from "../native.mjs";
import { files, manifest } from "./assemble.mjs";
import { chromium, host, start } from "./rig.mjs";

const { pack } = await import(pathToFileURL(join(host, "packages/sdk-js/sign.mjs")));
const { nativeOrigin, nativeSpace, officialMarket, spaceInfo } = await import(
  pathToFileURL(join(host, "web/test-space.mjs"))
);
const packed = join(mkdtempSync(join(tmpdir(), "drives-view-")), "plugin.json");
const program = { url: "https://releases.anypath.org/plugins/org.example.drives/1.0.0/macos-arm64", size: 1, sha256: "0".repeat(64) };
view({ ...manifest(), programs: { "macos-arm64": program } }, files(), packed);
// 官方命名空间只接受官方密钥，测试换一个标识用临时密钥签名。
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const fingerprint = createHash("sha256")
  .update(createPublicKey(key).export({ format: "der", type: "spki" }))
  .digest("hex");
const signed = pack({ ...JSON.parse(readFileSync(packed, "utf8")), id: "org.example.drives" }, key);
const pluginFile = { name: "plugin.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(signed)) };

const rig = await start();
const at = (...p) => join(rig.dav.dir, ...p);
mkdirSync(at("电影"));
writeFileSync(at("电影", "说明.txt"), "你好，网盘");
writeFileSync(at("电影", "trip.mp4"), randomBytes(4096));
const json = (method, value) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
const account = { url: rig.dav.url, user: "test", pass: "testpw" };
for (const [name, mode, root] of [["影片", "ro", "电影"], ["资料", "rw", ""]]) {
  const r = await rig.local("drives", json("POST", { name, type: "webdav", mode, root, options: account }));
  assert.equal(r.status, 201, r.body);
}

const mac = "a".repeat(32);
const cors = { "access-control-allow-origin": "*", "access-control-expose-headers": "X-AnyPath-Route, Content-Type, Content-Range" };
// Forwards a device service request as the device program would.
async function forward(r, rest, peer) {
  if (rest === "info") return r.fulfill({ json: { id: mac, services: ["drives"] }, headers: cors });
  const res = await r.fetch({
    url: `${rig.base}/svc/${rest}`,
    headers: { ...r.request().headers(), "x-anypath-token": rig.token, "x-anypath-peer": peer },
  });
  return r.fulfill({ response: res, headers: { ...res.headers(), ...cors } });
}
const devices = [{ id: mac, name: "MacBook", platform: "macos", online: true }];
const shot = (page, name) => (process.env.SHOTS ? page.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  // ---- Browser: everything goes through the space server ----
  const p = await browser.newPage({ viewport: { width: 1100, height: 820 }, acceptDownloads: true });
  p.setDefaultTimeout(8000);
  p.on("pageerror", (e) => console.error(e));
  const origin = "https://drives.test";
  await officialMarket(p);
  await p.addInitScript((fp) => (window.__ANYPATH_TEST_PUBLISHER__ = fp), fingerprint);
  await p.route(origin + "/**", (r) => {
    const url = new URL(r.request().url());
    if (url.pathname === "/workspace/info") return r.fulfill({ json: { ...spaceInfo, mesh: true } });
    if (url.pathname === "/api/session") return r.fulfill({ status: 204 });
    if (url.pathname === "/api/events") return r.abort();
    if (url.pathname === "/api/devices") return r.fulfill({ json: devices });
    const m = url.pathname.match(/^\/api\/devices\/([a-f0-9]{32})\/svc\/(.*)$/);
    if (m) return forward(r, decodeURIComponent(m[2]).replace(/[^/]+/g, encodeURIComponent) + url.search, "session");
    if (url.pathname.startsWith("/api/")) return r.fulfill({ status: 404 });
    return r.fulfill({ path: join(host, "web/dist", url.pathname === "/" ? "index.html" : url.pathname) });
  });
  await p.goto(origin + "/");
  const click = (name) => p.getByRole("button", { name, exact: true }).first().click();
  await click("插件中心");
  await p.getByLabel("导入插件").setInputFiles(pluginFile);
  await p.getByText("访问账号内设备的 drives 服务").first().waitFor();
  await click("确认安装");
  await click("网盘");
  const v = p.frameLocator("iframe.web-view");
  const button = (name) => v.getByRole("button", { name, exact: true });

  await button("影片 · 只读").waitFor();
  assert.equal(await v.getByRole("button", { name: "本机网盘" }).count(), 0);
  await button("影片 · 只读").click();
  await button("说明.txt").waitFor();
  await v.locator("#tools").waitFor({ state: "hidden" });
  assert.equal(await v.getByRole("button", { name: /^(改名|删除) / }).count(), 0);
  await button("说明.txt").click();
  await v.getByText("你好，网盘").waitFor();
  await button("关闭预览").click();
  const waiting = p.waitForEvent("download");
  await button("下载 trip.mp4").click();
  const d = await waiting;
  const bytes = await p.evaluate(async (u) => [...new Uint8Array(await (await fetch(u)).arrayBuffer())], d.url());
  assert.deepEqual(Buffer.from(bytes), readFileSync(at("电影", "trip.mp4")));
  await d.cancel().catch(() => {});

  // Read-write: upload in parts, overwrite, folder, rename, delete.
  await button("资料 · 读写").click();
  await button("电影").waitFor();
  const big = randomBytes(20 * 1024 * 1024 + 123);
  const upload = (name, buffer) => v.locator("#upload").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await upload("大文件.bin", big);
  await v.getByText("已上传（经服务器转发）").waitFor({ timeout: 30000 });
  assert.deepEqual(readFileSync(at("大文件.bin")), big);
  await button("大文件.bin").waitFor();
  await upload("大文件.bin", Buffer.from("第二版"));
  await v.getByText("覆盖会替换网盘中的原文件，无法找回。").waitFor();
  await button("覆盖").click();
  await v.getByText("已上传（经服务器转发）").nth(1).waitFor();
  assert.equal(readFileSync(at("大文件.bin"), "utf8"), "第二版");
  await button("新建文件夹").click();
  await v.getByLabel("名称", { exact: true }).fill("照片");
  await button("新建").click();
  await button("照片").waitFor();
  await button("改名 大文件.bin").click();
  await v.getByLabel("名称", { exact: true }).fill("副本.bin");
  await button("确定").click();
  await button("副本.bin").waitFor();
  await shot(p, "drives-desktop");
  await button("删除 副本.bin").click();
  await v.getByText("文件会从网盘直接删除，无法找回。").waitFor();
  await shot(p, "drives-delete");
  await button("删除").click();
  await v.locator("#toasts").getByText("已从网盘删除").waitFor();
  assert.equal(existsSync(at("副本.bin")), false);
  await p.close();

  // ---- Android: only browse, preview and download ----
  const a = await browser.newPage({
    viewport: { width: 400, height: 820 },
    userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36",
  });
  a.setDefaultTimeout(8000);
  await a.route("**/*", (r) => {
    const url = new URL(r.request().url());
    if (url.origin === "http://127.0.0.1:9") {
      if (r.request().method() === "OPTIONS")
        return r.fulfill({ status: 204, headers: { ...cors, "access-control-allow-headers": "*", "access-control-allow-methods": "*" } });
      return forward(r, url.pathname.match(/^\/d\/[a-f0-9]{32}\/(.*)$/)[1] + url.search, "b".repeat(32));
    }
    if (url.origin !== "http://tauri.localhost") return r.abort();
    return r.fulfill({ path: join(host, "web/dist", url.pathname === "/" ? "index.html" : url.pathname) });
  });
  await a.addInitScript((fp) => (window.__ANYPATH_TEST_PUBLISHER__ = fp), fingerprint);
  await a.addInitScript(() => {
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
  });
  await nativeSpace(a);
  await a.addInitScript((list) => {
    if (window !== top) return;
    const inner = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) =>
      cmd === "workspace_request" && args.path === "devices" ? { status: 200, body: JSON.stringify(list) } : inner(cmd, args);
  }, devices);
  await a.route(nativeOrigin + "/workspace/info", (r) =>
    r.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, json: { ...spaceInfo, mesh: true } }),
  );
  await a.goto("http://tauri.localhost/");
  await a.getByRole("button", { name: "打开导航" }).click().catch(() => {});
  await a.getByRole("button", { name: "插件中心", exact: true }).first().click();
  await a.getByLabel("导入插件").setInputFiles(pluginFile);
  await a.getByRole("button", { name: "确认安装", exact: true }).click();
  await a.getByRole("button", { name: "打开导航" }).click().catch(() => {});
  await a.getByRole("button", { name: "网盘", exact: true }).first().click();
  const av = a.frameLocator("iframe.web-view");
  const ab = (name) => av.getByRole("button", { name, exact: true });
  await ab("资料 · 读写").waitFor();
  assert.equal(await ab("本机网盘").count(), 0);
  await shot(a, "drives-phone");
  await ab("资料 · 读写").click();
  await ab("电影").click();
  await ab("trip.mp4").waitFor();
  assert.equal(await av.locator("#tools").isVisible(), false);
  assert.equal(await av.locator("html").evaluate((h) => h.scrollWidth <= h.clientWidth), true, "窄屏不应出现横向滚动");
  await ab("更多 trip.mp4").click();
  assert.equal(await av.locator("#sheet").getByRole("button", { name: /改名|删除/ }).count(), 0);
  await av.locator("#sheet").getByRole("button", { name: "下载", exact: true }).click();
  await av.locator("#toasts").getByText("已保存到手机的「下载」文件夹：trip.mp4").waitFor();

  // The drive is gone: its reason, not "device offline", and no address.
  await rig.dav.stop();
  await ab("返回").click();
  await av.getByText("无法连接网盘").waitFor();
  assert.equal(await av.getByText("127.0.0.1").count(), 0);
  await shot(a, "drives-phone-error");
  await a.close();
  console.log("drives plugin ok");
} finally {
  await browser.close();
  await rig.stop();
}
