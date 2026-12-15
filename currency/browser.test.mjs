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
  const row = (name) => view.getByRole("button", { name });
  const amount = view.getByLabel("金额");

  if (live) {
    // LIVE=1：只确认线上汇率地址能在宿主里读到。
    await view.getByText(/汇率日期 20\d\d-\d\d-\d\d/).waitFor();
    const usd = await row("美元 USD").locator("strong").textContent();
    assert(Number(usd) > 5 && Number(usd) < 30, usd);
    console.log("currency live ok", await view.locator("#time").textContent(), usd);
    process.exit(0);
  }
  // 输入金额：基准人民币 100，无需点按钮。
  await view.getByText("汇率日期 2026-12-14").waitFor();
  assert.equal(await amount.inputValue(), "100");
  assert.equal(await view.locator("#base-code").textContent(), "CNY");
  await row("美元 USD").getByText("14.29").waitFor();
  await row("日元 JPY").getByText("2,142.86").waitFor();
  await amount.fill("700");
  await row("美元 USD").getByText("100.00").waitFor();
  await amount.fill("abc");
  await view.getByText("请输入数字").waitFor();
  await amount.fill("700");

  // 切换基准：点美元。
  await row("美元 USD").click();
  assert.equal(await view.locator("#base-code").textContent(), "USD");
  await row("人民币 CNY").getByText("4,900.00").waitFor();
  await row("欧元 EUR").getByText("630.00").waitFor();

  // 搜索并添加：搜“泰”点泰铢。
  await view.getByRole("button", { name: "添加币种" }).click();
  await view.getByLabel("搜索币种").fill("泰");
  assert.equal(await view.locator("#results li").count(), 1);
  await row("添加 泰铢 THB").click();
  await row("泰铢 THB").getByText("24,500.00").waitFor();
  // 汇率数据里没有的币种不出现在可选列表。
  await view.getByLabel("搜索币种").fill("韩");
  await view.getByText("没有匹配的币种").waitFor();
  await view.getByRole("button", { name: "完成" }).click();
  await view.getByRole("button", { name: "移除 日元" }).click();
  assert.equal(await row("日元 JPY").count(), 0);
  // 移除是最后一次改动，写入宿主存储后再刷新。
  await p.waitForFunction(() => {
    const plugin = JSON.parse(localStorage.getItem("anypath.v1.local"))
      .plugins[0];
    return (
      plugin.data && JSON.parse(plugin.data).list.join() === "CNY,USD,EUR,HKD,THB"
    );
  });

  // 重新打开：列表、基准和金额不变；汇率还新，不再请求。
  const before = calls;
  await p.reload();
  await open();
  await row("泰铢 THB").getByText("24,500.00").waitFor();
  assert.equal(await view.locator("#base-code").textContent(), "USD");
  assert.equal(await amount.inputValue(), "700");
  assert.equal(await row("日元 JPY").count(), 0);
  assert.equal(calls, before);

  // 断网：用上次的汇率换算并提示。
  online = false;
  await view.getByRole("button", { name: "刷新" }).click();
  await view.getByText("未能更新，正在使用上次的汇率").waitFor();
  await view.getByText("汇率日期 2026-12-14").waitFor();
  await amount.fill("1");
  await row("人民币 CNY").getByText("7.00", { exact: true }).waitFor();
  assert.deepEqual(other, []);
  if (process.env.SHOT) {
    await view.getByRole("button", { name: "添加币种" }).click();
    await p.screenshot({ path: process.env.SHOT });
  }
  console.log("currency browser ok");
} finally {
  await browser.close();
}
