// 「表情包」在真实 Windows 和 macOS 桌面上的测试：另一个应用在前台时打开小窗口，用真实的按键
// 收藏、查找、复制，再粘贴到那个应用，核对它收到的内容；系统识别文字。由 GitHub 的 Stickers
// 工作流运行：node stickers/system.test.mjs <带 drive 功能的程序>
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { gif, png } from "./pictures.mjs";

const program = resolve(process.argv[2]);
const shots = resolve(process.env.SHOTS || ".");
const here = dirname(fileURLToPath(import.meta.url));
const mac = process.platform === "darwin";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(tmpdir(), "stickers-"));
const data = join(work, "数据 data");
mkdirSync(data);
const token = randomBytes(16).toString("hex");
const run = (file, args, more) => execFileSync(file, args, { encoding: "utf8", ...more });
const shell = (text) => run("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms,System.Drawing; " + text]).trim();
const keys = join(work, "keys");
if (mac) run("swiftc", [join(here, "keys.swift"), "-o", keys], { stdio: "inherit" });
const step = (text) => console.log("✓", text);

// 真实的按键和点击，送给当前得到键盘的程序
const type = (text) => (mac ? run(keys, ["text", text]) : shell(`[Windows.Forms.SendKeys]::SendWait('${text}')`));
const key = (name) => (mac ? run(keys, ["code", { enter: "36", escape: "53" }[name]]) : type({ enter: "{ENTER}", escape: "{ESC}" }[name]));
const paste = () => (mac ? run(keys, ["paste"]) : type("^v"));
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
    else shell(`$s=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=New-Object Drawing.Bitmap $s.Width,$s.Height; [Drawing.Graphics]::FromImage($b).CopyFromScreen(0,0,0,0,$b.Size); $b.Save('${file}')`);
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
      if (mac) console.log(run(keys, ["board"]));
      console.log(JSON.stringify(await win())?.slice(0, 1500), JSON.stringify(got()));
      throw Error("等不到：" + what);
    }
  }
}

// 剪贴板由别的程序放入
// macOS 虚拟机刚启动时写入偶尔不留下，由另一个进程核对过才算数，免得错怪插件
function board(what, type, ...args) {
  for (let i = 1; i <= 5; i++) {
    run(keys, [what, ...args]);
    const now = run(keys, ["board"]).trim();
    if (now.includes(type)) return;
    console.log(`第 ${i} 次写入后没有 ${type}：${now}`);
  }
  throw Error("无法准备剪贴板");
}
const copyFile = (file) => (mac ? board("file", "public.file-url", file) : shell(`Set-Clipboard -LiteralPath '${file}'`));
const copyPicture = (file) => (mac ? board("picture", "public.png", file) : shell(`[Windows.Forms.Clipboard]::SetImage([Drawing.Image]::FromFile('${file}'))`));
// 网页里复制动图：HTML 里是地址，图片只有一帧
function copyWeb(file, html) {
  if (mac) return board("web", "public.html", file, html);
  const body = `<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`;
  const at = (k) => String(k).padStart(10, "0");
  const head = 105;
  const text = `Version:0.9\r\nStartHTML:${at(head)}\r\nEndHTML:${at(head + body.length)}\r\nStartFragment:${at(head + body.indexOf(html))}\r\nEndFragment:${at(head + body.indexOf(html) + html.length)}\r\n${body}`;
  const from = join(work, "html.txt");
  writeFileSync(from, text);
  shell(`$d=New-Object Windows.Forms.DataObject; $d.SetData('HTML Format', [IO.File]::ReadAllText('${from}')); $d.SetImage([Drawing.Image]::FromFile('${file}')); [Windows.Forms.Clipboard]::SetDataObject($d, $true)`);
}

