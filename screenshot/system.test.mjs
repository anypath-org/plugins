// 「截图」程序在真实桌面上的测试：按设备程序的方式启动它（Windows 上隐藏窗口、
// 重定向标准输出），用真实浏览器显示一个带条码的长页面，区域截图、长截图、标注、
// 保存、复制，再从保存的图片逐行解码，核对没有缺行、重复和自己的窗口。
//
// 程序要带 drive 功能构建（发行的程序没有这个接口）：
//   cargo build --release --features drive
//   node ../plugins/screenshot/system.test.mjs <程序>
// Linux 上要在 Xvfb 里运行，只用来开发；Windows、macOS 由 GitHub 的虚拟机运行。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const host = resolve(process.env.ANYPATH || process.cwd());
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const program = resolve(process.argv[2]);
const shots = process.env.SHOTS;
const os = process.platform;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 15000) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}

const work = mkdtempSync(join(tmpdir(), "screenshot-"));
const data = join(work, "data");
const saved = join(work, "保存 目录");
mkdirSync(data);
mkdirSync(saved);
const token = randomBytes(16).toString("hex");
const child = spawn(program, [], {
  cwd: data,
  windowsHide: true,
  env: { ...process.env, ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["ignore", "pipe", "inherit"],
});
child.on("exit", (code) => code && console.error("程序退出", code));
const address = await new Promise((done) => createInterface({ input: child.stdout }).once("line", done));
async function local(method, path, body, given = token) {
  const r = await fetch(`http://${address}/local/${path}`, {
    method,
    headers: { "X-AnyPath-Token": given, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (r.headers.get("content-type") !== "application/json") return Buffer.from(await r.arrayBuffer());
  return { status: r.status, ...{ body: await r.json() } };
}
const act = (action) => local("POST", "hotkey", { action });
const drive = async (body) => {
  const r = await local("POST", "drive", body);
  if (r.status && r.status !== 200) throw Error(JSON.stringify(r.body));
  return r.body ?? r;
};
const windows = (kind) => drive({}).then((l) => l.filter((w) => !kind || w.kind === kind));
const shot = async (window, name) => {
  if (shots) writeFileSync(join(shots, `${os}-${name}.png`), await drive({ window, shot: true }));
};
const press = async (window, button) => {
  const [x, y] = await drive({ window, find: button });
  await drive({ window, input: [["move", x, y], ["down"], ["up"]] });
};
const recent = async () => (await local("GET", "state")).body.recent;

// 400 行，每行 24 像素，条码写着行号；上下各有一条固定栏。
const rows = 400;
const html = `<!doctype html><meta charset="utf-8"><title>长页面</title><style>
  body { margin: 0; padding: 50px 0 40px; font: 13px sans-serif; background: #fff; scrollbar-width: none; }
  header, footer { position: fixed; left: 0; right: 0; background: #1f4e8c; color: #fff; }
  header { top: 0; height: 50px } footer { bottom: 0; height: 40px; background: #7a2f2f }
  .r { height: 24px; display: flex; align-items: center; padding-left: 40px }
  i { width: 16px; height: 14px; background: #fff } i.on { background: #000 } i.s { background: #00c000 }
  span { margin-left: 20px }
</style><header>固定顶栏</header><footer>固定底栏</footer>${Array.from(
  { length: rows },
  (_, n) =>
    `<div class="r"><i class="s"></i>${Array.from({ length: 9 }, (_, b) => `<i${(n >> b) & 1 ? ' class="on"' : ""}></i>`).join("")}<i class="s"></i><span>第 ${n} 行 ${"内容".repeat((n * 7) % 13)}</span></div>`,
).join("")}`;

const browser = await chromium.launch({
  headless: false,
  executablePath: process.env.CHROME,
  channel: process.env.CHANNEL,
  args: ["--window-position=60,60", "--window-size=760,640", "--disable-infobars", ...(os === "linux" ? ["--no-sandbox"] : [])],
});
// 从图片里读出每一行的行号、固定栏的位置。
const decode = (page, file) =>
  page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes]));
    const c = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
    c.drawImage(bmp, 0, 0);
    const k = devicePixelRatio;
    const d = c.getImageData(0, 0, bmp.width, bmp.height).data;
    const at = (x, y) => [...d.slice((y * bmp.width + x) * 4, (y * bmp.width + x) * 4 + 3)];
    const is = (p, q) => p.every((v, i) => Math.abs(v - q[i]) < 60);
    // 显示器的颜色配置会改变数值，所以只看哪个分量突出。
    const green = (p) => p[1] > p[0] + 60 && p[1] > p[2] + 60;
    const blue = (p) => p[2] > p[0] + 60;
    const red = (p) => p[0] > p[1] + 40 && p[0] > p[2] + 40;
    const found = [];
    const bars = { top: 0, foot: 0 };
    let inside = false;
    for (let y = 0; y < bmp.height; y++) {
      const mark = green(at(Math.round(48 * k), y)) && green(at(Math.round((48 + 160) * k), y));
      // 被固定栏盖住一部分的行不算。
      const whole = [2, 12].every((v) => green(at(Math.round(48 * k), Math.min(bmp.height - 1, y + Math.round(v * k)))));
      if (mark && !inside && whole) {
        const m = Math.min(bmp.height - 1, y + Math.round(6 * k));
        let n = 0;
        for (let b = 0; b < 9; b++) if (is(at(Math.round((48 + 16 * (b + 1)) * k), m), [0, 0, 0])) n |= 1 << b;
        found.push({ n, y });
      }
      inside = mark;
      // 条码和文字之间的空白，避开文字的彩边。
      const edge = at(Math.round(222 * k), y);
      if (blue(edge)) bars.top++;
      if (red(edge)) bars.foot++;
    }
    return { w: bmp.width, h: bmp.height, k, rows: found, bars };
  }, readFileSync(file).toString("base64"));

