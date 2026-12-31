// 界面测试里代替宿主的快捷键接口：录入时用 pressHotkey(按键) 或 failHotkey(原因) 回答。
export const mockHotkeys = (keys) => `(() => {
  const keys = ${JSON.stringify(keys)};
  const first = structuredClone(keys);
  const at = (id) => keys.findIndex((h) => h.id === id);
  return {
    list: async () => keys,
    record: (id, problem) => new Promise((done) => {
      window.failHotkey = problem;
      window.pressHotkey = (key) => {
        if (key) Object.assign(keys[at(id)], { key, state: "ok", custom: true });
        done(keys);
      };
    }),
    disable: async (id) => (Object.assign(keys[at(id)], { key: null, state: "off", custom: false }), keys),
    reset: async (id) => (Object.assign(keys[at(id)], first[at(id)], { state: "ok", custom: false }), keys),
  };
})()`;
