// 在 AnyPath 宿主里按规范场景走一遍。从主仓库根目录运行，需先构建 web/dist：
//   node ../plugins/currency/browser.test.mjs
import assert from "node:assert/strict";
import { english } from "../english.mjs";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pack as bundle } from "../web.mjs";
import { pathToFileURL } from "node:url";
// The confirm button names what happens: 安装, 升级到 x, 重新安装 or 降级到 x.
const confirmInstall = /^(安装|重新安装|[升降]级到 \S+)$/;
const host = resolve(process.env.ANYPATH || process.cwd());
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { pack } = await import(
  pathToFileURL(join(host, "packages/sdk-js/sign.mjs"))
);
const { serveSpace, browserSlot } = await import(
  pathToFileURL(join(host, "web/test-space.mjs"))
);
const out = join(mkdtempSync(join(tmpdir(), "currency-")), "plugin.json");
bundle("currency", out);
// 官方命名空间只接受官方密钥，测试换一个标识用临时密钥签名。
const manifest = {
  ...JSON.parse(readFileSync(out, "utf8")),
  id: "org.example.currency",
};
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const live = !!process.env.LIVE;
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const p = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 820 } });
  p.setDefaultTimeout(6000);
  let online = true,
    calls = 0;
  const other = [];
  const quote = {
    date: "2026-12-14",
    base: "USD",
    rates: { USD: 1, CNY: 7, EUR: 0.9, JPY: 150, HKD: 7.8, THB: 35, GBP: 0.8 },
  };
  await p.route("**/*", (r) => {
    const url = new URL(r.request().url());
    if (url.href === "https://anypath.org/data/rates.json") {
      calls++;
      if (live) return r.continue();
      return online
        ? r.fulfill({
            json: quote,
            headers: { "access-control-allow-origin": "*" },
          })
        : r.abort();
    }
    other.push(url.href);
    return r.abort();
  });
  // 插件装在一个已登录的自建空间里；空间的其他接口一律失败。
  await serveSpace(p, "https://tool.local", { dist: join(host, "web/dist"), api: [] });
  await p.goto("https://tool.local/");
  const click = (name) =>
    p.getByRole("button", { name, exact: true }).first().click();
  await click("打开导航").catch(() => {});
  await click("插件中心");
  await p.getByLabel("导入插件").setInputFiles({
    name: "plugin.json",
    mimeType: "application/json",
    // PACKAGE=<签名包> 时验证正式签名包，否则用临时密钥。
    buffer: process.env.PACKAGE
      ? readFileSync(process.env.PACKAGE)
      : Buffer.from(JSON.stringify(pack(manifest, key))),
  });
  await click(confirmInstall);
  const open = async () => {
    await click("打开导航").catch(() => {});
    await click(manifest.name);
  };
  await open();
  const view = p.frameLocator("iframe.web-view");
  const field = (name) => view.getByLabel(name + " 金额");
  const card = (name) => view.locator(".card", { has: field(name) });
  const value = (name) => field(name).inputValue();
  // 像用户一样逐键输入：全选后键入，不用 fill 直接改值。
  const type = async (name, text) => {
    await field(name).click();
    await field(name).press("ControlOrMeta+a");
    await field(name).pressSequentially(text);
  };
  const isBase = async (name) =>
    (await card(name).getAttribute("class")).includes("base");

  if (live) {
    // LIVE=1：只确认线上汇率地址能在宿主里读到。
    await view.getByText(/汇率日期 20\d\d-\d\d-\d\d/).waitFor();
    const usd = Number(await value("美元 USD"));
    assert(usd > 5 && usd < 30, String(usd));
    console.log("currency live ok", await view.locator("#time").textContent(), usd);
    process.exit(0);
  }

  // 输入金额：基准人民币 100，其他卡片随输入换算，无需点按钮。
  await view.getByText("汇率日期 2026-12-14").waitFor();
  assert.equal(await value("人民币 CNY"), "100");
  assert(await isBase("人民币 CNY"));
  // 卡片显示国旗，图片在宿主的内容策略下能加载。
  const flag = card("人民币 CNY").locator(".symbol img");
  await flag.waitFor();
  assert((await flag.evaluate((i) => i.complete && i.naturalWidth)) > 0);
  // 只有顶部一个“添加币种”入口。
  assert.equal(await view.getByRole("button", { name: /添加币种/ }).count(), 1);
  assert.equal(await value("美元 USD"), "14.29");
  assert.equal(await value("日元 JPY"), "2,142.86");
  await type("人民币 CNY", "700");
  assert.equal(await value("美元 USD"), "100.00");
  await type("人民币 CNY", "abc");
  await view.getByText("请输入数字").waitFor();
  await type("人民币 CNY", "700");

  // 切换基准：点美元卡片，美元成为基准，其余按美元重新换算。
  await card("美元 USD").click();
  assert(await isBase("美元 USD"));
  assert(!(await isBase("人民币 CNY")));
  assert.equal(await value("美元 USD"), "100");
  await type("美元 USD", "700");
  assert.equal(await value("人民币 CNY"), "4,900.00");
  assert.equal(await value("欧元 EUR"), "630.00");
  await view.getByText("1 USD = 7.00 CNY").waitFor();

  // 搜索并添加：搜“泰”点泰铢。
  await view.locator("#add").click();
  await view.getByRole("dialog").waitFor();
  // 搜索框同样逐键输入。
  await view.getByLabel("搜索币种").pressSequentially("thb");
  assert.equal(await view.locator("#results li").count(), 1);
  await view.getByLabel("搜索币种").fill("泰");
  assert.equal(await view.locator("#results li").count(), 1);
  await view.getByRole("button", { name: "添加 泰铢 THB" }).click();
  // 汇率数据里没有的币种不出现在可选列表。
  await view.getByLabel("搜索币种").fill("韩");
  await view.getByText("没有匹配的币种").waitFor();
  await view.getByLabel("搜索币种").press("Escape");
  assert.equal(await view.getByRole("dialog").isVisible(), false);
  assert.equal(await value("泰铢 THB"), "24,500.00");
  await card("日元 JPY").hover();
  await view.getByRole("button", { name: "移除 日元" }).click();
  assert.equal(await field("日元 JPY").count(), 0);
  // 移除基准币种时，基准换成列表第一项，金额按汇率换算。
  await card("美元 USD").hover();
  await view.getByRole("button", { name: "移除 美元" }).click();
  assert(await isBase("人民币 CNY"));
  assert.equal(await value("人民币 CNY"), "4900");
  await view.locator("#add").click();
  await view.getByRole("button", { name: "添加 美元 USD" }).click();
  await view.getByRole("button", { name: "完成" }).click();
  await field("美元 USD").click();
  await type("美元 USD", "700");
  await p.waitForFunction((slot) => {
    const plugin = JSON.parse(localStorage.getItem(slot))
      .plugins[0];
    const saved = plugin.data && JSON.parse(plugin.data);
    return (
      saved && saved.list.join() === "CNY,EUR,HKD,THB,USD" && saved.amount === "700"
    );
  }, browserSlot);

  // 重新打开：列表、基准和金额不变；汇率还新，不再请求。
  const before = calls;
  await p.reload();
  await open();
  await view.getByText("汇率日期 2026-12-14").waitFor();
  assert(await isBase("美元 USD"));
  assert.equal(await value("美元 USD"), "700");
  assert.equal(await value("泰铢 THB"), "24,500.00");
  assert.equal(await field("日元 JPY").count(), 0);
  assert.equal(calls, before);

  // 来回切换基准不累积舍入误差。
  await field("人民币 CNY").click();
  await field("美元 USD").click();
  await field("人民币 CNY").click();
  assert.equal(await value("人民币 CNY"), "4900");
  await field("美元 USD").click();
  assert.equal(await value("美元 USD"), "700");

  // 复制金额：不带千分位，无需宿主确认。
  await p.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: "https://tool.local",
  });
  await view.getByRole("button", { name: "复制泰铢金额" }).click();
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), "24500");
  await view.getByRole("button", { name: "已复制" }).waitFor();
  assert.equal(await p.getByRole("dialog").count(), 0);
  assert(await isBase("美元 USD"), "copying does not switch the base");

  // 拖动排序：按住卡片标题区拖到另一张卡片上；握柄可用方向键移动。
  const order = () =>
    view.locator(".card").evaluateAll((cs) => cs.map((c) => c.dataset.code).join());
  assert.equal(await order(), "CNY,EUR,HKD,THB,USD");
  // 宽屏三列，所有卡片都在可见区域内。
  await p.setViewportSize({ width: 1280, height: 800 });
  await p.waitForTimeout(200);
  const from = await card("美元 USD").locator(".who").boundingBox();
  const to = await card("人民币 CNY").boundingBox();
  await p.mouse.move(from.x + 10, from.y + 5);
  await p.mouse.down();
  await p.mouse.move(from.x + 30, from.y + 20, { steps: 3 });
  await p.mouse.move(to.x + to.width / 3, to.y + to.height / 2, { steps: 8 });
  await p.mouse.up();
  assert.equal(await order(), "USD,CNY,EUR,HKD,THB");
  assert(await isBase("美元 USD"), "a drag is not a click");
  await card("泰铢 THB").hover();
  await view.getByRole("button", { name: "拖动排序 泰铢" }).focus();
  await p.keyboard.press("ArrowLeft");
  await p.keyboard.press("ArrowLeft");
  assert.equal(await order(), "USD,CNY,THB,EUR,HKD");
  await p.waitForFunction((slot) => {
    const plugin = JSON.parse(localStorage.getItem(slot))
      .plugins[0];
    return JSON.parse(plugin.data).list.join() === "USD,CNY,THB,EUR,HKD";
  }, browserSlot);
  await p.reload();
  await open();
  await view.getByText("汇率日期 2026-12-14").waitFor();
  assert.equal(await order(), "USD,CNY,THB,EUR,HKD");

  // 断网：用上次的汇率换算并提示。
  online = false;
  await view.getByRole("button", { name: "刷新汇率" }).click();
  await view.getByText("未能更新，正在使用上次的汇率").waitFor();
  await view.getByText("汇率日期 2026-12-14").waitFor();
  await type("美元 USD", "1");
  assert.equal(await value("人民币 CNY"), "7.00");
  assert.deepEqual(other, []);
  if (process.env.SHOT) {
    // 宽屏与窄屏、浅色与深色各一张；最后一张打开添加面板。
    online = true;
    await view.getByRole("button", { name: "刷新汇率" }).click();
    await view.locator("#hint:empty").waitFor({ state: "attached" });
    await type("美元 USD", "100");
    await field("美元 USD").blur();
    const shots = [
      ["wide-dark", 1280, 800, "dark"],
      ["wide-light", 1280, 800, "light"],
      ["narrow-dark", 390, 820, "dark"],
    ];
    for (const [name, width, height, scheme] of shots) {
      await p.emulateMedia({ colorScheme: scheme });
      await p.setViewportSize({ width, height });
      await p.waitForTimeout(300);
      await p.screenshot({ path: process.env.SHOT + "-" + name + ".png" });
    }
    await view.locator("#add").click();
    await view.getByLabel("搜索币种").fill("元");
    await p.screenshot({ path: process.env.SHOT + "-picker.png" });
  }
  // 宿主换成英文，插件跟着换。
  await p.evaluate(() => localStorage.setItem("anypath-language", "en"));
  online = true;
  await english(p, "currency", {
    view: view.locator("body"),
    load: async () => {
      await p.reload();
      await p.getByRole("button", { name: "Open navigation" }).first().click({ timeout: 1500 }).catch(() => {});
      await p.getByRole("button", { name: "Currency Converter", exact: true }).first().click();
      await view.locator(".card").first().waitFor();
    },
  });
  console.log("currency browser ok");
} finally {
  await browser.close();
}