try {
  const page = await (await browser.newContext({ viewport: null })).newPage();
  await page.setContent(html);
  await page.bringToFront();
  await sleep(1000);
  assert.equal((await local("GET", "state", undefined, "wrong")).status, 401);
  assert.equal((await local("GET", "nothing")).status, 404);
  assert.equal((await act("other")).status, 409);
  const state = (await local("GET", "state")).body;
  assert.equal(state.permitted, true, "这台机器没有给录屏权限");
  assert.equal((await local("PUT", "settings", { dir: join(work, "没有") })).status, 409);
  assert.equal((await local("PUT", "settings", { dir: saved, format: "png" })).status, 200);

  // 浏览器内容在屏幕上的位置，换算成所在显示器的物理像素。
  const box = await page.evaluate(() => {
    const side = (outerWidth - innerWidth) / 2;
    return { x: screenX + side, y: screenY + outerHeight - innerHeight - side, w: innerWidth, h: innerHeight, k: devicePixelRatio };
  });
  console.log("页面", box);
  const k = box.k;
  // 少取左右和下方的窗口边缘。
  const region = { x: Math.round((box.x + 4) * k), y: Math.round(box.y * k), w: Math.round((box.w - 8) * k), h: Math.round((box.h - 2) * k) };
  const drag = (r) => [["move", r.x, r.y], ["down"], ["move", r.x + 40, r.y + 40], ["move", r.x + r.w, r.y + r.h], ["up"]];

  // 区域截图
  let began = Date.now();
  assert.equal((await act("region")).status, 200);
  const overlay = await until("选区界面", async () => (await windows("overlay"))[0]);
  console.log("选区界面", Date.now() - began, "ms", overlay);
  assert.notEqual(overlay.visible, false);
  if (os !== "linux") await until("选区界面得到键盘", async () => (await windows("overlay")).some((w) => w.focus));
  // 再按一次不会多出一层
  const layers = (await windows("overlay")).length;
  await act("region");
  assert.equal((await windows("overlay")).length, layers);
  await drive({ window: "overlay", input: drag(region) });
  await shot("overlay", "region");
  // 拖动选区时只重画变化的部分；屏幕上真正显示的要和程序里完整的画面一致。
  if (os !== "linux") {
    const middle = [region.x + region.w / 2, region.y + region.h / 2];
    await drive({ window: "overlay", input: [["move", ...middle], ["down"]] });
    for (const d of [7, 19, 40, 90, 30, 0]) {
      await drive({ window: "overlay", input: [["move", middle[0] + d, middle[1] + d / 2]] });
      await sleep(40);
    }
    await drive({ window: "overlay", input: [["up"]] });
    await sleep(500);
    const real = join(work, "screen.png");
    if (os === "darwin") execFileSync("screencapture", ["-x", "-m", real]);
    else execFileSync("powershell", ["-NoProfile", "-Command", `Add-Type -AssemblyName System.Drawing; $b=New-Object Drawing.Bitmap ${overlay.w},${overlay.h}; [Drawing.Graphics]::FromImage($b).CopyFromScreen(${overlay.x},${overlay.y},0,0,$b.Size); $b.Save('${real}')`]);
    if (shots) writeFileSync(join(shots, `${os}-screen.png`), readFileSync(real));
    const wrong = await page.evaluate(
      async (list) => {
        const [a, b] = await Promise.all(
          list.map(async (b64) => {
            const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
            const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
            g.drawImage(bmp, 0, 0);
            return { w: bmp.width, h: bmp.height, d: g.getImageData(0, 0, bmp.width, bmp.height).data };
          }),
        );
        if (a.w !== b.w || a.h !== b.h) return `${a.w}x${a.h} ${b.w}x${b.h}`;
        let n = 0;
        // 显示器的颜色配置会让数值略有不同。
        for (let i = 0; i < a.d.length; i += 4) if ([0, 1, 2].some((v) => Math.abs(a.d[i + v] - b.d[i + v]) > 50)) n++;
        return n / (a.w * a.h);
      },
      [readFileSync(real), await drive({ window: "overlay", shot: true })].map((b) => b.toString("base64")),
    );
    console.log("屏幕与画面不同的像素", wrong);
    assert.ok(wrong < 0.002, String(wrong));
  }
  await press("overlay", "arrow");
  await drive({ window: "overlay", input: [["move", region.x + region.w - 160 * k, region.y + 200 * k], ["down"], ["move", region.x + region.w - 90 * k, region.y + 150 * k], ["move", region.x + region.w - 40 * k, region.y + 120 * k], ["up"]] });
  await press("overlay", "text");
  await drive({ window: "overlay", input: [["move", region.x + region.w - 200 * k, region.y + 300 * k], ["down"], ["up"], ["text", "这里要改"]] });
  await shot("overlay", "marks");
  await press("overlay", "save");
  const [first] = await until("保存完成", async () => ((await recent()).length === 1 ? recent() : null));
  assert.deepEqual([first.w, first.h], [region.w, region.h]);
  assert.equal((await windows("overlay")).length, 0);
  const file = join(saved, first.name);
  assert.ok(existsSync(file));
  const plain = await decode(page, file);
  if (shots) writeFileSync(join(shots, `${os}-saved.png`), readFileSync(file));
  assert.equal(plain.rows[0].n, 0, "页面顶部在图里");
  assert.ok(plain.rows.length >= 10);
  plain.rows.forEach((r, i) => assert.equal(r.n, i));

  // 长截图
  await until("提示消失", async () => (await windows("notice")).length === 0);
  await act("long");
  await until("选区界面", async () => (await windows("overlay"))[0]);
  await drive({ window: "overlay", input: drag(region) });
  await until("开始长截图", async () => (await windows("long"))[0]?.text.includes("像素高") || (await windows("long"))[0]);
  assert.equal((await windows("overlay")).length, 0);
  await sleep(500);
  let y = 0;
  for (const step of [30, 120, 150, 90, 200, 180, 5, 160, 200, 200, 170, 60, 200]) {
    y += step;
    await page.evaluate((v) => scrollTo(0, v), y);
    await sleep(140);
  }
  await shot("long", "progress");
  // 太快：提示对不上；滚回来以后继续
  await page.evaluate((v) => scrollTo(0, v), y + 3000);
  await until("提示对不上", async () => (await windows("long"))[0].text.includes("对不上"));
  await shot("long", "lost");
  await page.evaluate((v) => scrollTo(0, v), y);
  await until("恢复", async () => !(await windows("long"))[0].text.includes("对不上"));
  for (const step of [150, 200, 140]) {
    y += step;
    await page.evaluate((v) => scrollTo(0, v), y);
    await sleep(140);
  }
  // 再按一次快捷键就是完成
  await act("long");
  const long = await until("长截图窗口", async () => (await windows("page"))[0]);
  console.log("长截图", long.base);
  assert.equal(long.base[0], region.w);
  await press("page", "mosaic");
  await drive({ window: "page", input: [["move", long.w / 2, 200 * k], ["down"], ["move", long.w / 2 + 60 * k, 240 * k], ["move", long.w / 2 + 120 * k, 260 * k], ["up"]] });
  await shot("page", "page");
  await press("page", "save");
  const list = await until("保存长截图", async () => ((await recent()).length === 2 ? recent() : null));
  const all = await decode(page, join(saved, list[0].name));
  const seen = all.rows.map((r) => r.n);
  // 每行恰好一次，从第 0 行到滚动停下时底栏上方的那一行。
  seen.forEach((n, i) => assert.equal(n, i, `第 ${i} 个位置是第 ${n} 行：${seen}`));
  assert.ok(Math.abs(seen.length - Math.floor((y + box.h - 90) / 24)) <= 1, `${seen.length} 行，滚动 ${y}`);
  all.rows.slice(1).forEach((r, i) => assert.ok(Math.abs(r.y - all.rows[i].y - 24 * all.k) <= 1.01, "行距不变"));
  assert.ok(Math.abs(all.bars.top - 50 * all.k) <= 2 && Math.abs(all.bars.foot - 38 * all.k) <= 3, JSON.stringify(all.bars));
  await until("窗口关闭", async () => (await windows("page")).length === 0);

  // 全屏并复制
  await act("full");
  const full = await until("选区界面", async () => (await windows("overlay")).find((w) => w.sel));
  assert.deepEqual(full.sel.slice(2), full.base);
  await press("overlay", "copy");
  await until("界面关闭", async () => (await windows("overlay")).length === 0);
  if (os === "win32") {
    const size = execFileSync("powershell", ["-NoProfile", "-STA", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $i=[System.Windows.Forms.Clipboard]::GetImage(); \"$($i.Width)x$($i.Height)\""], { encoding: "utf8" });
    assert.equal(size.trim(), full.base.join("x"));
  }
  if (os === "darwin") {
    const info = execFileSync("osascript", ["-e", "clipboard info"], { encoding: "utf8" });
    assert.match(info, /TIFF|PNG/);
  }

  // 自己的窗口不入图：选区占满屏幕，长截图的工具条只能放在选区里
  if (os !== "linux") {
    await act("full");
    const whole = await until("选区界面", async () => (await windows("overlay")).find((w) => w.sel));
    await press("overlay", "save");
    await until("保存全屏", async () => (await recent()).length === 3);
    // 这时「已保存」的提示还在，再截一次
    await act("full");
    await until("选区界面", async () => (await windows("overlay")).find((w) => w.sel));
    await press("overlay", "save");
    await until("再存全屏", async () => (await recent()).length === 4);
    await act("long");
    await until("选区界面", async () => (await windows("overlay"))[0]);
    const [w, h] = whole.base;
    await drive({ window: "overlay", input: drag({ x: 1, y: 1, w: w - 2, h: h - 2 }) });
    const card = await until("工具条", async () => (await windows("long"))[0]);
    await sleep(1200);
    await act("long");
    await until("长截图窗口", async () => (await windows("page"))[0]);
    await press("page", "save");
    const [c, b, a] = await until("保存", async () => ((await recent()).length === 5 ? recent() : null));
    const pictures = [a, b, c].map((s) => readFileSync(join(saved, s.name)).toString("base64"));
    // 屏幕右侧（工具条和提示所在的位置）三张应当一样；时钟、光标等小变化不算。
    const changed = await page.evaluate(async (list) => {
      const [a, ...others] = await Promise.all(
        list.map(async (b64) => {
          const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
          const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
          g.drawImage(bmp, 0, 0);
          return { w: bmp.width, h: bmp.height, d: g.getImageData(0, 0, bmp.width, bmp.height).data };
        }),
      );
      return others.map((o) => {
        const shift = Math.round((a.w - o.w) / 2);
        let n = 0;
        for (let y = 0; y < o.h; y++)
          for (let x = 0; x < o.w; x++) {
            const i = (y * o.w + x) * 4;
            const j = ((y + shift) * a.w + x + shift) * 4;
            if ([0, 1, 2].some((v) => Math.abs(a.d[j + v] - o.d[i + v]) > 40)) n++;
          }
        return n;
      });
    }, pictures);
    console.log("自己的窗口", card.x, card.y, card.w, card.h, "变化的像素", changed);
    if (shots) for (const [i, b64] of pictures.entries()) writeFileSync(join(shots, `${os}-own-${i}.png`), Buffer.from(b64, "base64"));
    assert.ok(changed.every((n) => n < (card.w * card.h) / 20), String(changed));
  }

  // 真实的键盘：什么都没选时按 Esc 关闭选区界面。打开前先让浏览器得到键盘；
  // 第二次再把键盘从选区界面抢走，系统不给键盘时就是这样。
  if (os !== "linux") {
    const shell = (text) => execFileSync("powershell", ["-NoProfile", "-Command", text], { encoding: "utf8" });
    const browse = () => {
      if (os === "darwin") return execFileSync("osascript", ["-e", 'tell application "Google Chrome" to activate']);
      shell(`Add-Type -Namespace T -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);'
        $h = (Get-Process chrome | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1).MainWindowHandle
        [T.W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [T.W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
        if (-not [T.W]::SetForegroundWindow($h)) { throw "浏览器没有到前面" }`);
    };
    const escape = () => (os === "win32" ? shell("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{ESC}')") : execFileSync("osascript", ["-e", 'tell application "System Events" to key code 53']));
    const focused = async () => (await windows("overlay")).some((w) => w.focus);
    for (const away of [false, true]) {
      browse();
      await sleep(500);
      await act("region");
      await until("选区界面得到键盘", focused);
      if (away) {
        browse();
        await until("键盘到了浏览器", async () => !(await focused()));
      }
      assert.ok((await windows("overlay")).every((w) => !w.sel));
      escape();
      await until(away ? "键盘在别处时 Esc 关闭" : "Esc 关闭", async () => (await windows("overlay")).length === 0, 5000);
    }
    // 写字时 Esc 只结束写字，再按才取消
    await act("region");
    await until("选区界面得到键盘", focused);
    await drive({ window: "overlay", input: drag(region) });
    await press("overlay", "text");
    await drive({ window: "overlay", input: [["move", region.x + 100 * k, region.y + 100 * k], ["down"], ["up"], ["text", "字"]] });
    escape();
    await until("写完", async () => (await windows("overlay"))[0]?.marks === 1, 5000);
    // 先放下工具，再取消
    escape();
    await until("放下工具", async () => (await windows("overlay"))[0]?.tool === null, 5000);
    escape();
    await until("取消", async () => (await windows("overlay")).length === 0, 5000);
  }

  // 保存目录没有了：不关闭，标注还在，换个目录后可以再存
  await act("region");
  await until("选区界面", async () => (await windows("overlay"))[0]);
  await drive({ window: "overlay", input: drag(region) });
  renameSync(saved, saved + "-没了");
  await press("overlay", "save");
  await sleep(700);
  assert.ok((await windows("overlay")).some((w) => w.sel), "保存失败后截图还在");
  await shot("overlay", "save-failed");
  renameSync(saved + "-没了", saved);
  await press("overlay", "save");
  await until("保存完成", async () => (await recent()).length === (os === "linux" ? 3 : 6));

  // 没有权限时只说明，不进入选区（只有 Linux 的假系统能收回权限）
  if (os === "linux") {
    writeFileSync(join(data, "fake-denied"), "");
    assert.equal((await act("region")).status, 409);
    assert.equal((await windows("overlay")).length, 0);
    await shot("notice", "permission");
    await drive({ window: "notice", act: "permission" });
    assert.equal(readFileSync(join(data, "fake.log"), "utf8"), "permission");
    assert.equal((await local("GET", "state")).body.permitted, false);
  }
  console.log("screenshot system ok");
} catch (e) {
  if (shots) for (const w of ["overlay", "page", "long", "notice"]) await shot(w, "failed-" + w).catch(() => {});
  console.error(await windows().catch(() => "没有响应"));
  throw e;
} finally {
  await browser.close();
  child.kill();
}
