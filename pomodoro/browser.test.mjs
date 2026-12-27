// 番茄钟在模拟宿主中按规范场景走一遍：几个实例共享一份同步数据，
// 电脑上有后台实例。从主仓库根目录运行：
//   node ../plugins/pomodoro/browser.test.mjs
// SHOTS=<目录> 时保存浅色、深色和 360 宽的截图。
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pack as bundle } from "../web.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const out = join(mkdtempSync(join(tmpdir(), "pomodoro-")), "plugin.json");
bundle("pomodoro", out);
const manifest = JSON.parse(readFileSync(out, "utf8"));
const MIN = 60000;

// 模拟空间：一份同步数据，带版本号；time 为服务器时间。
const space = { value: "", revision: 0, offset: 0, pages: new Set() };
const serverTime = () => Date.now() + space.offset;
function push(except) {
  const d = { value: space.value, revision: space.revision, time: serverTime() };
  for (const p of space.pages)
    if (p !== except) void p.evaluate((d) => window.__change(d), d).catch(() => {});
}

const browser = await chromium.launch({ executablePath: process.env.CHROME });
// 一个插件实例。platform、background、device 即 anypath.ready 的结果；
// skew 为本机时钟相对服务器的偏差。
async function instance({ platform, background = false, device, skew = 0, width = 420, language = "zh" }) {
  const page = await browser.newPage({ viewport: { width, height: 860 } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => {
    throw e;
  });
  const state = { offline: false, delay: 0 };
  await page.exposeFunction("__get", async () => {
    // 读得慢时两台设备都基于同一个旧状态操作。
    if (state.delay) await new Promise((r) => setTimeout(r, state.delay));
    if (state.offline) return { offline: true };
    return { value: space.value, revision: space.revision, time: serverTime() };
  });
  await page.exposeFunction("__set", (value, revision) => {
    if (state.offline) return { error: "无法连接空间，未能同步" };
    if (revision !== space.revision)
      return { ok: false, value: space.value, revision: space.revision, time: serverTime() };
    space.value = value;
    space.revision++;
    (space.log ??= []).push(JSON.parse(value).timer.status + "@" + space.revision);
    push(page);
    return { ok: true, revision: space.revision, time: serverTime() };
  });
  await page.addInitScript(
    ({ info, skew, language }) => {
      // 本机时钟偏差。
      const real = Date.now;
      Date.now = () => real() + skew;
      // 宿主把读到的内容缓存在本机，离线时返回它（重新打开也在）。
      let cache = JSON.parse(sessionStorage.getItem("cache") || "null");
      const keep = (d) => {
        cache = d;
        sessionStorage.setItem("cache", JSON.stringify(d));
      };
      const changes = [];
      const hotkeys = [];
      window.notes = [];
      window.cancelled = [];
      window.__change = (d) => {
        keep(d);
        for (const fn of changes) fn(d);
      };
      window.__hotkey = (a) => hotkeys.forEach((fn) => fn(a));
      const notify = async (n) => {
        if (info.platform === "android") throw Error("系统通知只在电脑上可用");
        window.notes.push({ ...n });
        return null;
      };
      notify.cancel = async (id) => {
        window.cancelled.push(id ?? "default");
        window.notes = window.notes.filter((n) => (n.id ?? "default") !== id);
        return null;
      };
      window.anypath = {
        apiVersion: 1,
        language,
        ready: Promise.resolve(info),
        theme: "light",
        onTheme() {},
        sync: {
          async get() {
            const d = await window.__get();
            if (d.offline) {
              if (!cache) throw Error("无法连接空间，未能同步");
              return { ...cache, offline: true };
            }
            keep(d);
            return d;
          },
          async set(value, revision) {
            const r = await window.__set(value, revision);
            if (r.error) throw Error(r.error);
            if (r.ok) keep({ value, revision: r.revision, time: r.time });
            else keep({ value: r.value, revision: r.revision, time: r.time });
            return r;
          },
          onChange(fn) {
            changes.push(fn);
          },
        },
        notify,
        onHotkey(fn) {
          hotkeys.push(fn);
        },
      };
    },
    { info: { platform, background, device, mesh: false }, skew, language },
  );
  await page.route("http://plugin.test/", (r) =>
    r.fulfill({ contentType: "text/html", body: manifest.html }),
  );
  await page.goto("http://plugin.test/");
  space.pages.add(page);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const time = () => page.locator("#time").textContent();
  const seconds = async () => {
    const [m, s] = (await time()).split(":").map(Number);
    return m * 60 + s;
  };
  const notes = () => page.evaluate(() => window.notes);
  return { page, state, button, time, seconds, notes };
}

try {
  // 电脑 A（页面 + 后台）、电脑 B（时钟快 2 分钟）、手机
  const aPage = await instance({ platform: "macos", device: "A" });
  const aBack = await instance({ platform: "macos", device: "A", background: true });
  const b = await instance({ platform: "windows", device: "B", skew: 2 * MIN });
  const phone = await instance({ platform: "android", device: "P", width: 360 });

  // 一端开始，另一端显示相同的剩余时间（B 的时钟快 2 分钟也一致）
  await aPage.page.getByText("等待开始", { exact: true }).waitFor();
  await aPage.button("开始专注").click();
  await b.page.getByText("计时中", { exact: true }).waitFor();
  await phone.page.getByText("计时中", { exact: true }).waitFor();
  assert.ok(Math.abs((await aPage.seconds()) - (await b.seconds())) <= 1);
  assert.ok(Math.abs((await aPage.seconds()) - (await phone.seconds())) <= 1);
  assert.ok((await b.seconds()) > 24 * 60, "B 没有因为时钟快而少算 2 分钟");
  await aPage.page.getByText("将在 macOS 上提醒", { exact: true }).waitFor();
  // 最后操作的是 A：A 的后台实例预约结束提醒，B 不预约
  await aBack.page.waitForFunction(() => window.notes.some((n) => n.id === "end-0"));
  const end = (await aBack.notes()).find((n) => n.id === "end-0");
  assert.equal(end.title, "专注结束");
  assert.equal(end.body, "休息 5 分钟");
  assert.ok(Math.abs(end.at - (Date.now() + 25 * MIN)) < 5000);
  assert.deepEqual(await b.notes(), []);

  // 两台设备同时暂停：只生效一次
  aPage.state.delay = b.state.delay = 200;
  const press = (x) => x.page.evaluate(() => document.getElementById("main").click());
  assert.equal(await aPage.button("暂停").count(), 1);
  assert.equal(await b.button("暂停").count(), 1);
  await Promise.all([press(aPage), press(b)]);
  await aPage.page.locator("#state", { hasText: "已暂停" }).waitFor();
  await b.page.locator("#state", { hasText: "已暂停" }).waitFor();
  await b.page.waitForTimeout(500);
  aPage.state.delay = b.state.delay = 0;
  assert.deepEqual(space.log, ["running@1", "paused@2"], "后到的暂停没有再写入");
  const hints = [await aPage.page.locator("#hint").textContent(), await b.page.locator("#hint").textContent()];
  assert.deepEqual(hints.sort(), ["", "计时已被其他设备改变"], "后到的一方得知已被改变");
  // 暂停时不预约提醒，已预约的取消
  await aBack.page.waitForFunction(() => !window.notes.some((n) => n.id === "end-0"));

  // 换设备：B 继续后提醒归 B（B 没有后台实例，所以只有界面提示）；A 的预约已取消
  await b.button("继续").click();
  await aPage.page.getByText("将在 Windows 上提醒", { exact: true }).waitFor();
  await aBack.page.waitForTimeout(300);
  assert.ok(!(await aBack.notes()).some((n) => n.id === "end-0"));

  // 快捷键在后台实例中暂停，并显示结果通知
  await aBack.page.evaluate(() => window.__hotkey("toggle"));
  await aBack.page.waitForFunction(() => window.notes.some((n) => n.title === "已暂停专注"));
  assert.match((await aBack.notes()).find((n) => n.title === "已暂停专注").body, /^剩余 \d\d:\d\d$/);
  await aPage.page.locator("#state", { hasText: "已暂停" }).waitFor();
  // 再按一次继续，提醒回到 A
  await aBack.page.evaluate(() => window.__hotkey("toggle"));
  await aBack.page.waitForFunction(() => window.notes.some((n) => n.title === "继续专注"));
  await aBack.page.waitForFunction(() => window.notes.some((n) => n.id === "end-0"));
  // 跳过：专注不计数，进入短休等待
  await aBack.page.evaluate(() => window.__hotkey("skip"));
  await aBack.page.waitForFunction(() => window.notes.some((n) => n.title === "已跳过"));
  await aPage.page.getByText("专注已完成", { exact: true }).waitFor();
  assert.equal(await aPage.page.locator("#today").textContent(), "0");
  await aPage.page.getByRole("button", { name: "开始短休" }).waitFor();

  // 手机上操作：显示不会提醒，电脑都不预约
  await phone.button("开始短休").click();
  await aPage.page.getByText("不会提醒", { exact: true }).waitFor();
  await aBack.page.waitForFunction(() => !window.notes.some((n) => n.id === "end-0"));

  // 无人在线时到点的专注，之后打开时计入一次
  const t = serverTime();
  space.value = JSON.stringify({
    ...JSON.parse(space.value),
    timer: {
      status: "running",
      phase: "focus",
      round: 0,
      endsAt: t - MIN,
      remaining: 0,
      by: "B",
      byPlatform: "windows",
    },
  });
  space.revision++;
  push();
  await aPage.page.locator("#today").getByText("1").waitFor();
  await aPage.page.getByText("专注已完成", { exact: true }).waitFor();
  await aPage.button("开始短休").click();
  assert.equal(Object.values(JSON.parse(space.value).done)[0], 1);
  await aPage.page.waitForTimeout(200);
  await aPage.button("暂停").click();
  await aPage.page.waitForTimeout(200);
  assert.equal(Object.values(JSON.parse(space.value).done)[0], 1, "只计一次");

  // 设置：自动开始，其他设备看到新设置
  await aPage.page.getByText("设置", { exact: true }).click();
  await aPage.page.locator("#focus").fill("30");
  await aPage.page.locator("#auto").check();
  await aPage.button("保存设置").click();
  await aPage.page.getByText("已保存", { exact: true }).waitFor();
  assert.equal(JSON.parse(space.value).settings.focus, 30);
  assert.equal(JSON.parse(space.value).settings.auto, true);
  await b.button("重置").click();
  await b.page.getByText("等待开始", { exact: true }).waitFor();
  await b.page.getByRole("button", { name: "开始专注" }).waitFor();
  assert.equal(await b.time(), "30:00");

  // 离线：显示上次的计时，按钮不可用；快捷键提示无法连接
  aPage.state.offline = true;
  aBack.state.offline = true;
  await aPage.page.reload();
  await aPage.page.getByText("离线 · 显示上次同步的计时").waitFor();
  assert.equal(await aPage.time(), "30:00", "上次同步的计时");
  assert.ok(await aPage.button("开始专注").isDisabled());
  await aBack.page.evaluate(() => window.__hotkey("toggle"));
  await aBack.page.waitForFunction(() =>
    window.notes.some((n) => n.body === "无法连接空间，计时未改变"),
  );
  assert.equal(JSON.parse(space.value).timer.status, "idle", "计时不变");
  aPage.state.offline = false;
  aBack.state.offline = false;

  // 窄屏没有横向滚动；浅色和深色截图
  await phone.page.getByText("设置", { exact: true }).click();
  const overflow = await phone.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.equal(overflow, 0, "360 宽没有横向滚动");
  if (process.env.SHOTS) {
    await b.button("开始专注").click();
    await phone.page.getByText("计时中", { exact: true }).waitFor();
    await phone.page.screenshot({ path: join(process.env.SHOTS, "pomodoro-360.png"), fullPage: true });
    await aPage.page.reload();
    await aPage.page.getByText("计时中", { exact: true }).waitFor();
    await aPage.page.screenshot({ path: join(process.env.SHOTS, "pomodoro-light.png"), fullPage: true });
    await aPage.page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await aPage.page.emulateMedia({ colorScheme: "dark" });
    await aPage.page.evaluate(() => (document.body.style.background = "#101419"));
    await aPage.page.screenshot({ path: join(process.env.SHOTS, "pomodoro-dark.png"), fullPage: true });
  }
  const en = await instance({ platform: "windows", device: "E", language: "en" });
  await english(en.page, "pomodoro", { view: en.page.locator("body"), load: () => en.page.reload() });
  console.log("pomodoro browser ok");
} finally {
  await browser.close();
}
