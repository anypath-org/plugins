// 在 AnyPath 宿主里使用本机的网盘：插件程序是真实的，网盘是本地 WebDAV，
// 桌面宿主的命令由测试代答。从主仓库根目录运行，需先构建 web/dist：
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
// The confirm button names what happens: 安装, 升级到 x, 重新安装 or 降级到 x.
const confirmInstall = /^(安装|重新安装|[升降]级到 \S+)$/;

const { pack } = await import(pathToFileURL(join(host, "packages/sdk-js/sign.mjs")));
const { nativeOrigin, nativeSpace, spaceInfo } = await import(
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
writeFileSync(at("电影", "片段.wav"), wav);
const json = (method, value) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
const account = { url: rig.dav.url, user: "test", pass: "testpw" };
for (const [name, mode, root] of [["影片", "ro", "电影"], ["资料", "rw", ""]]) {
  const r = await rig.local("drives", json("POST", { name, type: "webdav", mode, root, options: account }));
  assert.equal(r.status, 201, r.body);
}

const mac = "a".repeat(32);
const cors = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "X-AnyPath-Route, Content-Type, Content-Range",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "*",
};
// Another computer of the account runs the plugin as well: it must not show.
const devices = [
  { id: "c".repeat(32), name: "Mini", platform: "macos", online: true },
  { id: mac, name: "MacBook", platform: "macos", online: false },
];
const asked = [];
const shot = (page, name) => (process.env.SHOTS ? page.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
const browser = await chromium.launch({ executablePath: process.env.CHROME });
// open starts AnyPath as the desktop client.
async function open() {
  const p = await browser.newPage({ locale: "zh-CN", viewport: { width: 1100, height: 820 } });
  p.setDefaultTimeout(8000);
  p.on("pageerror", (e) => console.error(e));
  await p.route("**/*", async (r) => {
    const url = new URL(r.request().url());
    if (url.origin === "http://127.0.0.1:9") {
      if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors });
      const [, device, rest] = url.pathname.match(/^\/d\/([a-f0-9]{32})\/(.*)$/);
      if (rest === "info") return r.fulfill({ json: { id: device, services: ["drives"] }, headers: cors });
      asked.push(device);
      // A play address is checked and its signature removed by the proxy.
      const search = url.searchParams.has("p") ? "" : url.search;
      const res = await r.fetch({
        url: `${rig.base}/svc/${rest}${search}`,
        headers: { ...r.request().headers(), "x-anypath-token": rig.token, "x-anypath-peer": mac },
      });
      return r.fulfill({ response: res, headers: { ...res.headers(), ...cors, "x-anypath-route": "local" } });
    }
    if (url.origin !== "http://tauri.localhost") return r.abort();
    return r.fulfill({ path: join(host, "web/dist", url.pathname === "/" ? "index.html" : url.pathname) });
  });
  await p.exposeFunction("toProgram", rig.local);
  await p.addInitScript((fp) => (window.__ANYPATH_TEST_PUBLISHER__ = fp), fingerprint);
  await p.addInitScript(() => {
    window.__ANYPATH_ARCH__ = "aarch64";
    window.__ANYPATH_OS__ = "macos";
    window.saved = [];
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      metadata: { currentWindow: { label: "main" } },
      invoke: async (cmd, args) => {
        if (window !== top) throw Error("refused");
        if (cmd === "service_save") return window.saved.push(args), args.name;
        if (cmd === "play_address")
          return `http://127.0.0.1:9/d/${args.device}/${args.service}/${args.path.split("/").map(encodeURIComponent).join("/")}?p=1.sig`;
        if (cmd === "players") return [];
        if (cmd === "plugin_local") return window.toProgram(args.path, { method: args.method, body: args.body || undefined });
        if (cmd === "plugins_space" || cmd === "plugins_state")
          return [{ id: "org.example.drives", version: "1.0.0", state: "running" }];
        if (cmd === "node_join" || cmd === "node_status")
          return { status: { id: "a".repeat(32), proxy: "http://127.0.0.1:9", token: "proxy", mesh: "online" } };
        return null;
      },
    };
  });
  await nativeSpace(p);
  await p.addInitScript((list) => {
    if (window !== top) return;
    const inner = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) =>
      cmd === "workspace_request" && args.path === "devices" ? { status: 200, body: JSON.stringify(list) } : inner(cmd, args);
  }, devices);
  await p.route(nativeOrigin + "/workspace/info", (r) =>
    r.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, json: { ...spaceInfo, mesh: true } }),
  );
  await p.goto("http://tauri.localhost/");
  return p;
}
try {
  const p = await open();
  const click = (name) => p.getByRole("button", { name, exact: true }).first().click();
  await click("插件中心");
  await p.getByLabel("导入插件").setInputFiles(pluginFile);
  await p.getByRole("heading", { name: "权限", exact: true }).waitFor();
  await click(confirmInstall);
  await click("网盘");
  const v = p.frameLocator("iframe.web-view");
  const button = (name) => v.getByRole("button", { name, exact: true });

  await button("影片 · 只读").waitFor();
  await button("本机网盘").waitFor();
  // Only the drives of this computer, without the space server as well.
  assert.equal(await v.getByText("Mini").count(), 0);
  assert.equal(await v.getByText("MacBook").count(), 0);
  await button("影片 · 只读").click();
  await button("说明.txt").waitFor();
  await v.locator("#tools").waitFor({ state: "hidden" });
  assert.equal(await v.locator("#route").isVisible(), false);
  assert.equal(await v.getByRole("button", { name: /^(改名|删除) / }).count(), 0);
  await button("说明.txt").click();
  await v.getByText("你好，网盘").waitFor();
  await button("关闭预览").click();
  // 播放: AnyPath's player reaches this computer's drive with a play address.
  await button("片段.wav").click();
  const player = p.getByRole("dialog", { name: "片段.wav" });
  await p.waitForFunction(() => document.querySelector("dialog audio")?.readyState >= 1);
  assert.match(await player.locator("audio").getAttribute("src"), new RegExp(`^http://127\\.0\\.0\\.1:9/d/${mac}/drives/.*\\?p=1\\.sig$`));
  await player.getByText("本机", { exact: true }).waitFor();
  await player.getByText(/本机未找到支持的播放器/).waitFor();
  await player.getByRole("button", { name: "复制播放地址" }).waitFor();
  await player.getByRole("button", { name: "关闭" }).click();
  await button("下载 trip.mp4").click();
  await v.locator("#toasts").getByText("已保存：trip.mp4").waitFor();
  const [save] = await p.evaluate(() => window.saved);
  assert.equal(save.device, mac);
  assert.equal(await rig.other(save.path.replace("v1/", "")), 200);
  // The same request without the key of this computer.
  assert.equal(await rig.other("影片/trip.mp4"), 404);
  assert.equal(await rig.other(""), 404);

  // Read-write: upload in parts, overwrite, folder, rename, delete.
  await button("资料 · 读写").click();
  await button("电影").waitFor();
  const big = randomBytes(20 * 1024 * 1024 + 123);
  const upload = (name, buffer) => v.locator("#upload").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await upload("大文件.bin", big);
  await v.getByText("已上传", { exact: true }).waitFor({ timeout: 30000 });
  assert.deepEqual(readFileSync(at("大文件.bin")), big);
  await button("大文件.bin").waitFor();
  await upload("大文件.bin", Buffer.from("第二版"));
  await v.getByText("覆盖会替换网盘中的原文件，无法找回。").waitFor();
  await button("覆盖").click();
  await v.getByText("已上传", { exact: true }).nth(1).waitFor();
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

  // The drive is gone: its reason, not "device offline".
  await rig.dav.stop();
  await button("影片 · 只读").click();
  await v.getByText("无法连接网盘").waitFor();
  await shot(p, "drives-error");
  assert.deepEqual([...new Set(asked)], [mac]);
  await p.close();
  console.log("drives plugin ok");
} finally {
  await browser.close();
  await rig.stop();
}