// 另一个应用，接收粘贴
const inbox = join(work, "received.json");
const other = mac ? spawn(keys, ["receive", inbox], { stdio: "inherit" }) : spawn("powershell", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", join(here, "receive.ps1"), inbox], { stdio: "inherit" });
function got() {
  try {
    return JSON.parse(readFileSync(inbox, "utf8"));
  } catch {
    return null;
  }
}
function front() {
  if (mac) return run("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${other.pid}) to true`]);
  shell("$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%'); if (-not $w.AppActivate('stickers-receiver')) { throw 'receiver' }");
}
const back = () => until("另一个应用重新得到键盘", () => got()?.active);
async function received(f) {
  const before = got().pasted;
  paste();
  await until("收到粘贴", () => got()?.pasted > before);
  return until("收到的内容", () => ((g) => f(g) && g)(got()));
}

const child = spawn(program, [], {
  windowsHide: true,
  env: { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["ignore", "pipe", "inherit"],
});
const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
async function local(path, body, method = body ? "POST" : "GET") {
  const r = await fetch(`http://${address}/local/${path}`, { method, headers: { "X-AnyPath-Token": token, "Accept-Language": "zh" }, body: body && JSON.stringify(body) });
  const v = await r.json();
  if (r.status !== 200) throw Error(`${path}：${v.error}`);
  return v;
}
const hotkey = () => local("hotkey", { action: "toggle" });
const win = () => local("drive", {}).catch(() => null);
const opened = () => until("窗口打开并得到键盘", async () => ((s) => s?.visible && s.focus)(await win()));
const closed = () => until("窗口关闭", async () => (await win())?.visible === false);
const items = async () => (await local("items")).items;
const count = (k) => until(k + " 张", async () => (await items()).length === k);

let readable = true;
try {
  const sign = join(work, "sign.png");
  if (mac) {
    run("sw_vers", [], { stdio: "inherit" });
    run(keys, ["draw", sign, "我太难了 HELLO"]);
    const own = run(keys, ["read", sign]).trim();
    console.log("系统自己识别文字", own);
    // GitHub 的 macOS 27 虚拟机上系统识别就会出错，与插件无关
    readable = !own.startsWith("出错");
  }
  const cat = join(work, "猫猫点头.gif");
  writeFileSync(cat, gif(120, 90));
  const red = join(work, "red.png");
  writeFileSync(red, png(200, 100, [220, 40, 40]));
  await until("另一个应用", got, 30000);
  front();
  await back();

  // 收藏：动图文件、图片、网页动图的一帧
  copyFile(cat);
  let began = Date.now();
  await hotkey();
  await opened();
  console.log("打开", Date.now() - began, "ms");
  paste();
  await count(1);
  screen("kept");
  copyPicture(red);
  paste();
  await count(2);
  const list = await items();
  assert.deepEqual(list.map((i) => [i.name, i.animated, i.w, i.h]), [["", false, 200, 100], ["猫猫点头", true, 120, 90]]);
  const other3 = join(work, "blue.png");
  writeFileSync(other3, png(64, 48, [30, 40, 220]));
  copyWeb(other3, '<img src="https://example.org/a/cat.gif?x=1">');
  paste();
  await count(3);
  await until("说明只有一帧", async () => /一帧/.test((await win()).note));
  key("escape");
  await closed();
  await back();
  step("从剪贴板收藏动图文件、图片和网页动图");

  // 打字查找，回车复制动图，粘贴到另一个应用
  await hotkey();
  await opened();
  type("maom");
  await until("查找", async () => ((w) => w.query === "maom" && w.ids.length === 1 && w.frames > 1)(await win()));
  screen("found");
  await local("drive", { file: join(shots, "window.png") });
  key("enter");
  await closed();
  await back();
  const size = readFileSync(cat).length;
  let g = await received((g) => g.files.length);
  assert.ok(g.files.at(-1).name.endsWith(".gif"), JSON.stringify(g));
  assert.equal(g.files.at(-1).bytes, size, "收到的就是原来的动图");
  screen("pasted-gif");
  step("回车复制动图，另一个应用得到键盘并收到原来的动图文件");

  // 真实的点击复制静态图
  await hotkey();
  await opened();
  let w = await until("列出", async () => ((w) => w.ids.length >= 3 && w)(await win()));
  const at = w.ids.indexOf(list[0].id);
  await press("left", w.spots[at]);
  await closed();
  await back();
  if (mac) {
    const had = got().files.length;
    g = await received((g) => g.files.length > had);
    assert.ok(g.files.at(-1).bytes > 0);
  } else {
    g = await received((g) => g.image);
    assert.deepEqual([g.image, g.files.length, g.pictures > 0], ["200x100", 0, true], JSON.stringify(g));
  }
  screen("pasted-picture");
  step("点一下复制静态图，另一个应用收到图片");

  // 右键菜单：动图复制为静态图
  await hotkey();
  await opened();
  w = await win();
  await press("right", w.spots[w.ids.indexOf(list[1].id)]);
  const menu = (await until("菜单", async () => ((w) => w.menu.length && w)(await win()))).menu;
  screen("menu");
  await press("left", menu.find((l) => l[0] === "复制为静态图").slice(1));
  await closed();
  await back();
  if (!mac) assert.equal((await received((g) => g.image)).image, "120x90");
  else {
    const had = got().files.length;
    g = await received((g) => g.files.length > had);
    assert.ok(!g.files.at(-1).name.endsWith(".gif"), JSON.stringify(g));
  }
  step("右键菜单换成静态图");

  // 系统识别图上的文字
  const words = "HELLO WORLD";
  if (!mac) shell(`$b=New-Object Drawing.Bitmap 480,160; $g=[Drawing.Graphics]::FromImage($b); $g.Clear([Drawing.Color]::White); $g.DrawString('${words}', (New-Object Drawing.Font 'Arial',36), [Drawing.Brushes]::Black, 20, 40); $b.Save('${sign}')`);
  await local("import", { dir: work });
  await until("导入", async () => ((s) => !s.import.running && s)(await local("state")));
  await until("识别", async () => (await local("state")).unread === 0, 40000);
  const id = (await items()).find((i) => i.w === 480).id;
  const { text } = await local("picture", { id });
  console.log("识别出", JSON.stringify(text));
  if (readable) {
    assert.match(text, /HELLO/i);
    if (mac) assert.match(text, /我太难了/);
    await hotkey();
    await opened();
    type(mac ? "wtnl" : "world");
    await until("按图上的文字找到", async () => ((w) => w.ids.length === 1 && w.ids[0] === id)(await win()));
    screen("by-text");
    step("识别图上的文字并按它找到");
  } else {
    assert.equal(text, null, "没有识别的下次启动再试");
    await hotkey();
    await opened();
    type("sign");
    await until("按名称找到", async () => ((w) => w.ids.length === 1 && w.ids[0] === id)(await win()));
    step("没有验证识别文字：这台系统自己识别就出错。插件跳过它，仍可按名称查找");
  }

  // 点别处关闭
  front();
  await closed();
  await back();
  type("ok");
  await until("直接打字", () => got().text.endsWith("ok"));
  step("切到别的应用时关闭，打字不受影响");
  assert.ok(existsSync(join(data, "library.json")));
  console.log("stickers system ok");
} finally {
  child.kill(mac ? "SIGINT" : "SIGKILL");
  other.kill();
}
process.exit(0);
