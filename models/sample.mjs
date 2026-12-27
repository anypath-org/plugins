// 与 models.dev/api.json 同样结构的一小份数据，供两个测试使用。
export function sample(change = () => {}) {
  const one = (id, name, canonical, date, cost, more = {}) => ({
    id, name, release_date: date, ...(canonical ? { canonical_model_id: canonical } : {}),
    modalities: { input: ["text", "image"], output: ["text"] }, limit: { context: 1000000, output: 128000 }, cost, ...more,
  });
  const site = (id, name, ...models) => [id, { id, name, doc: "https://docs.example.com/" + id, models: Object.fromEntries(models.map((m) => [m.id, m])) }];
  const flash = { input: 0.15, output: 0.6, cache_read: 0.003 };
  const data = Object.fromEntries([
    site("openai", "OpenAI",
      one("gpt-9", "GPT-9", "openai/gpt-9", "2026-10-01", { input: 2, output: 10, cache_read: 0.1, tiers: [{ input: 4, output: 15, cache_read: 0.2, tier: { type: "context", size: 200000 } }] }, { limit: { context: 400000, output: 128000 } }),
      one("gpt-image", "GPT Image", "openai/gpt-image", "2026-10-02", { input: 5, output: 40 }, { modalities: { input: ["text"], output: ["image"] } }),
      one("text-embedding-9", "Embedding 9", "", "2026-10-02", { input: 0.02, output: 0 }),
      one("gpt-free", "GPT Free", "openai/gpt-free", "2026-10-02", { input: 0, output: 0 })),
    site("anthropic", "Anthropic",
      one("claude-opus-9", "Claude Opus 9", "anthropic/claude-opus-9", "2026-12-21", { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }),
      one("claude-old-4-5", "Claude Old 4.5", "", "2025-10-01", { input: 1, output: 5, cache_read: 0.1 }, { limit: { context: 200000, output: 64000 } }),
      one("claude-opus-3", "Claude Opus 3", "anthropic/claude-opus-3", "2024-02-29", { input: 15, output: 75 }, { status: "deprecated" })),
    site("deepseek", "DeepSeek",
      one("deepseek-v9-flash", "DeepSeek Old Name", "deepseek/deepseek-v9-flash", "2026-12-14", flash, { status: "deprecated" }),
      one("deepseek-flash", "DeepSeek V9 Flash", "deepseek/deepseek-v9-flash", "2026-12-14", flash)),
    site("zhipuai", "Zhipu AI", one("glm-9", "GLM-9", "zhipuai/glm-9", "2026-09-01", { input: 1.2, output: 4.2, cache_read: 0.3, cache_write: 0 })),
    site("zai", "Z.AI", one("glm-9", "GLM-9", "zhipuai/glm-9", "2026-09-01", { input: 1.4, output: 4.4, cache_read: 0.26 })),
    site("alibaba-cn", "Alibaba (China)", one("glm-9", "GLM-9", "zhipuai/glm-9", "2026-09-01", { input: 1.25, output: 4.3 })),
    site("zhipuai-coding-plan", "Zhipu AI Coding Plan", one("glm-9", "GLM-9", "zhipuai/glm-9", "2026-09-01", { input: 0.01, output: 0.01 })),
    site("cheap", "Cheap Cloud",
      one("anthropic/claude-opus-9", "Claude Opus 9", "anthropic/claude-opus-9", "2026-12-21", { input: 1.9, output: 9 }),
      one("claude-old-4.5", "claude old", "", "2025-10-01", { input: 0.9, output: 5 }),
      one("ds/flash", "Flash", "deepseek/deepseek-v9-flash", "2026-12-14", { input: 0.1, output: 0.5 }),
      one("ds/flash-fast", "Flash Fast", "deepseek/deepseek-v9-flash", "2026-12-14", { input: 0.3, output: 0.9 }),
      one("mystery", "Mystery", "", "2026-01-01", { input: 1, output: 1 })),
    ...Array.from({ length: 30 }, (_, i) => site("cloud" + i, "Cloud " + i, one("claude-opus-9", "Claude Opus 9", "anthropic/claude-opus-9", "2026-12-21", { input: 4 + i / 10, output: 20 + i / 10 }))),
  ]);
  change(data);
  return data;
}
