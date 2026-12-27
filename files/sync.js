// 同步到本机（只属于「文件」）：把其他电脑共享的文件夹单向同步到本机文件夹。
// 任务由本机程序执行，界面只经 anypath.local 读写 /local/sync。
(() => {
  const $ = (id) => document.getElementById(id);
  let tasks = [];
  let peers = true; // 设备程序能替插件程序访问其他设备
  let enabled = false; // 本机程序在运行并支持同步
  let timer;

  async function request(path, method = "GET", value) {
    const r = await anypath.local("sync" + (path ? "/" + path : ""), {
      method,
      ...(value && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }),
    });
    const body = r.body ? JSON.parse(r.body) : null;
    if (r.status >= 400) throw Error(said(body && body.error) || tr("操作失败"));
    return body;
  }

  // 有任务时每 2 秒读一次状态，页面不可见时停下。
  async function poll() {
    clearTimeout(timer);
    try {
      const r = await request("");
      tasks = r.tasks;
      peers = r.peers;
      enabled = true;
    } catch {
      enabled = false;
      tasks = [];
    }
    draw();
    if (enabled && !document.hidden) timer = setTimeout(poll, tasks.length ? 2000 : 30000);
  }
  document.addEventListener("visibilitychange", () => document.hidden || poll());

  async function act(t, path, method, done, value) {
    try {
      await request(t.id + (path ? "/" + path : ""), method, value);
      if (done) toast(done);
    } catch (e) {
      toast(said(e), "error");
    }
    await poll();
  }

  // ---- 状态文字 ----
  const folderName = (t) => t.local.split(/[\\/]/).filter(Boolean).pop() || t.local;
  function ago(ms) {
    if (!ms) return "";
    const s = (Date.now() - ms) / 1000;
    if (s < 60) return tr("刚刚");
    if (s < 3600) return tr("{0} 分钟前", Math.floor(s / 60));
    return shortTime(ms);
  }
  // [文字, 是否需要注意]
  function status(t) {
    const c = t.conflicts.length;
    const also = c && t.state !== "idle" ? tr(" · 冲突 {0} 个", c) : "";
    switch (t.state) {
      case "paused":
        return [tr("已暂停{0}", also), false];
      case "offline":
        return [tr("等待对方上线{0}", also), false];
      case "space":
        return [tr("已暂停：空间不足{0}", also), true];
      case "error":
        return [(t.message || tr("同步出错")) + also, true];
      case "syncing":
        return [(t.pending ? tr("正在同步 {0} 个", t.pending) : tr("正在检查…")) + also, false];
    }
    if (c) return [tr("冲突 {0} 个", c), true];
    return [tr("已同步 · {0}", (ago(t.last) || tr("刚刚"))), false];
  }

  function draw() {
    drawNav();
    drawSection();
    window.afterShow();
  }

  // ---- 左侧：一项「同步到本机」，标出需要注意的状态 ----
  function brief(t) {
    const c = t.conflicts.length;
    switch (t.state) {
      case "space":
        return [tr("空间不足"), true];
      case "error":
        return [tr("同步出错"), true];
    }
    if (c) return [tr("冲突 {0} 个", c), true];
    switch (t.state) {
      case "paused":
        return [tr("已暂停"), false];
      case "offline":
        return [tr("等待对方上线"), false];
      case "syncing":
        return [tr("正在同步"), false];
    }
    return [tr("已同步"), false];
  }
  function drawNav() {
    const open = $("sync-open");
    open.hidden = !enabled;
    let [text, bad] = ["", false];
    if (tasks.length === 1) [text, bad] = brief(tasks[0]);
    else if (tasks.length) {
      const all = tasks.map(brief);
      [text, bad] = all.find(([, b]) => b) || all.find(([t]) => t === tr("正在同步")) || [tr("{0} 个", tasks.length), false];
    }
    const note = $("sync-note");
    if (note.textContent !== text) note.textContent = text;
    note.className = "note" + (bad ? " bad" : "");
    open.setAttribute("aria-label", tr("同步到本机 · {0}", (text || tr("没有任务"))));
  }

  // ---- 本机设置页：任务详情 ----
  const rows = new Map(); // 任务 → { key, node, status, bar }
  const kinds = {
    modified: tr("两边都改了"),
    exists: tr("同步前本机已有不同的同名文件"),
    deleted: tr("对方已删除，本机改过"),
  };
  const button = (text, label, onclick, className = "btn") =>
    el("button", { type: "button", className, ariaLabel: label, textContent: text, on: { click: onclick } });

  function row(t) {
    const key = JSON.stringify([t.source, t.local, t.state === "paused", t.conflicts, t.skipped, t.poll]);
    const old = rows.get(t.id);
    const r = old?.key === key ? old : { key };
    if (r !== old) {
      r.status = el("small");
      r.bar = el("progress", { max: 1, value: 0, ariaLabel: tr("同步进度") });
      const name = t.source;
      const conflicts = t.conflicts.map((c) => {
        const file = c.path.split("/").pop();
        return el(
          "li",
          {},
          el("span", { className: "file", textContent: c.path }),
          el("small", { textContent: kinds[c.kind] || "" }),
          button(c.kind === "deleted" ? tr("删除本机文件") : tr("用对方版本"), c.kind === "deleted" ? tr("删除本机文件 · {0}", file) : tr("用对方版本 · {0}", file), () =>
            theirs(t, c, file),
          ),
          button(tr("保留本机"), tr("保留本机 · {0}", file), () => act(t, "resolve", "POST", tr("已保留本机版本"), { path: c.path, use: "local" })),
        );
      });
      const paused = t.state === "paused";
      r.node = el(
        "li",
        { id: "sync-" + t.id },
        el(
          "div",
          { className: "sync-task-info" },
          el("b", { textContent: folderName(t) }),
          el("small", { className: "path", textContent: tr("来自 {0} · 保存到 {1}", name, t.local) }),
          r.status,
          t.poll ? el("small", { textContent: tr("对方无法实时通知，每分钟检查一次（{0}）", t.poll) }) : null,
          r.bar,
          conflicts.length
            ? el(
                "details",
                { open: true },
                el("summary", { textContent: tr("冲突 {0} 个：本机文件保持不变，等你决定", conflicts.length) }),
                el("ul", { className: "conflicts" }, ...conflicts),
              )
            : null,
          t.skipped.length
            ? el(
                "details",
                {},
                el("summary", { textContent: tr("{0} 个文件无法保存到本机，已跳过", t.skipped.length) }),
                el("ul", {}, ...t.skipped.map((s) => el("li", { textContent: tr("{0}：{1}", s.path, said(s.reason)) }))),
              )
            : null,
        ),
        el(
          "div",
          { className: "sync-task-actions" },
          paused
            ? button(tr("继续"), tr("继续 · {0}", name), () => act(t, "resume", "POST", tr("已继续")))
            : iconButton("refresh", tr("立即检查 · {0}", name), () => act(t, "check", "POST", tr("正在检查"))),
          iconButton("more", tr("更多 · {0}", name), () =>
            sheet(folderName(t), tr("来自 {0}", name), [
              paused ? ["play", tr("继续"), () => act(t, "resume", "POST", tr("已继续"))] : ["pause", tr("暂停"), () => act(t, "pause", "POST", tr("已暂停"))],
              ["trash", tr("删除任务"), () => remove(t), { danger: true }],
            ]),
          ),
        ),
      );
      rows.set(t.id, r);
    }
    const [text, bad] = status(t);
    const extra = t.state === "syncing" && t.bytes ? " · " + formatSize(t.got) + " / " + formatSize(t.bytes) : "";
    if (r.status.textContent !== text + extra) r.status.textContent = text + extra;
    r.status.className = bad ? "bad" : "";
    r.bar.hidden = !(t.state === "syncing" && t.bytes);
    if (t.bytes) r.bar.value = t.got / t.bytes;
    return r.node;
  }

  function drawSection() {
    $("syncs-empty").hidden = tasks.length > 0;
    for (const id of rows.keys()) if (!tasks.some((t) => t.id === id)) rows.delete(id);
    const nodes = tasks.map(row);
    const list = $("syncs");
    // 未变的行不重新插入，以免丢失焦点。
    if (nodes.length !== list.children.length || nodes.some((n, i) => n !== list.children[i])) list.replaceChildren(...nodes);
  }

  // 本机版本被删除或替换后无法找回，先确认。
  async function theirs(t, c, file) {
    const gone = c.kind === "deleted";
    const title = gone ? tr("删除本机文件？") : tr("用对方版本？");
    const ok = await ask(
      title,
      gone
        ? tr("对方已删除「{0}」，本机改过的这个文件也会被删除，无法找回。", file)
        : tr("本机改过的「{0}」会被对方的版本替换，无法找回。", file),
      [[tr("取消"), false, "plain"], [gone ? tr("删除") : tr("用对方版本"), true, "danger"]],
    );
    if (ok) await act(t, "resolve", "POST", gone ? tr("已删除本机文件") : tr("正在换成对方的版本"), { path: c.path, use: "remote" });
  }

  async function remove(t) {
    const ok = await ask(
      tr("删除同步任务？"),
      tr("不再同步「{0}」。本机文件夹 {1} 中的文件保持原样。", t.source, t.local),
      [[tr("取消"), false, "plain"], [tr("删除任务"), true, "danger"]],
    );
    if (!ok) return;
    await act(t, "", "DELETE", tr("已删除同步任务，本机文件保持原样"));
  }

  // ---- 浏览时：「同步到本机」 ----
  window.afterShow = () => {
    const d = state.device;
    $("sync-here").hidden = !(enabled && !state.local && d && !d.self && state.share && d.online && state.status !== "offline");
  };

  let draft = null;
  $("sync-here").onclick = async () => {
    if (!peers) {
      await ask(tr("需要更新 AnyPath"), tr("同步需要设备程序替「文件」访问其他设备。请先更新 AnyPath 到最新版本，再回来同步。"), [[tr("知道了"), true]]);
      return;
    }
    draft = {
      device: state.device.id,
      deviceName: state.device.name,
      share: state.share.name,
      path: state.path,
    };
    $("sync-from").textContent = [draft.deviceName, draft.share, ...(draft.path ? draft.path.split("/") : [])].join(" / ");
    $("sync-local").value = "";
    $("sync-error").hidden = true;
    $("sync-dialog").hidden = false;
    $("sync-pick").focus();
  };
  const close = () => {
    $("sync-dialog").hidden = true;
    draft = null;
  };
  $("sync-cancel").onclick = close;
  $("sync-pick").onclick = async () => {
    try {
      const dir = await anypath.pickDirectory();
      if (dir) {
        $("sync-local").value = dir;
        $("sync-error").hidden = true;
      }
    } catch (e) {
      toast(said(e), "error");
    }
  };
  let starting = false;
  async function start() {
    if (!draft || starting) return;
    const local = $("sync-local").value.trim();
    const problem = (text) => {
      $("sync-error").textContent = text;
      $("sync-error").hidden = false;
    };
    if (!local) return problem(tr("请先选择本机文件夹"));
    starting = true;
    $("sync-start").disabled = true;
    try {
      await request("", "POST", { ...draft, local });
      close();
      toast(tr("已开始同步到 {0}", local));
      await poll();
    } catch (e) {
      problem(said(e));
    } finally {
      starting = false;
      $("sync-start").disabled = false;
    }
  }
  $("sync-start").onclick = start;
  $("sync-local").oninput = () => ($("sync-error").hidden = true);
  $("sync-local").onkeydown = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    start();
  };

  anypath.ready.then((info) => {
    if (info.local === true) poll();
  });
})();
