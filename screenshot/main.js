// 截图：设置和最近保存的截图。选区、标注和长截图在本机程序自己的窗口里，
// 程序在 ../screenshot-service，全部经宿主的本机通道 anypath.local 到达。
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  let shown = "";
  let busy = false;

  function toast(text, type = "ok") {
    const node = el("div", { className: "toast " + type, textContent: text });
    node.setAttribute("role", type === "error" ? "alert" : "status");
    $("toasts").append(node);
    while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
    setTimeout(() => node.remove(), type === "error" ? 8000 : 4500);
  }

  async function call(path, method = "GET", value) {
    const init = { method };
    if (value !== undefined) Object.assign(init, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const r = await anypath.local(path, init);
    let body = null;
    try {
      body = r.body ? JSON.parse(r.body) : null;
    } catch {}
    if (r.status !== 200) throw Error((body && body.error) || "操作失败");
    return body;
  }
  // 出错时提示；成功后读取最新状态。
  async function run(work, done) {
    if (busy) return;
    busy = true;
    try {
      if ((await work()) === false) return;
      if (done) toast(done);
      draw(await call("state"));
    } catch (e) {
      toast(e.message || "操作失败", "error");
      refresh();
    } finally {
      busy = false;
    }
  }
  // 截图在别的窗口里完成，回到这里时更新。
  const refresh = () =>
    call("state")
      .then(draw)
      .catch(() => {});

  function draw(state) {
    const text = JSON.stringify(state);
    if (text === shown) return;
    shown = text;
    $("permission").hidden = state.permitted;
    $("dir").textContent = state.dir;
    $("format").value = state.format;
    $("empty").hidden = state.recent.length > 0;
    $("recent").replaceChildren(
      ...state.recent.map((s) => {
        const open = el("button", { type: "button", className: "thumb", onclick: () => run(() => call("open", "POST", { id: s.id })) });
        open.setAttribute("aria-label", "打开 · " + s.name);
        if (s.thumb) open.append(el("img", { src: "data:image/jpeg;base64," + s.thumb, alt: "" }));
        const folder = el("button", { type: "button", className: "btn link", textContent: "所在目录", onclick: () => run(() => call("open", "POST", { id: s.id, folder: true })) });
        folder.setAttribute("aria-label", "所在目录 · " + s.name);
        return el("li", {}, open, el("div", { className: "row" }, el("small", { textContent: `${s.time} · ${s.w} × ${s.h}` }), folder));
      }),
    );
  }

  for (const action of ["region", "long", "full"])
    $(action).onclick = () => {
      const delay = $("delay").checked ? 3 : 0;
      run(() => call("hotkey", "POST", { action, delay }), delay ? "3 秒后开始，请切换到要截取的窗口" : "");
    };
  $("allow").onclick = () => run(() => call("permission", "POST", {}));
  $("pick").onclick = () =>
    run(async () => {
      const dir = await anypath.pickDirectory();
      if (!dir) return false;
      await call("settings", "PUT", { dir });
    }, "已更改保存目录");
  $("standard").onclick = () => run(() => call("settings", "PUT", { dir: "" }), "已恢复默认目录");
  $("format").onchange = () => run(() => call("settings", "PUT", { format: $("format").value }), "已保存");

  (async () => {
    const info = await anypath.ready;
    if (!info.local) {
      // 电脑上没有程序：还在下载，或启动失败（插件中心会显示原因）。
      if (info.platform === "windows" || info.platform === "macos") $("unsupported").textContent = "插件程序还没有就绪，请稍后重新打开。";
      return ($("unsupported").hidden = false);
    }
    $("keys").textContent = info.platform === "macos" ? "⌃⌥A 区域截图，⌃⌥S 长截图" : "Ctrl+Alt+A 区域截图，Ctrl+Alt+S 长截图";
    try {
      draw(await call("state"));
    } catch (e) {
      $("failed").textContent = "无法读取设置：" + (e.message || "插件程序没有响应");
      return ($("failed").hidden = false);
    }
    $("home").hidden = false;
    addEventListener("focus", refresh);
    document.documentElement.addEventListener("pointerenter", refresh);
  })();
})();
