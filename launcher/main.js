// 代理启动：应用列表、代理地址和桌面快捷方式。全部经宿主的本机通道
// anypath.local 到达本机程序，程序在 ../launcher-service。
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  let state = { platform: "", proxy: { own: "", host: "" }, apps: [], flagMissing: [] };
  let installed = null; // 本机应用，首次打开表单时读取
  let editing = null; // 正在修改的应用；添加时为 null
  let kind = "app";
  let touched = false; // 用户动过「启动参数」后不再自动判断
  let busy = false;
  // 应用图标（data: 地址，没有图标为空串），按应用和路径记住。
  const icons = new Map();
  const iconKey = (a) => `${a.id}|${a.kind}|${a.path || ""}`;
  const NS = "http://www.w3.org/2000/svg";
  // 图标取到之前和没有图标时的占位：终端为提示符，应用为方格。
  function glyph(terminal) {
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", terminal ? "M4 5h16v14H4zM8 10l3 2-3 2M13 15h3" : "M5 5h6v6H5zM13 5h6v6h-6zM5 13h6v6H5zM13 13h6v6h-6z");
    svg.append(path);
    return svg;
  }
  function iconOf(a) {
    const box = el("span", { className: "app-icon" });
    const show = (src) => box.replaceChildren(src ? el("img", { src, alt: "" }) : glyph(a.kind === "terminal"));
    const key = iconKey(a);
    show(icons.get(key));
    if (!icons.has(key)) {
      icons.set(key, "");
      call(`apps/${a.id}/icon`)
        .then((r) => {
          if (r.status !== 200 || !r.body.icon) return;
          icons.set(key, r.body.icon);
          // 列表可能已经重画，按当前的节点更新。
          for (const node of document.querySelectorAll(".app-icon")) if (node.dataset.key === key) node.replaceChildren(el("img", { src: r.body.icon, alt: "" }));
        })
        .catch(() => icons.delete(key));
    }
    box.dataset.key = key;
    return box;
  }

  function toast(text, type = "ok") {
    const node = el("div", { className: "toast " + type, textContent: text });
    node.setAttribute("role", type === "error" ? "alert" : "status");
    $("toasts").append(node);
    while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
    setTimeout(() => node.remove(), type === "error" ? 8000 : 4500);
  }

  function ask(title, text, yes, danger) {
    return new Promise((done) => {
      $("ask-title").textContent = title;
      $("ask-text").textContent = text;
      $("ask-yes").textContent = yes;
      $("ask-yes").className = "btn " + (danger ? "danger" : "primary");
      const box = $("ask");
      const close = (value) => {
        box.close();
        done(value);
      };
      $("ask-yes").onclick = () => close(true);
      $("ask-no").onclick = () => close(false);
      box.oncancel = () => done(false);
      box.showModal();
    });
  }

  // 返回 { status, body }；其余错误直接抛出。
  async function call(path, method = "GET", value) {
    const init = { method };
    if (value !== undefined) Object.assign(init, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const r = await anypath.local(path, init);
    let body = null;
    try {
      body = r.body ? JSON.parse(r.body) : null;
    } catch {}
    return { status: r.status, body };
  }
  const errorOf = (r) => said(r.body && r.body.error) || tr("操作失败");

  // 改动设置的请求都返回最新状态。
  async function change(path, method, value, done) {
    if (busy) return false;
    busy = true;
    try {
      const r = await call(path, method, value);
      if (r.status !== 200) {
        toast(errorOf(r), "error");
        return false;
      }
      state = r.body;
      draw();
      if (done) toast(done);
      return true;
    } catch (e) {
      toast(said(e) || tr("操作失败"), "error");
      return false;
    } finally {
      busy = false;
    }
  }

  const using = () => state.proxy.own || state.proxy.host;

  function draw() {
    const { own, host } = state.proxy;
    if (document.activeElement !== $("proxy")) $("proxy").value = own.replace(/^http:\/\//, "");
    $("proxy-hint").textContent = own
      ? tr("应用和快捷方式都使用这个地址。只支持无需认证的 HTTP 代理。")
      : host
        ? tr("没有填写，正在沿用 AnyPath 的代理 {0}。", host.replace(/^http:\/\//, ""))
        : tr("还没有代理地址，填写后才能启动。只支持无需认证的 HTTP 代理，例如 127.0.0.1:7890。");
    $("apps-empty").hidden = state.apps.length > 0;
    $("apps").replaceChildren(
      ...state.apps.map((a) => {
        const how = a.kind === "terminal" ? [tr("终端"), a.command || tr("不执行命令")] : [a.path, [a.flag && tr("启动参数"), a.env && tr("环境变量")].filter(Boolean).join(" + ")];
        const button = (text, label, run, style = "") => {
          const b = el("button", { type: "button", className: "btn " + style, textContent: text, onclick: run });
          b.setAttribute("aria-label", `${label} · ${a.name}`);
          return b;
        };
        return el(
          "li",
          {},
          iconOf(a),
          el(
            "div",
            { className: "name" },
            el("strong", { textContent: a.name }),
            el("small", { textContent: how.join(" · ") }),
            ...((state.flagMissing || []).includes(a.id)
              ? [
                  el(
                    "small",
                    { className: "warn" },
                    tr("这是 Electron / Chromium 内核的应用，只设环境变量时界面不会走代理。"),
                    button(tr("加上启动参数"), tr("加上启动参数"), () =>
                      change(`apps/${a.id}`, "PUT", { ...a, flag: true }, tr("已为「{0}」加上启动参数，下次启动生效", a.name)),
                    "link"),
                  ),
                ]
              : []),
          ),
          button(tr("启动"), tr("启动"), () => launch(a), "primary"),
          a.shortcut
            ? button(tr("删除快捷方式"), tr("删除快捷方式"), () => change(`apps/${a.id}/shortcut`, "DELETE", undefined, tr("已删除桌面快捷方式")))
            : button(tr("创建桌面快捷方式"), tr("创建桌面快捷方式"), () => change(`apps/${a.id}/shortcut`, "POST", undefined, tr("桌面上已创建「{0}（代理）」", a.name))),
          button(tr("修改"), tr("修改"), () => openForm(a.kind, a)),
          button(tr("移除"), tr("移除"), () => remove(a)),
        );
      }),
    );
  }

  async function launch(a, restart = false) {
    if (busy) return;
    if (!using()) return toast(tr("请先填写代理地址"), "error");
    busy = true;
    let r;
    try {
      r = await call(`apps/${a.id}/launch`, "POST", { restart });
    } catch (e) {
      return toast(said(e) || tr("操作失败"), "error");
    } finally {
      busy = false;
    }
    if (r.status === 200) return toast(a.kind === "terminal" ? tr("已打开「{0}」", a.name) : tr("已经代理启动「{0}」", a.name));
    if (r.status === 409 && r.body && r.body.running && !restart) {
      const yes = await ask(tr("「{0}」已在运行", a.name), tr("需要退出后重新打开才会走代理。应用里未保存的内容可能丢失。"), tr("退出并重新打开"), true);
      if (yes) return launch(a, true);
      return;
    }
    toast(errorOf(r), "error");
  }

  async function remove(a) {
    const text = a.shortcut ? tr("它的桌面快捷方式也会删除。应用本身不受影响。") : tr("应用本身不受影响。");
    if (await ask(tr("移除「{0}」？", a.name), text, tr("移除"), true)) change(`apps/${a.id}`, "DELETE", undefined, tr("已移除「{0}」", a.name));
  }

  // ---- 表单 ----
  function show(form) {
    $("home").hidden = form;
    $("form").hidden = !form;
    scrollTo(0, 0);
  }

  function drawFound() {
    const word = $("search").value.trim().toLowerCase();
    const list = (installed || []).filter((f) => !word || f.name.toLowerCase().includes(word));
    $("found").replaceChildren(
      ...list.slice(0, 200).map((f) =>
        el(
          "li",
          {},
          el(
            "button",
            {
              type: "button",
              onclick: () => {
                $("f-name").value = f.name;
                $("f-path").value = f.path;
                $("f-args").value = f.args || "";
                $("f-flag").checked = f.flag;
                $("f-env").checked = true;
                touched = true;
                $("f-name").focus();
              },
            },
            el("span", { textContent: f.name }),
            el("small", { textContent: f.path }),
          ),
        ),
      ),
    );
    $("found-hint").textContent =
      installed === null
        ? tr("正在读取本机应用…")
        : list.length
          ? tr("点一个应用填入下面的内容；没找到可以直接填写路径。")
          : installed.length
            ? tr("没有匹配的应用，可以直接填写路径。")
            : tr("没有读到本机应用，请直接填写路径。");
  }

  async function openForm(k, a = null) {
    kind = k;
    editing = a;
    touched = !!a;
    const terminal = kind === "terminal";
    $("form-title").textContent = a ? tr("修改「{0}」", a.name) : terminal ? tr("添加终端") : tr("添加应用");
    $("form-save").textContent = a ? tr("保存") : tr("添加");
    $("pick").hidden = terminal || !!a;
    for (const id of ["l-path", "l-args", "l-flag", "l-env"]) $(id).hidden = terminal;
    $("l-command").hidden = !terminal;
    $("f-name").value = a ? a.name : terminal ? tr("代理终端") : "";
    $("f-path").value = a ? a.path || "" : "";
    $("f-args").value = a ? a.args || "" : "";
    $("f-command").value = a ? a.command || "" : "";
    $("f-flag").checked = a ? a.flag : false;
    $("f-env").checked = a ? a.env : true;
    $("path-hint").textContent =
      state.platform === "windows" ? tr("程序的完整路径，例如 C:\\Program Files\\App\\App.exe") : tr("应用的完整路径，例如 /Applications/Discord.app");
    $("search").value = "";
    $("form-error").hidden = true;
    show(true);
    if (terminal || a) return $("f-name").focus();
    drawFound();
    if (installed === null) {
      try {
        const r = await call("installed");
        installed = r.status === 200 ? r.body : [];
      } catch {
        installed = [];
      }
      drawFound();
    }
    $("search").focus();
  }

  // 手动填的路径：由程序看它是不是 Electron、Chromium。
  async function inspect() {
    const path = $("f-path").value.trim();
    if (touched || !path) return;
    try {
      const r = await call("inspect", "POST", { path, args: $("f-args").value });
      if (r.status === 200 && !touched) $("f-flag").checked = r.body.flag;
    } catch {}
  }

  async function save() {
    if (busy) return;
    const value = {
      kind,
      name: $("f-name").value,
      path: $("f-path").value,
      args: $("f-args").value,
      command: $("f-command").value,
      flag: $("f-flag").checked,
      env: $("f-env").checked,
    };
    busy = true;
    try {
      const r = await call(editing ? `apps/${editing.id}` : "apps", editing ? "PUT" : "POST", value);
      if (r.status !== 200) {
        $("form-error").textContent = errorOf(r);
        $("form-error").hidden = false;
        return;
      }
      state = r.body;
      draw();
      show(false);
      toast(editing ? tr("已保存") : tr("已添加「{0}」", value.name.trim()));
    } catch (e) {
      $("form-error").textContent = said(e) || tr("操作失败");
      $("form-error").hidden = false;
    } finally {
      busy = false;
    }
  }

  const saveProxy = async () => {
    if (await change("proxy", "PUT", { address: $("proxy").value }, $("proxy").value.trim() ? tr("已保存代理地址") : tr("已清除，沿用 AnyPath 的代理"))) $("proxy").blur();
  };
  $("proxy-save").onclick = saveProxy;
  // 用 addEventListener：on* 处理函数返回 false 会拦掉按键。
  const onEnter = (id, run) => $(id).addEventListener("keydown", (e) => e.key === "Enter" && run());
  onEnter("proxy", saveProxy);
  $("add-app").onclick = () => openForm("app");
  $("add-terminal").onclick = () => openForm("terminal");
  $("form-cancel").onclick = () => show(false);
  $("form-save").onclick = save;
  $("search").oninput = drawFound;
  $("f-path").onchange = inspect;
  $("f-flag").onchange = () => (touched = true);
  for (const id of ["f-name", "f-path", "f-args", "f-command"]) onEnter(id, save);

  (async () => {
    const info = await anypath.ready;
    if (!info.local) {
      // 电脑上没有程序：还在下载，或启动失败（插件中心会显示原因）。
      if (info.platform === "windows" || info.platform === "macos") $("unsupported").textContent = tr("插件程序还没有就绪，请稍后重新打开。");
      return ($("unsupported").hidden = false);
    }
    try {
      const r = await call("state");
      if (r.status !== 200) throw Error(errorOf(r));
      state = r.body;
    } catch (e) {
      $("failed").textContent = tr("无法读取设置：{0}", (said(e) || tr("插件程序没有响应")));
      return ($("failed").hidden = false);
    }
    draw();
    $("home").hidden = false;
  })();
})();
