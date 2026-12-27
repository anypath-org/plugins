// 「终端」的界面放进与宿主相同的隔离框架（sandbox="allow-scripts"，同样的内容
// 策略），在 Chromium 中操作；后端是真实的插件程序和本机的 bash。
// 从主仓库根目录运行：node ../plugins/terminal/local.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { names } from "./build.mjs";
import { reader } from "../native.mjs";

const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");

const work = mkdtempSync(join(tmpdir(), "terminal-"));
const data = join(work, "data"),
  place = join(work, "项目"),
  bin = join(work, "bin");
for (const d of [data, place, bin]) mkdirSync(d);
writeFileSync(join(work, ".bash_profile"), "PS1='$ '\n");
// 打开网页时记下地址，不启动真的浏览器。
writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\necho "$1" >> '${work}/pages'\n`, { mode: 0o755 });
// 假的 ssh：记下参数，down 在时连不上，cut 在时退出算断线。真实的 sshd 在程序测试里。
writeFileSync(
  join(bin, "ssh"),
  `#!/bin/bash
echo "$@" >> '${work}/ssh'
case "$*" in *AnyPath-files*)
  # 传文件的连接：在终端里问密码，标准输入输出是数据。
  while :; do
    printf "me@box's password: " > /dev/tty; read -rs p < /dev/tty; echo > /dev/tty
    [ "$p" = s3cret ] && break
    echo 'Permission denied, please try again.' >&2
  done
  echo 'hello from .profile'
  echo 'AnyPath-files '
  cd '${work}/remote' && HOME='${work}/remote' exec /usr/lib/openssh/sftp-server;;
esac
[ -e '${work}/down' ] && { echo 'ssh: connect to host: Connection refused'; exit 255; }
PS1='remote$ ' bash --norc --noprofile
code=$?
[ -e '${work}/cut' ] && exit 255
exit $code
`,
  { mode: 0o755 },
);
mkdirSync(join(work, ".ssh"));
writeFileSync(join(work, ".ssh/id_test"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
writeFileSync(join(work, ".ssh/config"), "Host jump *.lan\n  HostName 10.0.0.9\nHost *\n");
execFileSync("go", ["build", "-o", join(work, "program"), "."], { cwd: join(here, "../terminal-service") });

const token = randomBytes(16).toString("hex");
const child = spawn(join(work, "program"), [], {
  cwd: work,
  env: { PATH: bin + ":" + process.env.PATH, HOME: work, SHELL: "/bin/bash", LANG: "C.UTF-8", HTTP_PROXY: "http://127.0.0.1:7899", HTTPS_PROXY: "http://127.0.0.1:7899", http_proxy: "http://127.0.0.1:7899", https_proxy: "http://127.0.0.1:7899", NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1", ANYPATH_DATA: data, ANYPATH_TOKEN: token, ANYPATH_LISTEN: "127.0.0.1:0" },
  stdio: ["ignore", "pipe", "inherit"],
});
const lines = [];
const address = await new Promise((done) =>
  createInterface({ input: child.stdout }).on("line", (l) => {
    if (lines.push(l) === 1) done(l);
  }),
);
const refused = [];
const local = async (path, init = {}) => {
  const r = await fetch(`http://${address}/local/${path}`, { ...init, headers: { ...init.headers, "X-AnyPath-Token": token } });
  const body = await r.text();
  if (r.status !== 200) refused.push(path + " " + body);
  return { status: r.status, body };
};
async function until(what, f, ms = 8000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 40))) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw Error("等不到：" + what);
  }
}

const read = reader(here);
const { prepare } = await import(join(host, "web/src/platform/web/document.ts"));
const page = (ready, theme) => {
  const bridge = `(() => { let n = 0; const waiting = new Map();
    addEventListener("message", (e) => { waiting.get(e.data.n)?.(e.data.r); });
    window.anypath = {
      ready: Promise.resolve(${JSON.stringify(ready)}),
      theme: ${JSON.stringify(theme ? "dark" : "light")}, onTheme: () => () => {},
      titleBar: (left, right) => (parent.postMessage({ free: [left, right] }, "*"), Promise.resolve(null)),
      pickDirectory: () => Promise.resolve(${JSON.stringify(place)}),
      local: (path, init) => new Promise((done) => { waiting.set(++n, done); parent.postMessage({ n, path, init }, "*"); }),
    }; })()`;
  assert.deepEqual(names, ["index.html", "language.js", "en.js", "vendor.js", "themes.js", "main.js", "settings.js", "files.js", "vendor.css", "style.css"]);
  let html = read("index.html");
  for (const name of names.slice(1))
    html = name.endsWith(".js")
      ? html.replace(`<script src="${name}"></script>`, () => `<script>${read(name)}</script>`)
      : html.replace(`<link rel="stylesheet" href="${name}" />`, () => `<style>${name === "style.css" ? theme || "" : ""}</style><style>${read(name)}</style>`);
  assert(Buffer.byteLength(html) < 512 << 10, "界面太大");
  return prepare(html, bridge);
};
const dark =
  ":root{color-scheme:dark;--anypath-bg:#12171d;--anypath-paper:#1a2129;--anypath-text:#e6ebf0;--anypath-muted:#94a1af;--anypath-line:#2b343e;--anypath-accent:#2fbfa3;--anypath-on-accent:#06231d}";

