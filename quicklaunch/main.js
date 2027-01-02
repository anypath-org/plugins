// 启动器：插件页，设置图标、快捷键和自定义条目。启动器窗口本身是独立的程序，
// 在 ../quicklaunch-service，经宿主的本机通道 anypath.local 到达；每个请求都返回最新状态。
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  let state;
  let shown = "";
  let editing = ""; // 正在修改的条目，空为新增
  let mac = false;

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
  // 刷新期间有过操作，刷新到的就可能是操作之前的状态，不能盖掉操作的结果。
  let acts = 0;
  const refresh = () => {
    const at = acts;
    return call("state")
      .then((next) => at === acts && draw(next))
      .catch(() => {});
  };
  const act = async (...request) => {
    acts++;
    const next = await call(...request);
    acts++;
    draw(next);
  };
  // 执行期间按钮不能再点。
  async function run(button, path, method, value, done) {
    button.disabled = true;
    try {
      await act(path, method, value);
      if (done) toast(done);
      return true;
    } catch (e) {
      toast(said(e) || tr("操作失败"), "error");
      refresh();
    } finally {
      button.disabled = false;
    }
  }

  function draw(next) {
    state = next;
    const text = JSON.stringify(next);
    if (text === shown) return;
    shown = text;
    $("failed").hidden = !next.error;
    $("failed").textContent = said(next.error) || "";
    const on = !!next.icon;
    $("search").textContent = tr("打开开始菜单，输入「{0}」。", next.name ?? "");
    $("about").textContent = !on
      ? tr("没有独立图标，只能用快捷键或在这里打开。")
      : !mac
        ? tr("启动器已在开始菜单里。固定到任务栏后点图标即可打开，AnyPath 没有运行时也能用：")
        : next.docked
          ? tr("已在程序坞里，点图标即可打开；AnyPath 没有运行时也能用。")
          : tr("启动器在「应用程序」文件夹里。放进程序坞后点图标即可打开，AnyPath 没有运行时也能用。");
    $("steps").hidden = !on || mac;
    $("dock").hidden = !on || !mac || next.docked;
    $("icon").textContent = on ? tr("移除图标") : tr("添加图标");
    drawArts(next, on);
    $("items").replaceChildren(
      ...next.items.map((i) => {
        const about = el("div", {}, el("span", { textContent: i.name }));
        if (i.alias) about.append(" ", el("span", { className: "alias", textContent: i.alias }));
        about.append(el("small", { textContent: i.target }));
        const change = el("button", { type: "button", className: "btn", textContent: tr("修改"), onclick: () => edit(i) });
        change.setAttribute("aria-label", tr("修改 {0}", i.name));
        const remove = el("button", { type: "button", className: "btn", textContent: tr("删除") });
        remove.setAttribute("aria-label", tr("删除 {0}", i.name));
        remove.onclick = async () => {
          if (editing === i.id) close();
          await run(remove, "items/remove", "POST", { id: i.id });
        };
        return el("div", { className: "setting" }, about, el("div", { className: "row" }, change, remove));
      }),
    );
  }

  const styles = { gradient: tr("渐变"), light: tr("浅色"), colorful: tr("彩色"), simple: tr("简洁") };
  function drawArts(next, on) {
    const box = $("arts");
    box.hidden = $("late").hidden = !on;
    $("late").textContent = mac ? tr("更换时程序坞会刷新一下。") : tr("更换后，任务栏上的图标可能过一会儿才会变。");
    if (!box.children.length)
      box.append(
        ...next.arts.map((a) => {
          const b = el("button", { type: "button", className: "art" }, el("img", { src: a.picture, alt: "", draggable: false }), el("span", { textContent: styles[a.id] }));
          b.dataset.id = a.id;
          b.onclick = async () => {
            if (b.getAttribute("aria-pressed") === "true" || box.ariaBusy === "true") return;
            box.ariaBusy = "true";
            await run(b, "art", "PUT", { id: a.id });
            box.ariaBusy = "false";
            b.focus();
          };
          return b;
        }),
      );
    for (const b of box.children) b.setAttribute("aria-pressed", b.dataset.id === next.art);
  }

  function edit(item) {
    editing = item?.id ?? "";
    for (const k of ["name", "target", "alias"]) $(k).value = item?.[k] ?? "";
    $("wrong").hidden = true;
    $("form").hidden = false;
    $("name").focus();
  }
  function close() {
    $("form").hidden = true;
    editing = "";
  }
  $("add").onclick = () => edit();
  $("cancel").onclick = close;
  $("pick").onclick = async () => {
    try {
      const dir = await anypath.pickDirectory();
      if (!dir) return;
      $("target").value = dir;
      if (!$("name").value) $("name").value = dir.split(/[\\/]/).filter(Boolean).pop() ?? "";
    } catch (e) {
      toast(said(e) || tr("无法选择文件夹"), "error");
    }
  };
  // 隔离框架里不能提交表单，所以不用 <form>。
  $("form").onkeydown = (event) => {
    if (event.key === "Enter" && event.target.tagName === "INPUT" && !event.isComposing) $("save").click();
    if (event.key === "Escape") close();
  };
  $("save").onclick = async () => {
    const button = $("save");
    button.disabled = true;
    try {
      const item = { id: editing, name: $("name").value, target: $("target").value, alias: $("alias").value };
      await act("items", "PUT", item);
      close();
    } catch (e) {
      $("wrong").textContent = said(e) || tr("操作失败");
      $("wrong").hidden = false;
    } finally {
      button.disabled = false;
    }
  };

  $("open").onclick = () => run($("open"), "open", "POST", {});
  $("dock").onclick = () => run($("dock"), "dock", "POST", {}, tr("已添加到程序坞"));
  $("icon").onclick = async () => {
    const on = !state.icon;
    if ((await run($("icon"), "icon", "PUT", { on })) && !on && !mac) toast(tr("如果固定过任务栏图标，请右键点它取消固定"));
  };

  const readKeys = hotkeyRows({ box: $("keys"), failed: (text) => toast(text, "error"), title: () => tr("快捷键") });

  const apps = appManager({ $, el, call, toast });
  for (const name of ["home", "apps"])
    $("tab-" + name).onclick = () => {
      for (const n of ["home", "apps"]) {
        $(n).hidden = n !== name;
        $("tab-" + n).setAttribute("aria-selected", n === name);
      }
      if (name === "apps") apps.open();
      else apps.close();
    };

  (async () => {
    const info = await anypath.ready;
    mac = info.platform === "macos";
    if (!info.local) {
      // 电脑上没有程序：还在下载，或启动失败（插件中心会显示原因）。
      if (mac || info.platform === "windows") $("unsupported").textContent = tr("插件程序还没有就绪，请稍后重新打开。");
      return ($("unsupported").hidden = false);
    }
    try {
      draw(await call("state"));
    } catch (e) {
      $("failed").textContent = tr("无法读取设置：{0}", said(e) || tr("插件程序没有响应"));
      return ($("failed").hidden = false);
    }
    $("home").hidden = $("tabs").hidden = false;
    $("by-used").hidden = $("by-used").disabled = !mac;
    readKeys();
    addEventListener("focus", () => (readKeys(), refresh()));
    document.documentElement.addEventListener("pointerenter", readKeys);
  })();
})();
