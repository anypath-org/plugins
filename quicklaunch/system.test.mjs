// 「启动器」在真实 Windows 和 macOS 桌面上的测试：另一个应用在前台时打开窗口，用真实的按键
// 输入、查找并打开应用；图标、程序坞和不带服务的启动。由 GitHub 的 Quicklaunch 工作流运行：
//   node quicklaunch/system.test.mjs <带 drive 功能的程序>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const program = resolve(process.argv[2]);
const shots = resolve(process.env.SHOTS || ".");
const here = dirname(fileURLToPath(import.meta.url));
const mac = process.platform === "darwin";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), "quicklaunch-"));
const data = join(work, "数据 data");
mkdirSync(data);
const token = randomBytes(16).toString("hex");
const run = (file, args, more) => execFileSync(file, args, { encoding: "utf8", ...more });
const shell = (text) => run("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; " + text]).trim();
const keys = join(work, "keys");
if (mac) run("swiftc", [join(here, "keys.swift"), "-o", keys], { stdio: "inherit" });

// 真实的按键，送给当前得到键盘的程序
const type = (text) => (mac ? run(keys, ["text", text]) : shell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${text}')`));
const key = (name) => (mac ? run(keys, ["code", { enter: "36", escape: "53" }[name]]) : type({ enter: "{ENTER}", escape: "{ESC}" }[name]));
// 真实的点击，坐标从窗口左上角算起
async function press(button, [x, y]) {
  const w = await win();
  const k = mac ? w.scale : 1;
  const at = [(w.x + x) / k, (w.y + y) / k].map(Math.round);
  if (mac) return run(keys, [button, ...at.map(String)]);
  const [down, up] = button === "left" ? [2, 4] : [8, 16];
  shell(`Add-Type -Namespace T -Name M -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, System.UIntPtr e);'; [void][T.M]::SetCursorPos(${at[0]},${at[1]}); [T.M]::mouse_event(1,1,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 100; [T.M]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); [T.M]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)`);
}
let n = 0;
function screen(name) {
  const file = join(shots, `${String(++n).padStart(2, "0")}-${name}.png`);
  try {
    if (mac) run("screencapture", ["-x", file]);
    else shell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=New-Object Drawing.Bitmap $s.Width,$s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size); $b.Save('${file}')`);
  } catch (e) {
    console.log("没有截图", e.message);
  }
}
async function until(what, f, ms = 20000) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) {
      screen("failed");
      console.log(JSON.stringify(await win())?.slice(0, 1500));
      throw Error("等不到：" + what);
    }
  }
}

let child, address;
async function start() {
  child = spawn(program, [], {
    windowsHide: true,
    env: { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0", HTTPS_PROXY: "http://127.0.0.1:1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
}
async function local(path, method = "GET", body) {
  const r = await fetch(`http://${address}/local/${path}`, { method, headers: { "X-AnyPath-Token": token, "Accept-Language": "zh" }, body: body && JSON.stringify(body) });
  const v = await r.json();
  if (r.status !== 200) throw Error(`${path}：${v.error}`);
  return v;
}
const hotkey = () => local("hotkey", "POST", { action: "toggle" });
const ask = (value) =>
  new Promise((done) => {
    if (!existsSync(join(data, "window.json"))) return done(null);
    const at = JSON.parse(readFileSync(join(data, "window.json"), "utf8"));
    const s = createConnection(at.port, "127.0.0.1", () => s.write(JSON.stringify({ secret: at.secret, ...value }) + "\n"));
    let got = "";
    s.on("data", (d) => (got += d));
    s.on("close", () => done(got ? JSON.parse(got) : null));
    s.on("error", () => done(null));
  });
const win = () => ask({ do: "state" });
const opened = () => until("窗口打开并得到键盘", async () => ((s) => s?.visible && s.focus)(await win()));
const closed = () => until("窗口关闭", async () => (await win())?.visible === false);
const query = (text) => until("输入 " + text, async () => (await win()).query === text);

// 另一个应用在前台
function other() {
  if (mac) return run("osascript", ["-e", 'tell application "TextEdit" to activate']);
  shell("$w=New-Object -ComObject WScript.Shell; $p=Get-Process charmap -ErrorAction SilentlyContinue; if (-not $p) { Start-Process charmap; for ($i=0; $i -lt 50 -and -not [long]$p.MainWindowHandle; $i++) { Start-Sleep -Milliseconds 200; $p=Get-Process charmap -ErrorAction SilentlyContinue } }; $w.SendKeys('%'); if (-not $w.AppActivate($p.Id)) { throw 'charmap' }");
}
const running = (name) => {
  try {
    return mac ? run("pgrep", ["-x", name]).trim() : shell(`(Get-Process ${name} -ErrorAction SilentlyContinue).Id -join ' '`);
  } catch {
    return "";
  }
};
const step = (text) => console.log("✓", text);
// 点图标：与程序坞、任务栏和开始菜单做的一样
const click = (icon) => (mac ? run("open", [icon]) : shell(`Invoke-Item -LiteralPath '${icon}'`));

try {
  if (mac) run("sw_vers", [], { stdio: "inherit" });
  let began = Date.now();
  await start();
  const first = await until("窗口进程", win, 40000);
  console.log("准备好", Date.now() - began, "ms");
  assert.equal(first.visible, false);
  assert.ok(!first.env.some((k) => /^ANYPATH|_proxy$/i.test(k)), first.env.join());
  const ready = await until("应用", async () => ((s) => s.names.length > 5 && s.icons > 5 && s)(await win()), 40000);
  console.log(ready.names.join("、"));
  step("后台准备好窗口，没有插件的环境变量");

  other();
  await sleep(1500);
  began = Date.now();
  await hotkey();
  await opened();
  console.log("打开", Date.now() - began, "ms，其中显示和得到键盘", (await win()).took);
  await sleep(500);
  screen("open");
  await ask({ do: "shot", file: join(shots, "window.png") });
  type("calc");
  await query("calc");
  screen("typed");
  key("escape");
  await closed();
  step("其他应用在前台时打开，直接打字，Esc 关闭");

  began = Date.now();
  await hotkey();
  console.log("再次打开的请求", Date.now() - began, "ms");
  await opened();
  console.log("再次打开", Date.now() - began, "ms", (await win()).took);
  other();
  await closed();
  step("点别处关闭");
  await sleep(1000);

  // 真实的右键打开菜单，再点其中的收藏，窗口一直开着
  await hotkey();
  await opened();
  const spot = await win();
  await press("right", spot.spots[1]);
  const menu = await until("菜单", async () => ((w) => w.menu.length && w)(await win()));
  assert.deepEqual([menu.visible, menu.names], [true, spot.names]);
  screen("menu");
  const line = menu.menu.find((l) => l[0] === "收藏");
  await press("left", [line[1], line[2]]);
  await until("收藏", async () => ((w) => w.visible && w.parts[0] === "收藏" && w.names[0] === spot.names[1])(await win()));
  type("a");
  await query("a");
  key("escape");
  await closed();
  step("右键菜单和收藏");
  await sleep(1000);

  // 打开一个应用，并看它的环境变量
  const [app, name] = mac ? ["Calculator", "Calculator"] : ["env-probe", ""];
  const out = join(work, "env.txt");
  if (!mac) {
    writeFileSync(join(work, "probe.cmd"), `@set > "${out}"\r\n`);
    await local("items", "PUT", { name: app, target: join(work, "probe.cmd"), alias: "" });
  }
  await hotkey();
  await opened();
  type(mac ? "calcul" : "envp");
  await until("结果", async () => (await win()).names[0] === app);
  key("enter");
  await closed();
  const env = mac ? await until("计算器", () => running(name) && run("ps", ["eww", "-o", "command=", "-p", running(name)])) : await until("环境变量", () => existsSync(out) && readFileSync(out, "latin1"));
  assert.ok(/HOME=|USERPROFILE=/i.test(env), env);
  assert.ok(!/ANYPATH_|HTTPS_PROXY/i.test(env), env);
  if (!mac) {
    // 再打开一个真正的应用
    const id = ready.names.find((x) => /^(Google Chrome|Microsoft Edge|Paint|画图|Notepad\+\+)$/.test(x));
    const process = { "Google Chrome": "chrome", "Microsoft Edge": "msedge", Paint: "mspaint", 画图: "mspaint", "Notepad++": "notepad++" }[id];
    assert.ok(process, "没有可用来测试的应用");
    await sleep(1000);
    await hotkey();
    await opened();
    type(id.toLowerCase().replace("++", ""));
    await until("结果", async () => (await win()).names[0] === id);
    key("enter");
    await until(id, () => running(process));
  }
  await sleep(2000);
  screen("opened");
  step("打开应用，没有带上插件的环境变量");

  // 独立图标
  let state = await local("state");
  assert.equal(state.error, null);
  assert.ok(existsSync(state.icon), state.icon);
  const title = state.name;
  console.log("图标", state.icon);
  other();
  await sleep(1500);
  click(state.icon);
  await opened();
  type("a");
  await query("a");
  click(state.icon);
  await closed();
  assert.equal((await win()).pid, first.pid);
  step("点图标打开，再点关闭");
  if (mac) {
    const labels = "import plistlib,sys,json; print(json.dumps([t['tile-data'].get('file-label') for t in plistlib.loads(sys.stdin.buffer.read())['persistent-apps']]))";
    const dock = () => JSON.parse(run("python3", ["-I", "-c", labels], { input: run("defaults", ["export", "com.apple.dock", "-"]) }));
    const before = dock();
    await local("dock", "POST", {});
    assert.deepEqual(dock(), [...before, title]);
    await until("程序坞", () => running("Dock"));
    await sleep(4000);
    assert.deepEqual(dock(), [...before, title], "程序坞重启后还在");
    screen("dock");
    const tile = () => run("osascript", ["-e", 'tell application "System Events" to tell process "Dock" to perform action "AXPress" of UI element "' + title + '" of list 1']);
    tile();
    await opened();
    screen("dock-open");
    tile();
    await closed();
    step("添加到程序坞，点程序坞图标打开和关闭");
    state = await local("icon", "PUT", { on: false });
    assert.equal(state.icon, null);
    if (dock().includes(title)) console.log(run("defaults", ["read", "com.apple.dock", "persistent-apps"]).slice(-1500));
    assert.deepEqual(dock(), before);
    await sleep(4000);
    assert.deepEqual(dock(), before, "程序坞重启后也没有");
  } else {
    const id = () => shell("(New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder').Items() | Where-Object { $_.Path -eq 'org.anypath.quicklaunch' } | ForEach-Object { $_.Name }");
    console.log(state.icon, "标识", shell(`$f=(New-Object -ComObject Shell.Application).NameSpace('${dirname(state.icon)}'); $i=$f.ParseName('${title}.lnk'); $i.ExtendedProperty('System.AppUserModel.ID'); $i.ExtendedProperty('System.Link.TargetParsingPath')`));
    let got = id();
    for (let i = 0; i < 10 && !got; i++) await sleep(2000), (got = id());
    console.log("开始菜单", JSON.stringify(got), shell("Get-StartApps | Where-Object AppID -like '*quicklaunch*' | Out-String"));
    assert.equal(got, title);
    step("开始菜单里有启动器，应用标识正确");
    const icon = state.icon;
    state = await local("icon", "PUT", { on: false });
    assert.equal(state.icon, null);
    assert.ok(!existsSync(icon));
  }
  await until("窗口进程", win);
  other();
  await sleep(1500);
  await hotkey();
  await opened();
  key("escape");
  await closed();
  state = await local("icon", "PUT", { on: true });
  assert.ok(existsSync(state.icon));
  await until("窗口进程", win);
  step("移除图标后快捷键仍可用，再添加");

  // 停止服务，窗口进程随之结束；之后点图标照样能用
  child.kill(mac ? "SIGINT" : "SIGKILL");
  await until("窗口进程结束", async () => !(await win()));
  other();
  await sleep(1500);
  began = Date.now();
  click(state.icon);
  await opened();
  console.log("冷启动", Date.now() - began, "ms");
  await until("应用", async () => (await win()).names.length > 5);
  type("12*3");
  await until("计算", async () => (await win()).names[0] === "36");
  screen("alone");
  key("enter");
  await closed();
  assert.equal((mac ? run("pbpaste", []) : shell("Get-Clipboard")).trim(), "36");
  step("AnyPath 没有运行时点图标打开，计算并复制");

  // 更新后图标不变
  await start();
  assert.equal((await local("state")).icon, state.icon);
  step("重新启动后图标还是原来的");
  console.log("quicklaunch system ok");
} finally {
  child?.kill(mac ? "SIGINT" : "SIGKILL");
  await sleep(1000);
  await ask({ do: "quit" });
}
process.exit(0);