const browser = await chromium.launch({ executablePath: process.env.CHROME });
let failing;
const shot = (tab, name) => (process.env.SHOTS ? tab.screenshot({ path: join(process.env.SHOTS, name + ".png") }) : null);
try {
  const tab = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  tab.setDefaultTimeout(8000);
  failing = tab;
  const errors = [];
  tab.on("pageerror", (e) => errors.push(e));
  await tab.exposeFunction("toProgram", local);
  await tab.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="border:0;width:100vw;height:100vh"></iframe>');
  await tab.evaluate(() =>
    addEventListener("message", async (e) => {
      if (e.data.free) return (window.free = e.data.free);
      const r = await window.toProgram(e.data.path, e.data.init);
      e.source?.postMessage({ n: e.data.n, r }, "*");
    }),
  );
  // 宿主在加载完后把键盘交给框架。
  const open = async (ready, theme) =>
    tab.locator("iframe").evaluate(
      (f, html) =>
        new Promise((done) => {
          f.onload = () => done(f.focus());
          f.srcdoc = html;
        }),
      await page(ready, theme),
    );
  const v = tab.frameLocator("iframe");
  const button = (name) => v.getByRole("button", { name, exact: true });
  const item = (name) => v.getByRole("menuitem", { name, exact: true });
  const tabsShown = v.getByRole("tab");
  const pane = v.locator(".screen:not([data-away]) .pane");
  const active = v.locator(".screen:not([data-away]) .pane[data-active]");
  const text = async (p = active) => (await p.locator(".xterm-rows > div").allTextContents()).join("\n").replaceAll("\u00a0", " ");
  const sees = (want, p) => until(want, async () => (await text(p)).includes(want));
  const type = async (s) => (await tab.keyboard.type(s), await tab.keyboard.press("Enter"));
  // 像用户那样逐键输入：直接填值会绕过按键处理。
  const write = async (field, value) => {
    await field.click();
    await tab.keyboard.press("Control+a");
    await tab.keyboard.press("Delete");
    await tab.keyboard.type(value);
    assert.equal(await field.inputValue(), value);
  };
  const state = async () => JSON.parse((await local("state")).body);
  const ready = { platform: "linux", local: true };

  // 手机上只说明。
  await open({ platform: "android", local: false });
  await v.getByText("只能在 Windows、macOS 或 Linux 电脑上使用").waitFor();
  assert.equal((await state()).sessions.length, 0);

  // 先是首页，不启动任何终端；焦点在搜索框里，直接按回车打开默认终端。
  await open(ready);
  await button("bash").waitFor();
  await v.getByText("远程服务器").waitFor();
  await button("jump").waitFor();
  await shot(tab, "home-first");
  assert(!(await button("分屏").isVisible()));
  assert.equal((await state()).sessions.length, 0);
  await until("焦点", () => v.locator("#go-text").evaluate((b) => b === document.activeElement));
  await tab.keyboard.press("Enter");
  await sees("$ ");
  assert(!(await v.locator("#home").isVisible()));
  assert(await button("分屏").isVisible());
  // 行列数平时不显示，改变大小时出现一会儿。
  const sized = v.locator(".screen:not([data-away]) .size");
  assert.equal(await sized.isVisible(), false);
  await tab.setViewportSize({ width: 1000, height: 700 });
  await sized.getByText(/^\d+ × \d+$/).waitFor();
  await shot(tab, "size");
  await sized.waitFor({ state: "hidden" });
  await tab.setViewportSize({ width: 1100, height: 700 });
  await type("echo 中文-$((40+2)) && tty | wc -l");
  await sees("中文-42");
  // 尺寸跟着窗口。
  await type("stty size");
  const size = await until("尺寸", async () => (await text()).match(/^(\d+) (\d+)$/m));
  assert(Number(size[1]) > 25 && Number(size[2]) > 100, size[0]);
  await tab.setViewportSize({ width: 800, height: 700 });
  await until("变窄", async () => {
    await type("clear; stty size");
    const m = (await text()).match(/^(\d+) (\d+)$/m);
    return m && Number(m[2]) < Number(size[2]) && Number(m[2]) > 60;
  });
  await tab.setViewportSize({ width: 1100, height: 700 });

  // 飞快打字，不丢不乱。
  const fast = Array.from({ length: 300 }, (_, i) => "abcdefghijklmnopqrstuvwxyz"[(i * 7) % 26]).join("");
  await type(`clear; echo ${fast} > '${work}/fast'`);
  await until("写好", () => existsSync(join(work, "fast")));
  assert.equal(readFileSync(join(work, "fast"), "utf8").trim(), fast);

  // 复制与粘贴。没有选中时 Ctrl+C 是中断。
  await type("clear; echo copy-me");
  await sees("copy-me\n");
  await active.locator(".xterm-rows > div", { hasText: /^copy-me/ }).dblclick({ position: { x: 12, y: 6 }, force: true });
  await tab.keyboard.press("Control+c");
  await tab.keyboard.type("echo got-");
  await tab.keyboard.press("Control+v");
  await tab.keyboard.press("Enter");
  await until("粘贴", async () => /^got-copy(-me)?$/m.test(await text()));
  await type("sleep 100");
  await until("在运行", async () => JSON.parse((await local("busy", { method: "POST", body: JSON.stringify({ id: (await state()).sessions[0].id }) })).body).busy);
  await tab.keyboard.press("Control+c");
  await type("echo stop''ped");
  await sees("stopped");

  // 分屏：在同一目录，拖动，换焦点。
  await type(`cd '${place}'; clear; echo the''re`);
  await sees("there");
  await tab.keyboard.press("Control+Shift+D");
  await until("两格", async () => (await pane.count()) === 2);
  await sees("$ ");
  await type("pwd");
  await sees("项目");
  await tab.keyboard.press("Control+Shift+E");
  await until("三格", async () => (await pane.count()) === 3);
  await sees("$ ");
  await type("echo third");
  await sees("third\n");
  const line = v.getByRole("separator").first();
  const b = await line.boundingBox();
  await tab.mouse.move(b.x, 300);
  await tab.mouse.down();
  await tab.mouse.move(b.x - 200, 300, { steps: 4 });
  await tab.mouse.up();
  assert(Math.abs((await line.boundingBox()).x - (b.x - 200)) < 6);
  await type("echo still''-typing");
  await sees("still-typing");
  await shot(tab, "split");

  // 新标签；没在看的标签响铃有标记。
  await button("新终端").click();
  await item("bash").click();
  await until("两个标签", async () => (await tabsShown.count()) === 2);
  await sees("$ ");
  await type("sleep 0.7; printf '\\a'");
  await tab.keyboard.press("Control+Tab");
  assert.equal(await pane.count(), 3);
  await v.locator(".tab[data-bell]").waitFor();
  await tab.keyboard.press("Control+Tab");
  await v.locator(".tab[data-bell]").waitFor({ state: "detached" });

  // 全屏程序，以及离开页面再回来：布局、内容都在，旧输出里的查询不会再回答一次。
  await type("printf '\\033[c\\033[6n'; sleep 0.3; read -n 100 -t 0.2 x; clear; echo kept-here");
  await sees("kept-here\n");
  const before = await state();
  await new Promise((r) => setTimeout(r, 200));
  await open(ready);
  await sees("kept-here\n");
  assert.equal(await tabsShown.count(), 2);
  await new Promise((r) => setTimeout(r, 300));
  assert.match((await text()).trimEnd(), /kept-here\n\$$/, "多出了输入");
  await tab.keyboard.press("Control+Tab");
  assert.equal(await pane.count(), 3);
  await sees("third\n");
  assert.deepEqual((await state()).sessions.map((s) => s.id).sort(), before.sessions.map((s) => s.id).sort());
  await tab.keyboard.press("Control+Tab");
  await type("seq 1 500 > n; less n");
  await until("less", async () => /^1\n2\n3\n/.test(await text()));
  await open(ready);
  await until("less 重画", async () => /^1\n2\n3\n/.test(await text()));
  await tab.keyboard.type("G");
  await sees("500");
  await tab.keyboard.type("q");
  await sees("n; less n\n$");

  // 大量输出时界面仍能操作。
  await type("seq 1 300000; echo all''done");
  const t0 = Date.now();
  await until("输出完", async () => (await text()).includes("alldone"), 30000);
  console.log("30 万行用时", Date.now() - t0, "ms");

  // 搜索。
  await type("clear; echo needle needle; echo needle");
  await sees("needle needle");
  await tab.keyboard.press("Control+Shift+F");
  await tab.keyboard.type("needle");
  await v.locator("#find-count").getByText(/^\d+\/\d+$/).waitFor();
  await shot(tab, "find");
  await tab.keyboard.type("zzz");
  await v.locator("#find-count").getByText("没有").waitFor();
  await tab.keyboard.press("Escape");

  // 链接要按住 Ctrl。
  await type("clear; echo https://example.org/a?b=1");
  await sees("https://example.org/a?b=1\n");
  const link = active.locator(".xterm-rows > div", { hasText: /^https/ });
  await link.hover({ position: { x: 40, y: 6 }, force: true });
  await tab.waitForTimeout(100);
  await link.click({ position: { x: 40, y: 6 }, force: true });
  await v.getByText("按住 Ctrl 点击才打开链接").waitFor();
  await link.click({ position: { x: 42, y: 6 }, force: true, modifiers: ["Control"] });
  assert.equal((await until("打开网页", () => existsSync(join(work, "pages")) && readFileSync(join(work, "pages"), "utf8"))).trim(), "https://example.org/a?b=1");

  // 右键菜单与改名。
  await active.click({ button: "right", position: { x: 200, y: 200 } });
  await shot(tab, "menu");
  await item("重命名").click();
  await write(v.locator("#ask-input"), "ci 构建");
  await tab.keyboard.press("Enter");
  await v.getByRole("tab", { name: "构建" }).waitFor();

  // 设置与常用命令。
  await button("常用命令").click();
  await item("管理常用命令").click();
  const add = async (name, command, mode, more) => {
    await button("添加命令").click();
    await write(v.locator("#c-name"), name);
    await write(v.getByLabel("命令", { exact: true }), command);
    await v.getByLabel("点选后").selectOption(mode);
    await more?.();
    await button("确定").click();
  };
  await add("状态", "echo ran-$((1+1))", "run");
  await add("", "echo only-typed", "type");
  await add("代理里", 'echo "in $PWD via $HTTPS_PROXY"', "tab", async () => {
    await v.locator("#c-dir-pick").click();
    await v.locator("#c-proxy").check();
  });
  await write(v.getByLabel("字号"), "99");
  await button("保存").click();
  await v.locator("#settings-error").getByText("字号").waitFor();
  await write(v.getByLabel("字号"), "16");
  // 配色：默认跟随 AnyPath；所有配色的文字都看得清。
  assert.equal(await v.locator(".scheme").count(), 11);
  assert(await v.getByRole("radio", { name: "跟随 AnyPath" }).isChecked());
  const dim = await v.locator("body").evaluate(() => {
    const light = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((n, x, i) => n + x * [0.2126, 0.7152, 0.0722][i], 0);
    return Object.keys(schemes).filter((id) => {
      const t = schemeTheme(id);
      if (Object.keys(t).length !== 21 || !Object.values(t).every((c) => /^#[0-9a-f]{6}$/.test(c))) return true;
      const [a, b] = [light(t.background), light(t.foreground)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05) < 4.5;
    });
  });
  assert.deepEqual(dim, []);
  await v.getByText("Dracula").click();
  await shot(tab, "settings");
  await v.locator("#s-theme").scrollIntoViewIfNeeded();
  await shot(tab, "schemes");
  await button("保存").click();
  await v.getByText("已保存").waitFor();
  const settings = (await state()).settings;
  assert.equal(settings.font, 16);
  assert.equal(settings.theme, "dracula");
  const ground = () => active.locator(".xterm-scrollable-element").first().evaluate((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e.closest(".screen")).backgroundColor].join());
  await until("换了配色", async () => (await ground()) === "rgb(40, 42, 54),rgb(40, 42, 54)");
  await shot(tab, "dracula");
  assert.deepEqual(settings.commands.map((c) => c.mode), ["run", "type", "tab"]);
  await button("常用命令").click();
  await item("状态").click();
  await sees("ran-2");
  await button("常用命令").click();
  await item("echo only-typed").click();
  await sees("$ echo only-typed");
  assert(!/^only-typed/m.test(await text()));
  await tab.keyboard.press("Control+c");
  await button("常用命令").click();
  await item("代理里").click();
  await until("代理", async () => (await text()).replaceAll("\n", "").includes(`in ${place} via http://127.0.0.1:7899`));
  assert.match(await v.locator(".tab[data-current]").textContent(), /代理代理里/);

  // 关闭：空闲的直接关，忙的先问；正常退出自动关，出错的留着。
  await button("关闭 · 代理里").click();
  await until("两个标签", async () => (await tabsShown.count()) === 2);
  await type("sleep 100");
  await until("在运行", async () => {
    const id = (await state()).layout.tabs[(await state()).layout.current].active;
    return JSON.parse((await local("busy", { method: "POST", body: JSON.stringify({ id }) })).body).busy;
  });
  await tab.keyboard.press("Control+Shift+W");
  await v.getByText("关闭正在运行命令的终端？").waitFor();
  await v.locator("#ask-no").click();
  assert.equal(await tabsShown.count(), 2);
  await tab.keyboard.press("Control+Shift+W");
  await v.locator("#ask-yes").click();
  await until("一个标签", async () => (await tabsShown.count()) === 1);
  await tab.waitForTimeout(100);
  await type("exit 7");
  await v.getByText("已退出，代码 7").waitFor();
  await button("重新打开").click();
  await v.getByText("已退出，代码 7").waitFor({ state: "detached" });
  assert.equal(await pane.count(), 3);
  await sees("$ ");
  for (const n of [2, 1, 0]) {
    await type("exit 0");
    await until("少一格", async () => (await pane.count()) === n);
    if (n) await sees("$ ");
  }
  await button("bash").waitFor();
  assert.equal((await state()).sessions.length, 0);
  await button("bash").click();
  await sees("$ ");
  // 回首页不影响运行中的终端；离开再回来仍在首页，选标签就回去。
  await type("clear; echo still''-here");
  await sees("still-here");
  await button("首页").click();
  await button("指定目录…").waitFor();
  assert.equal(await pane.count(), 0);
  await until("记下首页", async () => (await state()).layout.current === -1);
  await open(ready);
  await button("指定目录…").waitFor();
  await button("指定目录…").click();
  await sees("$ ");
  await type("pwd");
  await sees("项目");
  await type("exit 0");
  await sees("still-here");
  await button("首页").click();
  await tabsShown.first().click();
  await sees("still-here");

  // 远程连接：添加即连接；断线后按回车在原处重连；关闭要确认。
  const remote = async (name) => (await button("新终端").click(), await item(name).click());
  const calls = () => readFileSync(join(work, "ssh"), "utf8").trim().split("\n");
  await remote("添加服务器…");
  await write(v.getByLabel("服务器", { exact: true }), "-oProxyCommand=x");
  await button("保存并连接").click();
  await v.locator("#host-error").getByText("服务器地址无效").waitFor();
  await write(v.getByLabel("服务器", { exact: true }), "ssh root@10.0.0.1:2222");
  await write(v.locator("#h-name"), "开发机");
  await v.locator("#h-keep").check();
  // 密钥：~/.ssh 里的直接列出；别处的先选文件夹。
  const key = v.getByLabel("密钥");
  const chosen = () => key.evaluate((s) => s.selectedOptions[0].text);
  await key.locator("option", { hasText: "id_test" }).waitFor({ state: "attached" });
  assert.equal(await chosen(), "自动（使用默认密钥，没有就输密码）");
  await key.selectOption("从其他文件夹选择…");
  await v.getByText("这个文件夹里没有找到私钥。").waitFor();
  assert.match(await chosen(), /^自动/);
  writeFileSync(join(place, "old.ppk"), "PuTTY-User-Key-File-3: x\n");
  await key.selectOption("从其他文件夹选择…");
  await v.getByText("old.ppk 是 PuTTY 格式", { exact: false }).waitFor();
  writeFileSync(join(place, "云.pem"), "-----BEGIN RSA PRIVATE KEY-----\n");
  await key.selectOption("从其他文件夹选择…");
  await until("选中", async () => (await chosen()) === join(place, "云.pem"));
  await shot(tab, "host-key");
  await key.selectOption("id_test");
  await shot(tab, "host");
  await tab.keyboard.press("Tab");
  await button("保存并连接").click();
  await v.getByRole("tab", { name: "开发机" }).waitFor();
  await sees("remote$ ");
  assert.match(calls()[0], /-p 2222 -i \S+\/\.ssh\/id_test -- root@10\.0\.0\.1 exec sh -c .*-A -s main;/);
  await tab.keyboard.press("Control+Shift+D");
  await until("两格", async () => (await pane.count()) === 2);
  await sees("remote$ ");
  assert.match(calls()[1], /-A -s main-2;/);
  writeFileSync(join(work, "cut"), "");
  await type("exit");
  await v.getByText("没有连上，或连接已断开").waitFor();
  await shot(tab, "cut");
  rmSync(join(work, "cut"));
  await tab.keyboard.press("Enter");
  await v.getByText("没有连上，或连接已断开").waitFor({ state: "detached" });
  await sees("remote$ ");
  assert.match(calls()[2], /-A -s main-2;/, "回到原来的会话");
  await type("echo back''again");
  await sees("backagain");
  await type("exit 3");
  await until("一格", async () => (await pane.count()) === 1);
  // 保持会话的不用问。
  await button("关闭 · 开发机").click();
  await until("一个标签", async () => (await tabsShown.count()) === 1);
  // 配置里的主机；连不上时说明，菜单里不列通配符。
  await button("新终端").click();
  await v.locator(".menu").getByText("来自 ~/.ssh/config").waitFor();
  assert.equal(await v.getByRole("menuitem", { name: /\*/ }).count(), 0);
  await shot(tab, "remote-menu");
  writeFileSync(join(work, "down"), "");
  await item("jump").click();
  await v.getByText("没有连上，或连接已断开").waitFor();
  await sees("Connection refused");
  rmSync(join(work, "down"));
  await button("重新连接").click();
  await sees("remote$ ");
  assert.match(calls().at(-1), /-- jump$/);
  await button("关闭 · jump").click();
  await v.getByText("断开与服务器的连接？").waitFor();
  await v.locator("#ask-yes").click();
  await until("一个标签", async () => (await tabsShown.count()) === 1);
  // 管理。
  await remote("管理服务器");
  await button("修改 · 开发机").click();
  assert.equal(await v.locator("#h-port").inputValue(), "2222");
  await until("原来的密钥", async () => (await chosen()) === "id_test");
  await write(v.locator("#h-name"), "测试机");
  await button("确定").click();
  await button("添加服务器").click();
  await write(v.getByLabel("服务器", { exact: true }), "me@web");
  await button("确定").click();
  await shot(tab, "hosts");
  await button("保存").click();
  await until("已保存", async () => (await state()).settings.hosts.map((h) => h.name + h.address).join() === "测试机root@10.0.0.1,me@web");
  assert.equal((await state()).settings.commands.length, 3);
  // 首页上的服务器：保存过的和配置里的，点一下就连。
  await button("首页").click();
  await button("me@web").waitFor();
  await shot(tab, "home");
  await button("测试机").click();
  await v.getByRole("tab", { name: "测试机" }).waitFor();
  await sees("remote$ ");
  assert.equal(await v.getByRole("tab", { name: "测试机" }).getAttribute("title"), "测试机\nroot@10.0.0.1:2222\n保持会话 · main");
  await shot(tab, "session");
  // 在宿主的标题栏那一行：让开窗口按钮，空着的一段交给宿主拖动窗口。
  const root = v.locator("html");
  const rect = (s) => v.locator(s).evaluate((e) => ((r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom }))(e.getBoundingClientRect()));
  const inset = (h, l, r) => root.evaluate((e, x) => ["height", "left", "right"].forEach((k, i) => e.style.setProperty("--anypath-title-" + k, x[i] + "px")), [h, l, r]);
  const free = async () => {
    const s = await rect(".space");
    await until("空处", () => tab.evaluate(([l, r]) => window.free?.[0] === Math.ceil(l) && window.free[1] === Math.floor(r), [s.left, s.right]));
    return s;
  };
  await free();
  await inset(56, 0, 138);
  assert((await free()).right <= (await rect("#commands")).left);
  assert.equal((await rect("#settings-open")).right, 1100 - 138 - 8);
  const [bar, tool] = [await rect("#bar"), await rect("#new")];
  assert.deepEqual([bar.top, bar.bottom, Math.round((tool.top + tool.bottom) / 2)], [0, 56, 31]);
  await shot(tab, "title");
  await tab.setViewportSize({ width: 641, height: 700 });
  await inset(56, 60, 138);
  const s = await free();
  assert(s.right - s.left >= 40 && (await rect("#home-open")).left >= 60);
  assert((await rect("#settings-open")).right <= 641 - 138);
  assert((await rect("#tabs")).right - (await rect("#tabs")).left > 90);
  // 再窄就放到窗口按钮下面一行。
  await tab.setViewportSize({ width: 480, height: 700 });
  await until("整行可拖", () => tab.evaluate(() => String(window.free) === "0,480"));
  assert((await rect("#home-open")).top >= 56);
  assert((await rect("#tabs")).right - (await rect("#tabs")).left > 150);
  await shot(tab, "title-narrow");
  await tab.setViewportSize({ width: 800, height: 700 });
  await button("设置").click();
  await until("设置里整行可拖", () => tab.evaluate(() => String(window.free) === "0,800"));
  assert((await rect("#settings-save")).top >= 56);
  await v.locator("#settings").evaluate((e) => (e.scrollTop = 400));
  assert((await rect("#settings-save")).top >= 56);
  await shot(tab, "title-settings");
  await button("‹ 返回").click();
  await tab.setViewportSize({ width: 1100, height: 700 });
  await inset(0, 0, 0);
  await free();
  // 已打开的点了只是过去；要再开一个在「更多」里。
  const connected = calls().length;
  await button("首页").click();
  await v.locator("#home-hosts").getByText("已打开").waitFor();
  await shot(tab, "home-live");
  await button("测试机").click();
  await sees("remote$ ");
  assert.equal(calls().length, connected);
  // 搜索；没保存过的地址直接连接，不进列表。
  await button("首页").click();
  const go = v.locator("#go-text");
  await write(go, "web");
  assert.equal(await button("测试机").isVisible(), false);
  assert(await button("me@web").isVisible());
  await write(go, "no such thing");
  await v.getByText("没有找到。").waitFor();
  assert.equal(await v.getByText("本机终端").isVisible(), false);
  await shot(tab, "home-none");
  // 能对上本机终端时，回车打开它，而不是去连同名的服务器。
  await write(go, "bash");
  await tab.keyboard.press("Enter");
  await until("三个标签", async () => (await tabsShown.count()) === 3);
  assert.equal(calls().length, connected);
  await button("关闭 · bash").last().click();
  await until("两个标签", async () => (await tabsShown.count()) === 2);
  await button("首页").click();
  await write(go, "you@new.example:2022");
  await shot(tab, "home-search");
  await tab.keyboard.press("Enter");
  await v.getByRole("tab", { name: "you@new.example" }).waitFor();
  await sees("remote$ ");
  assert.match(calls().at(-1), /-p 2022 -- you@new\.example$/);
  assert.equal((await state()).settings.hosts.length, 2);
  await button("关闭 · you@new.example").click();
  await v.locator("#ask-yes").click();
  await until("两个标签", async () => (await tabsShown.count()) === 2);
  // 在首页修改和删除。
  await button("首页").click();
  await button("更多 · me@web").click();
  await item("修改…").click();
  await write(v.locator("#h-name"), "web 2");
  await button("保存").click();
  await button("更多 · web 2").click();
  await item("删除").click();
  await v.locator("#ask-yes").click();
  await until("删掉", async () => (await state()).settings.hosts.length === 1);
  await button("web 2").waitFor({ state: "detached" });
  await button("更多 · jump").click();
  await item("保存到列表…").click();
  assert.equal(await v.getByLabel("服务器", { exact: true }).inputValue(), "jump");
  await button("取消").click();
  await button("测试机").click();
  assert.match(calls()[connected - 1], /root@10\.0\.0\.1 exec/);

  // 传文件：只在远程终端里有；密码由 ssh 在小终端里问。
  if (existsSync("/usr/lib/openssh/sftp-server")) {
    const there = join(work, "remote"),
      down = join(work, "下载");
    mkdirSync(join(there, "logs"), { recursive: true });
    mkdirSync(down);
    writeFileSync(join(there, "报告 1.txt"), "报告内容");
    writeFileSync(join(there, "logs/app.log"), "x".repeat(3000));
    await local("settings", { method: "POST", body: JSON.stringify({ settings: { ...(await state()).settings, save: down } }) });
    await button("传文件").click();
    const prompt = v.locator("#f-prompt .xterm-rows");
    await prompt.getByText("password:").waitFor();
    await tab.keyboard.type("wrong");
    await tab.keyboard.press("Enter");
    await prompt.getByText("try again").waitFor();
    await shot(tab, "files-login");
    await tab.keyboard.type("s3cret");
    await tab.keyboard.press("Enter");
    const got = (name) => button("下载 " + name);
    await got("报告 1.txt").waitFor();
    assert.equal(await v.locator("#f-path").inputValue(), there);
    assert.equal(await v.locator("#f-list li").first().innerText(), "logs");
    await got("报告 1.txt").click();
    await v.locator('#t-list [data-state="done"]').waitFor();
    assert.equal(readFileSync(join(down, "报告 1.txt"), "utf8"), "报告内容");
    await button("logs").click();
    await got("app.log").waitFor();
    // 上传：选文件，超过一段的大小；上传后出现在列表里。
    const big = randomBytes((5 << 20) + 7);
    writeFileSync(join(work, "big.bin"), big);
    await v.locator("#f-input").setInputFiles(join(work, "big.bin"));
    await got("big.bin").waitFor();
    assert(readFileSync(join(there, "logs/big.bin")).equals(big));
    await shot(tab, "files");
    // 同名的要先问。
    writeFileSync(join(work, "app.log"), "new");
    await v.locator("#f-input").setInputFiles(join(work, "app.log"));
    await v.getByText("替换「app.log」？").waitFor();
    await v.locator("#ask-no").click();
    assert.equal(readFileSync(join(there, "logs/app.log"), "utf8").length, 3000);
    await v.locator("#f-input").setInputFiles(join(work, "app.log"));
    await v.locator("#ask-yes").click();
    await until("替换", () => readFileSync(join(there, "logs/app.log"), "utf8") === "new");
    // 相对路径、上一级、不存在的路径。
    await button("上一级").click();
    await got("报告 1.txt").waitFor();
    await write(v.locator("#f-path"), "nope");
    await tab.keyboard.press("Enter");
    await v.getByText("服务器上没有").waitFor();
    await tab.keyboard.press("Escape");
    await until("关掉文件窗口", async () => !(await v.locator("#files").isVisible()));
    await v.locator("#transfers").waitFor();
    await shot(tab, "transfers");
    // 终端里选中文件名，右键下载；已经登录过，不再问密码。
    await type("clear; echo logs/app.log");
    await until("输出", async () => (await text()).startsWith("logs/app.log"));
    await active.dblclick({ position: { x: 40, y: 20 } });
    await active.click({ button: "right", position: { x: 60, y: 20 } });
    await v.getByRole("menuitem", { name: /^下载「.*app\.log」$/ }).click();
    await until("下载好", () => existsSync(join(down, "app.log")));
    assert.equal(readFileSync(join(down, "app.log"), "utf8"), "new");
    await tab.keyboard.press("Escape");
    // 拖进终端：先显示要传到哪里，确认后才传。
    const drop = (type) =>
      v.locator("#stage").evaluate((e, type) => {
        const d = new DataTransfer();
        d.items.add(new File(["dropped"], "dropped.txt"));
        e.dispatchEvent(new DragEvent(type, { dataTransfer: d, bubbles: true, cancelable: true }));
      }, type);
    await drop("dragover");
    await v.getByText("松开后上传到服务器").waitFor();
    await shot(tab, "drop");
    await drop("drop");
    await v.getByText("把「dropped.txt」上传到这个文件夹？").waitFor();
    await shot(tab, "drop-where");
    assert(!existsSync(join(there, "dropped.txt")));
    await button("上传到这里").click();
    await got("dropped.txt").waitFor();
    assert.equal(readFileSync(join(there, "dropped.txt"), "utf8"), "dropped");
    await tab.setViewportSize({ width: 380, height: 700 });
    await shot(tab, "files-narrow");
    await tab.setViewportSize({ width: 1100, height: 700 });
    await button("关闭文件窗口").click();
    await button("清除已完成").click();
    await v.locator("#transfers").waitFor({ state: "hidden" });
    assert.equal(calls().filter((c) => c.includes("AnyPath-files")).length, 1);
  }
  await tabsShown.first().click();
  assert(!(await button("传文件").isVisible()));
  await button("关闭 · 测试机").click();
  await until("一个标签", async () => (await tabsShown.count()) === 1);

  // 深色、窄窗口。
  await open(ready, dark);
  await sees("$ ");
  await type("clear; for i in 1 2 3 4 5 6 7; do printf \"\\033[3${i}m颜色$i \\033[9${i}m亮$i\\033[0m \"; done; echo");
  await sees("颜色7");
  // 离开再回来还是选定的配色。
  assert.match(await ground(), /^rgb\(40, 42, 54\)/);
  await local("settings", { method: "POST", body: JSON.stringify({ settings: { ...(await state()).settings, theme: "" } }) });
  await open(ready, dark);
  await sees("颜色7");
  await until("跟随 AnyPath", async () => (await ground()) === "rgb(18, 23, 29),rgb(18, 23, 29)");
  await shot(tab, "dark");
  await button("首页").click();
  await shot(tab, "home-dark");
  await tab.setViewportSize({ width: 380, height: 700 });
  await shot(tab, "home-narrow");
  await tabsShown.first().click();
  await until("不横向溢出", () => v.locator("body").evaluate((e) => e.ownerDocument.documentElement.scrollWidth <= 380));
  await button("常用命令").click();
  await shot(tab, "narrow");
  await tab.keyboard.press("Escape");
  await button("设置").click();
  await shot(tab, "narrow-settings");
  await english(tab, "terminal");
  assert.deepEqual(errors, []);
  console.log("终端界面测试通过");
} catch (e) {
  if (failing) await shot(failing, "failed");
  console.log("被拒绝的请求：", refused);
  throw e;
} finally {
  await browser.close();
  child.kill("SIGINT");
}
const code = await new Promise((done) => (child.exitCode === null ? child.on("exit", done) : done(child.exitCode)));
assert.equal(code, 0, "停止插件时要自己结束");
