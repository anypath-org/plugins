// node models/test.mjs；加一个 models.dev/api.json 的路径时另外核对真实数据。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import "../language.js";
import { sample } from "./sample.mjs";
const { arrange, main, officials, list, estimate, ranking, usageOf, price, total, tokens, pack, unpack, favorites } = createRequire(import.meta.url)("./logic.js");

const models = arrange(sample());
const get = (k) => models.get(k);
const titles = (o) => list(models, o).map((m) => m.title);

// 套餐、没有价格、向量、图片模型都不要
assert(![...models.values()].some((m) => m.offers.some((o) => /plan/.test(o.provider))));
for (const k of ["openai/gpt-image", "openai/text-embedding-9", "openai/gpt-free"]) assert(!get(k), k);

// 官方价：国内站优先；转售的不算
const glm = get("zhipuai/glm-9");
assert.equal(main(glm).site, "cn");
assert.deepEqual(officials(glm).map((o) => [o.provider, o.site, o.input]), [["zhipuai", "cn", 1.2], ["zai", "global", 1.4]]);
assert.equal(glm.offers.find((o) => o.provider === "alibaba-cn").site, null);
assert.equal(glm.vendor, "zhipu");

// 同一平台的别名：同价只留在售的那个，不同价都留
const flash = get("deepseek/deepseek-v9-flash");
assert.deepEqual(flash.offers.filter((o) => o.provider === "deepseek").map((o) => o.id), ["deepseek-flash"]);
assert.equal(flash.title, "DeepSeek V9 Flash");
assert.equal(flash.retired, false);
assert.equal(flash.offers.filter((o) => o.provider === "cheap").length, 2);

// 没有统一编号的按 ID 对应，点和横线视为相同
assert.deepEqual(get("anthropic/claude-old-4-5").offers.map((o) => o.provider).sort(), ["anthropic", "cheap"]);
assert(get("other/mystery"));

// 默认只列在售的官方模型，新的在前；搜索也找停用的和其他的
assert.deepEqual(titles(), ["Claude Opus 9", "DeepSeek V9 Flash", "GPT-9", "GLM-9", "Claude Old 4.5"]);
assert.deepEqual(titles({ sort: "input" }).slice(0, 2), ["DeepSeek V9 Flash", "Claude Old 4.5"]);
assert.deepEqual(titles({ vendor: "zhipu" }), ["GLM-9"]);
assert.deepEqual(titles({ query: "gpt9" }), ["GPT-9"]);
assert.deepEqual(titles({ query: "智谱" }), ["GLM-9"]);
assert.deepEqual(titles({ query: "claude opus" }), ["Claude Opus 9", "Claude Opus 3"]);
assert.deepEqual(titles({ query: "mystery" }), ["Mystery"]);

// 估算：缓存、分档、超出上下文
const opus = main(get("anthropic/claude-opus-9"));
const near = (a, b) => assert(Math.abs(a - b) < 1e-9, a + " ≠ " + b);
near(estimate(opus, { input: 10000, output: 1000, hit: 0, calls: 100 }).once, 0.06);
near(estimate(opus, { input: 10000, output: 1000, hit: 50, calls: 100 }).once, 0.041);
near(estimate(opus, { input: 10000, output: 1000, hit: 0, calls: 100 }).month, 180);
const gpt = main(get("openai/gpt-9"));
near(estimate(gpt, { input: 200000, output: 0, hit: 0, calls: 1 }).once, 0.4);
near(estimate(gpt, { input: 200001, output: 0, hit: 0, calls: 1 }).once, 0.800004);
assert.equal(estimate(gpt, { input: 500000, output: 0, hit: 0, calls: 1 }), null);
// 没有缓存价的按输入价
near(estimate({ ...opus, read: null }, { input: 10000, output: 0, hit: 100, calls: 1 }).once, 0.04);
const r = ranking(list(models), usageOf({ input: 300000, output: 10 }));
assert.deepEqual(r.over.map((m) => m.title), ["Claude Old 4.5"]);
assert.equal(r.rows[0].model.title, "DeepSeek V9 Flash");
assert.deepEqual(usageOf({ input: -1, output: NaN, hit: 200 }), { input: 10000, output: 1000, hit: 0, calls: 100 });

assert.deepEqual([4, 0.2, 0.0028, 0.44765, 0.10427, 100, null].map((n) => price(n)), ["$4", "$0.2", "$0.0028", "$0.448", "$0.104", "$100", "—"]);
assert.deepEqual([2.9879, 0.44765, 0.0028, 80].map((n) => price(n, 6.7)), ["¥20", "¥3", "¥0.0188", "¥536"]);
assert.deepEqual([total(180), total(1234567), total(0.004), total(0.0147), total(0), total(10, 7)], ["$180.00", "$1,234,567", "$0.004", "$0.0147", "$0", "¥70.00"]);
assert.deepEqual([1048576, 1000000, 2097152, 200000, 262144, 131072, 8192, 0].map(tokens), ["100 万", "100 万", "200 万", "20 万", "26.2 万", "13.1 万", "8,192", "—"]);

// 缓存只含官方价，超过上限时去掉旧的
const back = unpack(JSON.parse(JSON.stringify(pack(models))));
assert.deepEqual(list(back).map((m) => m.title), titles());
assert.deepEqual(main(back.get("openai/gpt-9")), gpt);
assert.equal(pack(models, 250).length, 1);
assert.equal(unpack(undefined).size, 0);

assert.deepEqual(favorites('{"favorites":["a","a",1,"b"]}'), ["a", "b"]);
assert.deepEqual([favorites(""), favorites("x"), favorites("{}")], [[], [], []]);
assert.throws(() => arrange([]), /格式/);

if (process.argv[2]) {
  const real = arrange(JSON.parse(readFileSync(process.argv[2], "utf8")));
  const shown = list(real);
  const by = {};
  for (const m of shown) (by[m.vendor] ??= []).push(m.title);
  for (const [v, t] of Object.entries(by)) console.log(v, t.length, t.slice(0, 7).join(" | "));
  console.log(real.size, "个模型，列出", shown.length, "，缓存", JSON.stringify(pack(real)).length, pack(real).length);
  console.log(shown.filter((m) => m.offers.filter((o) => o.site !== null).length > officials(m).length).map((m) => [m.title, ...m.offers.filter((o) => o.site !== null).map((o) => o.id + " " + o.input)].join(" , ")));
  console.log(list(real, { query: "llama" }).slice(0, 5).map((m) => m.key + " " + main(m).name));
}
console.log("models logic ok");
