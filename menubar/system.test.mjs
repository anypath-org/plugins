// 「菜单栏」程序在真实 macOS 上的测试：放一个洋红色的菜单栏图标，经本机接口收起、
// 展开、停止程序，每一步从截图里数它的像素。由 GitHub 的 Menubar 工作流运行：
//   node menubar/system.test.mjs <程序>
// 虚拟机里运行测试的 shell 已有读取其他应用数据的权限，首次授权的窗口测不到。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const program = resolve(process.argv[2]);
const shots = resolve(process.env.SHOTS || ".");
const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), "menubar-"));
const data = join(work, "data");
mkdirSync(data);
const ID = "org.anypath.probe";

const bundle = join(work, "Probe.app");
mkdirSync(join(bundle, "Contents/MacOS"), { recursive: true });
writeFileSync(
  join(bundle, "Contents/Info.plist"),
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${ID}</string><key>CFBundleName</key><string>Probe</string><key>CFBundleExecutable</key><string>Probe</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
);
execFileSync("swiftc", [join(here, "probe.swift"), "-o", join(bundle, "Contents/MacOS/Probe")], { stdio: "inherit" });
execFileSync("codesign", ["-s", "-", bundle]);
execFileSync("open", [bundle]);

const pointer = join(work, "pointer");
execFileSync("swiftc", [join(here, "pointer.swift"), "-o", pointer], { stdio: "inherit" });
const point = (x, y) => execFileSync(pointer, [String(x), String(y)], { stdio: "inherit" });

// 截图里洋红色的像素数。
let n = 0;
function seen(name) {
  const png = join(shots, `${String(++n).padStart(2, "0")}-${name}.png`);
  const bmp = join(work, "shot.bmp");
  execFileSync("screencapture", ["-x", png]);
  execFileSync("sips", ["-s", "format", "bmp", png, "--out", bmp], { stdio: "ignore" });
  const b = readFileSync(bmp);
  let count = 0;
  const size = b.readUInt16LE(28) / 8;
  for (let i = b.readUInt32LE(10); i + 2 < b.length; i += size) if (b[i] > 200 && b[i + 1] < 90 && b[i + 2] > 200) count++;
  return count;
}
async function wait(name, there, ms = 12000) {
  const start = Date.now();
  for (;;) {
    const count = seen(name);
    if (count > 50 === there) return console.log(`${name}：${there ? "看得到" : "看不到"}，${Date.now() - start} 毫秒`);
    if (Date.now() - start > ms) throw Error(`${name}：洋红色像素 ${count}`);
    await sleep(300);
  }
}

async function start() {
  const child = spawn(program, [], { cwd: data, env: { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: "t", ANYPATH_LISTEN: "127.0.0.1:0" }, stdio: ["ignore", "pipe", "inherit"] });
  const address = await new Promise((done, fail) => (createInterface({ input: child.stdout }).once("line", done), child.once("exit", fail)));
  return { child, address, ended: new Promise((done) => child.once("exit", done)) };
}
let run;
async function local(method, path, body) {
  const r = await fetch(`http://${run.address}/local/${path}`, { method, headers: { "X-AnyPath-Token": "t" }, body: body && JSON.stringify(body) });
  const out = await r.json();
  if (r.status !== 200 || out.error) throw Error(`${path} ${r.status} ${out.error}`);
  return out;
}

try {
  await wait("start", true, 20000);
  run = await start();
  let state = await local("GET", "state");
  if (!state.permitted) {
    await local("POST", "permission", {});
    for (let i = 0; i < 20 && !state.permitted; i++) (await sleep(500), (state = await local("GET", "state")));
    seen("permission");
  }
  assert.ok(state.permitted, "没有读取名单的权限");
  // 系统过一会儿才登记新的图标。
  for (let i = 0; i < 40 && !state.apps.some((a) => a.id === ID); i++) (await sleep(500), (state = await local("GET", "state")));
  if (!state.apps.some((a) => a.id === ID)) {
    const file = join(process.env.HOME, "Library/Group Containers/group.com.apple.controlcenter/Library/Preferences/group.com.apple.controlcenter.plist");
    const script = `import plistlib,sys
d=plistlib.load(open(sys.argv[1],"rb"))
print({k:type(v).__name__ for k,v in d.items()})
t=d.get("trackedApplications")
print(plistlib.loads(t) if isinstance(t,bytes) else t)`;
    try {
      console.log(execFileSync("python3", ["-I", "-c", script, file], { encoding: "utf8" }));
    } catch (e) {
      console.log(String(e));
    }
    seen("missing");
  }
  console.log(state.apps.map((a) => `${a.id} ${a.name} ${a.icon.length}`).join("\n"));
  const probe = state.apps.find((a) => a.id === ID);
  assert.ok(probe && probe.running && probe.icon.length > 100 && !probe.off, JSON.stringify(probe));

  await local("PUT", "settings", { seconds: 0 });
  await local("PUT", "settings", { id: ID, rule: "fold" });
  await wait("folded", false);
  await local("POST", "hotkey", { action: "toggle" });
  await wait("unfolded", true);
  // 指针在菜单栏上时推迟，移开后收起
  point(500, 10);
  await local("PUT", "settings", { seconds: 5 });
  await sleep(8000);
  assert.ok(seen("pointed") > 50, "指针在菜单栏上，不应收起");
  point(500, 400);
  await wait("auto", false);

  run.child.kill("SIGINT");
  assert.equal(await run.ended, 0);
  await wait("stopped", true);
  run = await start();
  await wait("again", false);
  run.child.kill("SIGKILL");
  await run.ended;
  run = await start();
  await local("POST", "fold", { folded: false });
  await wait("after-kill", true);
  run.child.kill("SIGINT");
  await run.ended;
  console.log("menubar system ok");
} finally {
  run?.child.kill();
  try {
    execFileSync("pkill", ["-x", "Probe"]);
  } catch {}
}
