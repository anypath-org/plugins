// 「启动器」在真实 Windows 和 macOS 桌面上的测试：另一个应用在前台时打开窗口，用真实的按键
// 输入、查找并打开应用；图标、程序坞和不带服务的启动。由 GitHub 的 Quicklaunch 工作流运行：
//   node quicklaunch/system.test.mjs <带 drive 功能的程序>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const run = (file, args, more) => execFileSync(file, args, { encoding: "utf8", timeout: 180000, ...more });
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
      console.log(JSON.stringify({ ...(await win()), env: undefined }).slice(0, 1500));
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

  // 换图标：系统给出的图像随之改变，固定的那一份也换；仍能点开
  const look = () => {
    const to = join(work, `look-${Date.now()}.png`);
    if (mac) run("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); const i = $.NSWorkspace.sharedWorkspace.iconForFile(${JSON.stringify(state.icon)}); const r = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, 64, 64, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0); $.NSGraphicsContext.currentContext = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(r); i.drawInRect($.NSMakeRect(0, 0, 64, 64)); r.representationUsingTypeProperties(4, $()).writeToFileAtomically(${JSON.stringify(to)}, true)`]);
    else shell(`Add-Type -AssemblyName System.Drawing; $f=(New-Object -ComObject WScript.Shell).CreateShortcut('${state.icon}').IconLocation -replace ',0$',''; (New-Object Drawing.Icon $f,64,64).ToBitmap().Save('${to}')`);
    return readFileSync(to);
  };
  const pinned = mac ? "" : join(process.env.APPDATA, "Microsoft/Internet Explorer/Quick Launch/User Pinned/TaskBar/probe-pin.lnk");
  const points = (link) => shell(`(New-Object -ComObject WScript.Shell).CreateShortcut('${link}').IconLocation`);
  if (!mac) {
    mkdirSync(dirname(pinned), { recursive: true });
    copyFileSync(state.icon, pinned);
  }
  const was = look();
  state = await local("art", "PUT", { id: "colorful" });
  assert.equal(state.art, "colorful");
  await until("图标换了", () => !look().equals(was));
  writeFileSync(join(shots, "art-before.png"), was);
  writeFileSync(join(shots, "art-after.png"), look());
  if (!mac) {
    for (const link of [state.icon, pinned]) assert.match(points(link), /colorful\.ico,0$/);
    assert.equal(shell(`$f=(New-Object -ComObject Shell.Application).NameSpace('${dirname(state.icon)}'); $f.ParseName('${title}.lnk').ExtendedProperty('System.AppUserModel.ID')`), "org.anypath.quicklaunch");
    rmSync(pinned);
  }
  await until("窗口进程", win);
  await sleep(1000);
  click(state.icon);
  await opened();
  key("escape");
  await closed();
  await sleep(1000);
  step("换图标");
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
    // 在程序坞里时更换：程序坞刷新，仍在原处并能点开
    await sleep(1000);
    await local("art", "PUT", { id: "gradient" });
    await until("窗口进程", win);
    await until("程序坞", () => running("Dock"));
    await sleep(5000);
    assert.deepEqual(dock(), [...before, title]);
    screen("dock-art");
    tile();
    await opened();
    tile();
    await closed();
    step("换图标后程序坞里的还在");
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

  // 应用管理
  const apps = () => local("apps");
  const named = async (name) => (await apps()).apps.find((x) => x.name === name);
  const became = (id, state) => until(state, async () => (await apps()).removals[id]?.state === state);
  const uninstall = (id) => local("apps/remove", "POST", { id });
  // 在小窗口里找到它，用真实的右键和点击卸载
  async function byHand(name) {
    await hotkey();
    await opened();
    type(name.toLowerCase());
    await until("找到 " + name, async () => ((w) => w.names.length === 1 && w.names[0] === name)(await win()));
    await press("right", (await win()).spots[0]);
    const pick = async (text) => {
      const l = await until(text, async () => (await win()).menu.find((l) => l[0].startsWith(text)));
      screen("uninstall-" + name);
      await press("left", l.slice(1));
    };
    await pick("卸载…");
    await pick("确认卸载");
  }
  began = Date.now();
  await apps();
  console.log("列出应用", Date.now() - began, "ms");
  if (mac) symlinkSync("/Applications/Firefox.app", "/Applications/Probelink.app");
  const all = (await until("测出占用空间", async () => ((a) => (!a.measuring || a.apps.filter((x) => x.size).length > 3) && a)(await apps()), 60000)).apps;
  const mb = (x) => (x ? Math.round(x / 1e6) + " MB" : "?");
  for (const x of all) console.log("  ", x.name, "|", x.version, "|", x.publisher, "|", mb(x.size), "|", x.date && new Date(x.date).toISOString().slice(0, 10), "|", x.used && new Date(x.used).toISOString().slice(0, 10), "|", x.how);
  // macOS 虚拟机里有好几个几十 GB 的 Xcode，不等它们
  assert.ok(all.length > 3 && all.filter((x) => x.size).length > 3 && all.every((x) => x.date > 1e12));
  const icons = await local("apps/icons", "POST", { ids: all.slice(0, 20).map((x) => x.id) });
  console.log("图标", Object.keys(icons).length, "/", Math.min(20, all.length));
  assert.ok(Object.keys(icons).length > 3);
  step("列出已安装的应用和占用空间");
  if (mac) {
    assert.ok(!all.some((x) => x.name === "Probelink"), "指向另一个应用的链接不重复列出");
    rmSync("/Applications/Probelink.app");
    assert.ok(!all.some((x) => x.id.startsWith("/System") || x.name === "Safari"));
    const make = (name) => {
      const at = `/Applications/${name}.app/Contents`;
      mkdirSync(at + "/MacOS", { recursive: true });
      writeFileSync(at + "/Info.plist", `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.${name}</string><key>CFBundleExecutable</key><string>x</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1.5</string></dict></plist>`);
      writeFileSync(at + "/MacOS/x", "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
      return `/Applications/${name}.app`;
    };
    const one = make("Probeone");
    assert.deepEqual([(await named("Probeone")).version, (await named("Probeone")).how], ["1.5", "trash"]);
    await uninstall(one);
    await until("移走", () => !existsSync(one));
    await became(one, "removed");
    console.log("废纸篓", run("sh", ["-c", "ls -d ~/.Trash/*.app 2>&1 || true"]).trim());
    step("移到废纸篓");
    const two = make("Probetwo");
    // 窗口最多一分钟重新读一次应用，改设置会马上重读
    await local("items", "PUT", { name: "重读", target: "https://example.org", alias: "" });
    await byHand("Probetwo");
    await until("移走", () => !existsSync(two));
    await until("窗口不再列出", async () => (await win()).names.length === 0);
    screen("uninstalled");
    key("escape");
    await closed();
    step("在小窗口里用右键卸载");
    // 真正的应用：运行时不动它，退出后移走
    const real = all.find((x) => x.name === "Google Chrome") ?? all.find((x) => x.name === "Firefox");
    if (real) {
      // 虚拟机里首次启动时 open 可能一直不返回，不等它
      spawn("open", ["-g", real.id], { stdio: "ignore" }).unref();
      await until("运行", () => running(real.name));
      await sleep(2000);
      await uninstall(real.id);
      await became(real.id, "failed");
      console.log((await apps()).removals[real.id].error);
      assert.match((await apps()).removals[real.id].error, /正在运行/);
      assert.ok(existsSync(real.id));
      run("pkill", ["-x", real.name]);
      await until("退出", () => !running(real.name));
      await sleep(2000);
      await uninstall(real.id);
      await until("移走", () => !existsSync(real.id));
      step("运行中的应用先要求退出，退出后卸载 " + real.name);
    }
    // 管理员装的应用（App Store 装的也是）：在访达里选中，由访达询问密码
    const root = make("Proberoot");
    run("sudo", ["chown", "-R", "root:wheel", root]);
    assert.equal((await named("Proberoot")).how, "finder");
    other();
    await sleep(1500);
    await uninstall(root);
    await became(root, "started");
    await sleep(4000);
    screen("root-owned");
    assert.ok(existsSync(root));
    const ahead = run("lsappinfo", ["info", "-only", "name", run("lsappinfo", ["front"]).trim()]).trim();
    console.log("最前面的应用：", ahead);
    assert.match(ahead, /Finder|访达/);
    run("sudo", ["rm", "-rf", root]);
    await until("不再列出", async () => !(await named("Proberoot")));
    step("管理员装的应用在访达里选中");
  } else {
    const home = join(work, "Probe App");
    mkdirSync(home);
    const key1 = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AnyPathProbe";
    shell(`Add-Type -Path '${join(here, "uninstaller.cs")}' -OutputAssembly '${join(home, "uninstall.exe")}' -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms,System.Drawing; Copy-Item $env:windir\\System32\\charmap.exe '${join(home, "probe.exe")}'; $s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Programs') + '\\Probeapp.lnk'); $s.TargetPath='${join(home, "probe.exe")}'; $s.Save()`);
    const register = () => shell(`New-Item '${key1}' -Force | Out-Null; foreach ($p in @{DisplayName='Probe Suite 1.5';DisplayVersion='1.5';Publisher='测试';UninstallString='${join(home, "uninstall.exe")} /a "b c"';InstallLocation='${home}';InstallDate='20261225'}.GetEnumerator()) { Set-ItemProperty '${key1}' $p.Key $p.Value }`);
    register();
    const front = () => shell(`Add-Type -Namespace T -Name F -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);'; $b=New-Object Text.StringBuilder 300; [void][T.F]::GetWindowText([T.F]::GetForegroundWindow(), $b, 300); $b.ToString()`);
    const gone = () => until("从列表里消失", async () => !(await named("Probe Suite 1.5")));
    const suite = await named("Probe Suite 1.5");
    assert.deepEqual([suite.version, suite.publisher, suite.how, new Date(suite.date).toISOString().slice(0, 10)], ["1.5", "测试", "program", "2026-12-25"]);
    other();
    await sleep(1500);
    await uninstall(suite.id);
    await until("卸载程序在最前面", () => front().startsWith("probe-uninstaller"));
    assert.equal(front(), "probe-uninstaller /a|b c");
    screen("uninstaller");
    await closed();
    await became(suite.id, "started");
    type("%{F4}");
    await gone();
    step("从插件页打开卸载程序，它在最前面，完成后不再列出");
    register();
    await sleep(3000);
    await local("items", "PUT", { name: "重读", target: "https://example.org", alias: "" });
    await sleep(3000);
    await byHand("Probeapp");
    await until("卸载程序在最前面", () => front().startsWith("probe-uninstaller"));
    await closed();
    type("%{F4}");
    await gone();
    step("在小窗口里用右键卸载，找到了快捷方式所属的程序");
    // 真正的安装包和商店应用
    const real = all.find((x) => /^Mozilla Firefox/.test(x.name)) ?? all.find((x) => /^7-Zip/.test(x.name));
    if (real) {
      await uninstall(real.id);
      await sleep(6000);
      console.log("卸载", real.name, "时最前面的窗口：", front());
      screen("real-uninstaller");
    }
    const store = all.filter((x) => x.how === "store");
    console.log("商店应用", store.map((x) => x.name).join("、"));
    if (store.length) {
      const one = store.find((x) => !/Terminal|终端/.test(x.name)) ?? store[0];
      await uninstall(one.id);
      await until("卸载 " + one.name, async () => !(await apps()).apps.some((x) => x.id === one.id), 60000);
      step("卸载商店应用 " + one.name);
    }
  }
  console.log("quicklaunch system ok");
} finally {
  child?.kill(mac ? "SIGINT" : "SIGKILL");
  await sleep(1000);
  await ask({ do: "quit" });
}
process.exit(0);
