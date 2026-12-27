// 界面测试的最后一步：把同一个页面换成英文，逐个点开看得见的按钮，检查有没有漏译的
// 文字和横向溢出。SHOTS=<目录> 时每个新画面存一张 english-*.png，TEXTS=1 时列出
// 仍含中文的文字（设备名、文件名等测试数据本来就是中文，由人判断）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import "./language.js";

const here = dirname(fileURLToPath(import.meta.url));
const tables = { drives: ["files", "drives"] };
function keys(plugin) {
  const all = {};
  for (const name of tables[plugin] ?? [plugin]) new Function("speak", readFileSync(join(here, name, "en.js"), "utf8"))((t) => Object.assign(all, t));
  return all;
}

// 在页面里运行：看得见的文字、提示和溢出。
const look = () => {
  const seen = (n) => n.checkVisibility({ visibilityProperty: true });
  const texts = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const p = walk.currentNode.parentElement;
    if (p && !/^(SCRIPT|STYLE|TEMPLATE)$/.test(p.tagName) && walk.currentNode.data.trim() && seen(p)) texts.push(walk.currentNode.data.trim().replace(/\s+/g, " "));
  }
  const buttons = [];
  for (const n of document.querySelectorAll("[title],[aria-label],[placeholder],button,[role=tab],summary")) {
    if (!seen(n)) continue;
    for (const k of ["title", "aria-label", "placeholder"]) if (n.getAttribute(k)) texts.push(n.getAttribute(k));
    if (/^(BUTTON|SUMMARY)$/.test(n.tagName) && !n.disabled) buttons.push((n.getAttribute("aria-label") || n.innerText || n.title).trim().replace(/\s+/g, " "));
  }
  const wide = document.documentElement.scrollWidth > document.documentElement.clientWidth;
  return { texts, buttons, wide };
};
const press = (_, label) => {
  for (const n of document.querySelectorAll("button,summary"))
    if (!n.disabled && n.checkVisibility({ visibilityProperty: true }) && (n.getAttribute("aria-label") || n.innerText || n.title).trim().replace(/\s+/g, " ") === label) return n.click(), true;
  return false;
};

// data 是碰巧和界面文字相同的测试数据。
// load 重新打开英文界面；默认改写隔离框架里的页面，去掉按摘要放行脚本的内容策略。
export async function english(tab, plugin, { view = tab.frameLocator("iframe").locator("body"), load, first = [], skip = [], width = 1100, data = [], time = 16000 } = {}) {
  const words = keys(plugin);
  const pause = (ms) => tab.waitForTimeout(ms);
  if (!load) {
    const frame = tab.locator("iframe");
    const html = (await frame.evaluate((f) => f.srcdoc)).replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "").replace("window.anypath = {", 'window.anypath = { language: "en",');
    assert.match(html, /language: "en"/);
    load = () => frame.evaluate((f, text) => (f.srcdoc = text), html);
  }
  const problems = new Set(),
    chinese = new Set(),
    shown = new Set(),
    done = new Set(skip.map((l) => l.split(" · ")[0]));
  let shots = 0;
  const inspect = async (path) => {
    const now = await view.evaluate(look);
    let fresh = 0;
    for (const t of now.texts) {
      if (!shown.has(t)) (shown.add(t), fresh++);
      if (!/[\u4e00-\u9fff]/.test(t)) continue;
      chinese.add(t);
      if (!data.includes(t) && (words[t] || said(t) !== t)) problems.add("没有翻译：" + t);
    }
    if (now.wide) problems.add("横向溢出：" + path.join(" › "));
    if (fresh > 2 && process.env.SHOTS) await tab.screenshot({ path: join(process.env.SHOTS, `english-${String(++shots).padStart(2, "0")}.png`) });
    return now.buttons;
  };
  await tab.setViewportSize({ width, height: 800 });
  const end = Date.now() + time;
  const queue = [first];
  while (queue.length && Date.now() < end) {
    const path = queue.shift();
    await load();
    await pause(500);
    let ok = true;
    for (const label of path) {
      ok &&= await view.evaluate(press, label);
      await pause(250);
    }
    if (!ok) continue;
    for (const label of await inspect(path)) {
      // 「选择 · 某某」这类按钮各行都有，点一个就够。
      const kind = label.split(" · ")[0];
      if (kind && !done.has(kind)) (done.add(kind), queue.push([...path, label]));
    }
  }
  // 窄窗口
  await tab.setViewportSize({ width: 380, height: 760 });
  await load();
  await pause(500);
  for (const label of first) (await view.evaluate(press, label), await pause(250));
  await inspect(["窄窗口"]);
  if (process.env.SHOTS) await tab.screenshot({ path: join(process.env.SHOTS, "narrow-english.png") });
  if (process.env.TEXTS) console.log(plugin, "仍含中文：", [...chinese]);
  assert.deepEqual([...problems], []);
}
