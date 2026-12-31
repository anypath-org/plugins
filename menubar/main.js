// 菜单栏：选择要收起的图标。程序在 ../menubar-service，经宿主的本机通道
// anypath.local 到达；每个请求都返回最新状态。
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  let shown = "";
  let state;
  let pending = 0; // 还没有回应的操作
  let line = Promise.resolve();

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
  const refresh = () =>
    call("state")
      .then(draw)
      .catch(() => {});
  // 逐个执行，连着改几项也不会漏；全部完成才重画。
  function run(path, method, value) {
    pending++;
    line = line.then(async () => {
      let next;
      try {
        next = await call(path, method, value);
      } catch (e) {
        toast(said(e) || tr("操作失败"), "error");
        shown = ""; // 没有生效的选择要改回去
      }
      if (--pending) return;
      next ? draw(next) : await refresh();
    });
  }

  function draw(next) {
    if (pending) return;
    const text = JSON.stringify(next);
    if (text === shown) return;
    shown = text;
    state = next;
    $("failed").hidden = !next.error;
    $("failed").textContent = said(next.error) || "";
    $("permission").hidden = next.permitted;
    $("home").hidden = !next.permitted || !!next.error;
    const count = next.apps.filter((a) => a.rule !== "show" && !a.off).length;
    const kept = next.apps.filter((a) => a.rule === "hide" && !a.off).length;
    $("status").textContent = !count ? tr("还没有选择要收起的图标") : next.folded ? tr("已收起 {0} 个应用的图标", count) : kept ? tr("已展开，{0} 个应用始终隐藏", kept) : tr("已展开");
    $("toggle").textContent = next.folded ? tr("展开") : tr("收起");
    $("seconds").value = String(next.seconds);
    $("empty").hidden = next.apps.length > 0;
    const focus = document.activeElement?.dataset?.id;
    $("apps").replaceChildren(
      ...next.apps.map((a) => {
        const about = el("div", {}, el("span", { textContent: a.name }));
        const notes = [];
        if (a.off) notes.push(tr("已在系统设置里关闭，要显示请到那里打开"));
        if (!a.running) notes.push(tr("未运行"));
        if (notes.length) about.append(el("small", { textContent: notes.join(tr("；")) }));
        const pick = el("select", { onchange: () => run("settings", "PUT", { id: a.id, rule: pick.value }) });
        for (const [value, name] of [["show", tr("显示")], ["fold", tr("收起")], ["hide", tr("始终隐藏")]]) pick.append(el("option", { value, textContent: name }));
        pick.value = a.rule;
        pick.dataset.id = a.id;
        pick.setAttribute("aria-label", tr("{0} 的图标", a.name));
        const icon = a.icon ? el("img", { src: "data:image/png;base64," + a.icon, alt: "" }) : el("span", { className: "blank" });
        return el("div", { className: "setting" }, el("div", { className: "app" }, icon, about), pick);
      }),
    );
    if (focus) [...document.querySelectorAll("#apps select")].find((n) => n.dataset.id === focus)?.focus();
  }

  // 按键由 AnyPath 保管：这里只显示，修改时打开 AnyPath 的窗口。
  const notes = { busy: tr("已被占用，请换一个"), invalid: tr("按键无效，请换一个"), unsupported: tr("当前系统不支持"), off: tr("已停用") };
  let drawn = "";
  function drawKeys(list) {
    // 没有变化就不重画，免得换掉正要点的按钮。
    const text = JSON.stringify(list);
    if (text === drawn) return;
    drawn = text;
    $("keys").replaceChildren(
      ...list.map((h) => {
        const change = el("button", { type: "button", className: "btn", textContent: tr("修改"), onclick: () => editKey(h.id) });
        change.setAttribute("aria-label", tr("修改快捷键"));
        const about = el("div", {}, el("span", { textContent: tr("快捷键") }));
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

  $("allow").onclick = () => run("permission", "POST", {});
  $("toggle").onclick = () => run("fold", "POST", { folded: !state.folded });
  $("seconds").onchange = () => run("settings", "PUT", { seconds: Number($("seconds").value) });

  (async () => {
    const info = await anypath.ready;
    if (!info.local) {
      // Mac 上没有程序：还在下载，或启动失败（插件中心会显示原因）。
      if (info.platform === "macos") $("unsupported").textContent = tr("插件程序还没有就绪，请稍后重新打开。");
      return ($("unsupported").hidden = false);
    }
    try {
      draw(await call("state"));
    } catch (e) {
      $("failed").textContent = tr("无法读取设置：{0}", said(e) || tr("插件程序没有响应"));
      return ($("failed").hidden = false);
    }
    readKeys();
    // 授权、箭头和自动收起都在页面之外发生。
    setInterval(() => document.hidden || pending || refresh(), 1500);
    addEventListener("focus", readKeys);
    document.documentElement.addEventListener("pointerenter", readKeys);
  })();
})();
