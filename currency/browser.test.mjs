// 在 AnyPath 宿主里按规范场景走一遍。从主仓库根目录运行，需先构建 web/dist：
//   node ../plugins/currency/browser.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const host = resolve(process.env.ANYPATH || process.cwd());
const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(host, "web/package.json"))("playwright");
const { pack } = await import(
  pathToFileURL(join(host, "packages/sdk-js/sign.mjs"))
);
const out = join(mkdtempSync(join(tmpdir(), "currency-")), "plugin.json");
execFileSync(
  process.execPath,
  ["--experimental-strip-types", "packages/sdk-js/build.mjs", here, out],
  { cwd: host },
);
// 官方命名空间只接受官方密钥，测试换一个标识用临时密钥签名。
const manifest = {
  ...JSON.parse(readFileSync(out, "utf8")),
  id: "org.example.currency",
};
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const live = !!process.env.LIVE;
const browser = await chromium.launch({ executablePath: process.env.CHROME });
try {
  const p = await browser.newPage({ viewport: { width: 390, height: 820 } });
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
    if (url.origin !== "https://tool.local") {
      other.push(url.href);
      return r.abort();
    }
    return r.fulfill({
      path: join(
        host,
        "web/dist",
        url.pathname === "/" ? "index.html" : url.pathname,
      ),
    });
  });
  await p.goto("https://tool.local/?local=1");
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
  await click("确认安装");
  const open = async () => {
    await click("打开导航").catch(() => {});
    await click(manifest.name);
  };
  await open();
  const view = p.frameLocator("iframe.web-view");
  const field = (name) => view.getByLabel(name + " 金额");
  const card = (name) => view.locator(".card", { has: field(name) });
  const value = (name) => field(name).inputValue();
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
  assert.equal(await value("美元 USD"), "14.29");
  assert.equal(await value("日元 JPY"), "2,142.86");
  await field("人民币 CNY").fill("700");
  assert.equal(await value("美元 USD"), "100.00");
  await field("人民币 CNY").fill("abc");
  await view.getByText("请输入数字").waitFor();
  await field("人民币 CNY").fill("700");

  // 切换基准：点美元卡片，美元成为基准，其余按美元重新换算。
  await card("美元 USD").click();
  assert(await isBase("美元 USD"));
  assert(!(await isBase("人民币 CNY")));
  assert.equal(await value("美元 USD"), "100");
  await field("美元 USD").fill("700");
  assert.equal(await value("人民币 CNY"), "4,900.00");
  assert.equal(await value("欧元 EUR"), "630.00");
  await view.getByText("1 USD = 7.00 CNY").waitFor();

  // 搜索并添加：搜“泰”点泰铢。
  await view.locator("#add").click();
  await view.getByRole("dialog").waitFor();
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
  await view.locator(".new").click();
  await view.getByRole("button", { name: "添加 美元 USD" }).click();
  await view.getByRole("button", { name: "完成" }).click();
  await field("美元 USD").click();
  await field("美元 USD").fill("700");
  await p.waitForFunction(() => {
    const plugin = JSON.parse(localStorage.getItem("anypath.v1.local"))
      .plugins[0];
    const saved = plugin.data && JSON.parse(plugin.data);
    return (
      saved && saved.list.join() === "CNY,EUR,HKD,THB,USD" && saved.amount === "700"
    );
  });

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

  // 断网：用上次的汇率换算并提示。
  online = false;
  await view.getByRole("button", { name: "刷新汇率" }).click();
  await view.getByText("未能更新，正在使用上次的汇率").waitFor();
  await view.getByText("汇率日期 2026-12-14").waitFor();
  await field("美元 USD").fill("1");
  assert.equal(await value("人民币 CNY"), "7.00");
  assert.deepEqual(other, []);
  if (process.env.SHOT) {
    // 宽屏与窄屏、浅色与深色各一张；最后一张打开添加面板。
    online = true;
    await view.getByRole("button", { name: "刷新汇率" }).click();
    await view.locator("#hint:empty").waitFor({ state: "attached" });
    await field("美元 USD").fill("100");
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
  console.log("currency browser ok");
} finally {
  await browser.close();
}
