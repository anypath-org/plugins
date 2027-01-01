// 截图、菜单栏、启动器、表情包共用：在页面里显示和修改快捷键（客户端 1.0.13-beta.6 起）。
// 按键由 AnyPath 接收和保管，页面只发起录入、停用和恢复默认。样式在 hotkeys.css，
// 译文在各插件的 en.js。返回的函数重新读取按键。
globalThis.hotkeyRows = ({ box, failed, shown, title = (h) => h.title }) => {
  const notes = { busy: tr("已被占用，请换一个"), invalid: tr("按键无效，请换一个"), unsupported: tr("当前系统不支持"), off: tr("已停用") };
  let list = [];
  let recording;
  let problem = "";
  let drawn = "";
  const node = (tag, props, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  };
  const button = (className, label, onclick, text = "") => {
    const n = node("button", { type: "button", className, textContent: text, onclick });
    n.setAttribute("aria-label", label);
    return n;
  };
  function draw(next = list) {
    list = next;
    // 没有变化就不重画，免得换掉正要点的按钮。
    const now = JSON.stringify([list, recording, problem]);
    if (now === drawn) return;
    drawn = now;
    box.replaceChildren(
      ...list.map((h) => {
        const name = h.title;
        const active = recording === h.id;
        const on = h.state !== "off";
        const wrong = active ? problem : on && notes[h.state];
        const about = node("div", {}, node("span", { textContent: title(h) }));
        const note = wrong || (active ? tr("按 Esc 取消") : on ? "" : notes.off);
        if (note) {
          const small = node("small", { className: wrong ? "error" : "", textContent: note });
          if (wrong) small.setAttribute("role", "alert");
          about.append(small);
        }
        const row = node("div", { className: "row" });
        if (h.state === "unsupported") row.append(node("span", { className: "key", textContent: h.key }));
        else {
          if (on && h.custom && !active) {
            const reset = button("reset", tr("恢复默认 · {0}", name), () => change("reset", h.id));
            reset.title = tr("恢复默认");
            reset.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5" /></svg>';
            row.append(reset);
          }
          if (on) row.append(button(active ? "btn key recording" : "btn key", tr("修改快捷键 · {0}", name), () => record(h.id), active ? tr("请按下新按键") : h.key));
          const toggle = button("switch", tr("快捷键开关 · {0}", name), () => change(on ? "disable" : "reset", h.id));
          toggle.setAttribute("aria-pressed", on);
          row.append(toggle);
        }
        return node("div", { className: "setting" }, about, row);
      }),
    );
    shown?.();
  }
  async function change(op, id) {
    try {
      draw(await anypath.hotkeys[op](id));
    } catch (e) {
      failed(said(e) || tr("无法修改快捷键"));
    }
  }
  async function record(id) {
    if (recording) return;
    recording = id;
    problem = "";
    draw();
    let next;
    try {
      next = await anypath.hotkeys.record(id, (text) => {
        problem = text;
        draw();
      });
    } catch (e) {
      failed(said(e) || tr("无法修改快捷键"));
    }
    recording = undefined;
    problem = "";
    draw(next);
  }
  return () => anypath.hotkeys?.list().then(draw, () => {});
};
