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
  let pending = 0; // 还没存完的设置
  const picks = document.querySelectorAll(".picks input");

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
    if (r.status !== 200) throw Error(said(body && body.error) || tr("操作失败"));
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
      toast(said(e) || tr("操作失败"), "error");
      refresh();
    } finally {
      busy = false;
    }
  }
  const refresh = () =>
    call("state")
      .then(draw)
      .catch(() => {});

  function draw(state) {
    if (pending) return;
    const text = JSON.stringify(state);
    if (text === shown) return;
    shown = text;
    $("permission").hidden = state.permitted;
    $("dir").textContent = state.dir;
    $("format").value = state.format;
    $("tool").value = state.tool ?? "pointer";
    for (const n of picks) n.checked = state[n.name] === n.value;
    $("empty").hidden = state.recent.length > 0;
    $("recent").replaceChildren(
      ...state.recent.map((s) => {
        const open = el("button", { type: "button", className: "thumb", onclick: () => run(() => call("open", "POST", { id: s.id })) });
        open.setAttribute("aria-label", tr("打开 · {0}", s.name));
        if (s.thumb) open.append(el("img", { src: "data:image/jpeg;base64," + s.thumb, alt: "" }));
        const folder = el("button", { type: "button", className: "btn link", textContent: tr("所在目录"), onclick: () => run(() => call("open", "POST", { id: s.id, folder: true })) });
        folder.setAttribute("aria-label", tr("所在目录 · {0}", s.name));
        return el("li", {}, open, el("div", { className: "row" }, el("small", { textContent: `${s.time} · ${s.w} × ${s.h}` }), folder));
      }),
    );
  }

  // 按键由 AnyPath 保管：这里只显示，修改时打开 AnyPath 的窗口。
  const notes = { busy: tr("已被占用，请换一个"), invalid: tr("按键无效，请换一个"), unsupported: tr("当前系统不支持"), off: tr("已停用") };
  let drawn = "";
  function drawKeys(list) {
    // 没有变化就不重画，免得换掉正要点的按钮。
    const text = JSON.stringify(list);
    if (text === drawn) return;
    drawn = text;
    $("hotkeys").hidden = false;
    $("keys").replaceChildren(
      ...list.map((h) => {
        const change = el("button", { type: "button", className: "btn", textContent: tr("修改"), onclick: () => editKey(h.id) });
        change.setAttribute("aria-label", tr("修改快捷键 · {0}", h.title));
        const about = el("div", {}, el("span", { textContent: h.title }));
        if (notes[h.state]) about.append(el("small", { className: h.state === "off" ? "" : "error", textContent: notes[h.state] }));
        return el("div", { className: "setting" }, about, el("div", { className: "row" }, el("span", { className: "key", textContent: h.key ?? "" }), change));
      }),
    );
  }
  const readKeys = () => anypath.hotkeys?.list().then(drawKeys, () => {});
  async function editKey(id) {
    try {
      drawKeys(await anypath.hotkeys.edit(id));
    } catch (e) {
      toast(said(e) || tr("无法修改快捷键"), "error");
    }
  }

  for (const action of ["region", "long", "full"])
    $(action).onclick = () => run(() => call("hotkey", "POST", { action }));
  $("allow").onclick = () => run(() => call("permission", "POST", {}));
  $("pick").onclick = () =>
    run(async () => {
      const dir = await anypath.pickDirectory();
      if (!dir) return false;
      await call("settings", "PUT", { dir });
    }, tr("已更改保存目录"));
  $("standard").onclick = () => run(() => call("settings", "PUT", { dir: "" }), tr("已恢复默认目录"));
  // 设置逐个保存，连着改几项也不会漏；全部存完才按程序里的状态重画。
  let saving = Promise.resolve();
  function save(change) {
    pending++;
    saving = saving.then(async () => {
      try {
        await call("settings", "PUT", change);
        toast(tr("已保存"));
      } catch (e) {
        toast(said(e) || tr("操作失败"), "error");
        shown = ""; // 没存上的选择要改回去
      }
      if (!--pending) await refresh();
    });
  }
  $("format").onchange = () => save({ format: $("format").value });
  $("tool").onchange = () => save({ tool: $("tool").value });
  for (const n of picks) n.onchange = () => save({ [n.name]: n.value });

  (async () => {
    const info = await anypath.ready;
    if (!info.local) {
      // 电脑上没有程序：还在下载，或启动失败（插件中心会显示原因）。
      if (info.platform === "windows" || info.platform === "macos") $("unsupported").textContent = tr("插件程序还没有就绪，请稍后重新打开。");
      return ($("unsupported").hidden = false);
    }
    try {
      draw(await call("state"));
    } catch (e) {
      $("failed").textContent = tr("无法读取设置：{0}", (said(e) || tr("插件程序没有响应")));
      return ($("failed").hidden = false);
    }
    $("home").hidden = false;
    readKeys();
    // 截图在别的窗口里完成，按键也可能在插件中心改过。
    const back = () => {
      refresh();
      readKeys();
    };
    addEventListener("focus", back);
    document.documentElement.addEventListener("pointerenter", back);
  })();
})();
