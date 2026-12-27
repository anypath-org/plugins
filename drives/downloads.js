// 自动下载：把网盘目录下载到本机文件夹的任务，与本机网盘一样只经
// anypath.local 到达本机程序。
(() => {
  const $ = (id) => document.getElementById(id);
  const { only, select, button } = window.localPage;
  const kinds = [
    ["", tr("全部文件")],
    ["video", tr("视频和字幕")],
    ["audio", tr("音频")],
    ["image", tr("图片")],
    ["document", tr("文档")],
    ["custom", tr("指定扩展名")],
  ];
  const periods = [
    [5, tr("每 5 分钟")],
    [15, tr("每 15 分钟")],
    [30, tr("每 30 分钟")],
    [60, tr("每小时")],
    [180, tr("每 3 小时")],
    [720, tr("每 12 小时")],
    [1440, tr("每天")],
  ];
  const period = (n) => periods.find(([v]) => v === n)?.[1] || tr("每 {0} 分钟", n);
  const ways = [
    [false, tr("只下载新文件"), tr("每个文件下载一次。网盘上改了或删了，本地不变；本地删掉的不再下载。")],
    [true, tr("与网盘保持一致"), tr("网盘上改了就更新，删了本地也删除，只跟着网盘的变化走，本地删掉的不会补回。被替换和删掉的本地文件无法找回。")],
  ];
  const MB = 1024 * 1024;
  let drives = [];
  let tasks = [];
  let editing = null;
  let busy = false;
  let timer;

  async function request(path, method, value) {
    const r = await anypath.local(path, {
      method,
      ...(value && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }),
    });
    const body = r.body ? JSON.parse(r.body) : null;
    if (r.status >= 400) throw Error(said(body && body.error) || tr("操作失败"));
    return body;
  }
  async function call(path, method, value) {
    tasks = (await request(path, method, value)).downloads;
    render();
    watch();
  }
  async function act(path, method, done) {
    try {
      await call("downloads/" + path, method);
      if (done) toast(done);
    } catch (e) {
      toast(said(e), "error");
    }
  }

  // ---- 任务列表 ----
  const place = (t) => (t.driveName || tr("已移除的网盘")) + (t.dir ? " / " + t.dir.replaceAll("/", " / ") : "");
  function about(t) {
    const size = [t.min ? tr("不小于 {0}", formatSize(t.min)) : "", t.max ? tr("不大于 {0}", formatSize(t.max)) : ""];
    const kind = t.kind === "custom" ? t.ext.join(tr("、")) : t.kind ? kinds.find(([k]) => k === t.kind)[1] : "";
    return [t.mirror ? tr("与网盘保持一致") : tr("只下载新文件"), period(t.every), kind, ...size].filter(Boolean).join(" · ");
  }

  const rows = new Map(); // 任务 → { key, node, status, bar, at, got, speed }
  function row(t) {
    const key = JSON.stringify([{ ...t, now: undefined }, !!t.now]);
    const old = rows.get(t.id);
    const keep = old?.key === key ? old : null;
    const r = keep || { key };
    if (!keep) {
      r.status = el("small");
      r.bar = el("progress", { max: 1, value: 0, ariaLabel: tr("下载进度") });
      const name = place(t);
      const failed = t.last.failed || [];
      r.node = el(
        "li",
        {},
        el(
          "div",
          { className: "task" },
          el("b", { textContent: name + " → " + t.local }),
          el("small", { textContent: about(t) }),
          r.status,
          r.bar,
          failed.length && !t.paused
            ? el(
                "details",
                {},
                el("summary", { textContent: tr("{0} 个没有下载成功，会自动重试", t.last.fails) }),
                el("ul", {}, ...failed.map((f) => el("li", { textContent: tr("{0}：{1}", f.path, said(f.error)) }))),
              )
            : null,
        ),
        t.paused || t.now ? null : button(tr("立即检查"), tr("立即检查 · {0}", name), () => act(t.id + "/check", "POST")),
        t.paused
          ? button(tr("继续"), tr("继续 · {0}", name), () => act(t.id + "/resume", "POST", tr("已继续")))
          : button(tr("暂停"), tr("暂停 · {0}", name), () => act(t.id + "/pause", "POST", tr("已暂停"))),
        button(tr("修改"), tr("修改 · {0}", name), () => form(t)),
        button(tr("移除"), tr("移除 · {0}", name), () => remove(t)),
      );
      if (old?.node.querySelector("details")?.open && r.node.querySelector("details")) r.node.querySelector("details").open = true;
      rows.set(t.id, r);
    }
    progress(t, r, old);
    return r.node;
  }

  function progress(t, r, old) {
    const n = t.now;
    r.bar.hidden = !(n?.phase === "download" && n.files);
    let text,
      bad = false;
    if (t.paused) {
      text = said(t.note) || tr("已暂停");
      bad = !!t.note;
    } else if (n?.phase === "download" && n.files) {
      const now = Date.now();
      const was = old?.at ? old : null;
      if (!was || n.got < was.got) Object.assign(r, { at: now, got: n.got, speed: 0 });
      else if (now - was.at >= 1000) Object.assign(r, { at: now, got: n.got, speed: ((n.got - was.got) * 1000) / (now - was.at) });
      else Object.assign(r, { at: was.at, got: was.got, speed: was.speed });
      r.bar.value = n.bytes ? n.got / n.bytes : 0;
      text = [
        tr("正在下载 {0}/{1}", Math.min(n.done + 1, n.files), n.files),
        formatSize(n.got) + " / " + formatSize(n.bytes),
        r.speed ? formatSize(Math.round(r.speed)) + "/s" : "",
        (n.current || []).map((p) => p.split("/").pop()).join(tr("、")),
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (n) {
      text = n.files ? tr("正在检查，已找到 {0} 个文件", n.files) : tr("正在检查…");
    } else if (t.last.error) {
      text = said(t.last.error);
      bad = true;
    } else if (t.last.checked) {
      const got = t.last.got ? tr("下载了 {0} 个文件", t.last.got) : tr("没有新文件");
      text = tr("{0} 检查，{1}{2}", shortTime(t.last.checked), got, (t.last.removed ? tr("，删除 {0} 个", t.last.removed) : ""));
    } else text = tr("等待检查");
    if (r.status.textContent !== text) r.status.textContent = text;
    r.status.className = bad ? "bad" : "";
  }

  function render() {
    for (const id of rows.keys()) if (!tasks.some((t) => t.id === id)) rows.delete(id);
    const nodes = tasks.map(row);
    const list = $("downloads");
    // 未变的行不重新插入，以免丢失焦点。
    if (nodes.length !== list.children.length || nodes.some((n, i) => n !== list.children[i])) list.replaceChildren(...nodes);
    $("downloads-empty").hidden = tasks.length > 0;
    $("downloads-empty").textContent = drives.length ? tr("还没有自动下载任务。") : tr("先添加网盘，再设置自动下载。");
    $("download-add").disabled = !drives.length;
  }

  // 页面可见时跟踪进度：下载中每秒，其他时候每 10 秒。
  function watch() {
    clearTimeout(timer);
    if (!tasks.length) return;
    timer = setTimeout(
      async () => {
        if ($("local").hidden) return;
        try {
          await call("downloads", "GET");
        } catch {
          watch();
        }
      },
      tasks.some((t) => t.now) || tasks.some((t) => !t.paused && !t.last.checked) ? 1000 : 10000,
    );
  }

  async function remove(t) {
    const ok = await ask(
      tr("移除这个自动下载任务？"),
      tr("不再下载「{0}」，已下载的文件保留在 {1}。", place(t), t.local),
      [[tr("取消"), false, "plain"], [tr("移除"), true, "danger"]],
    );
    if (!ok) return;
    await act(t.id, "DELETE", tr("已移除"));
  }

  // ---- 添加与修改 ----
  let draft;
  function form(t) {
    editing = t || null;
    // 程序省略为空的项。
    draft = { drive: drives[0].id, dir: "", local: "", mirror: false, later: false, every: 15, kind: "", ext: [], min: 0, max: 0, ...t };
    only("download-form");
    $("download-title").textContent = t ? tr("修改自动下载") : tr("添加自动下载");
    $("download-save").textContent = t ? tr("保存") : tr("添加并开始");
    $("download-error").hidden = true;
    fields();
  }
  function close() {
    editing = null;
    chooser = null;
    only();
  }

  const labelled = (label, node) => el("label", {}, el("span", { textContent: label }), node);
  function text(label, value, set, hint) {
    const node = el("input", { type: "text", ariaLabel: label, value: value || "", placeholder: hint || "", autocomplete: "off" });
    node.spellcheck = false;
    node.oninput = () => set(node.value);
    node.onkeydown = (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      save();
    };
    return node;
  }
  const pick = (label, options, value, set) => {
    const node = select(label, options, value);
    node.onchange = () => set(node.value);
    return node;
  };
  // 大小以 MB 填写。
  const megabytes = (label, key) => {
    const node = text(label, draft[key] ? String(+(draft[key] / MB).toFixed(2)) : "", (v) => (draft[key] = v.trim() ? Math.round(Number(v) * MB) : 0), tr("不限"));
    node.inputMode = "decimal";
    return labelled(label, node);
  };

  function fields() {
    const dir = text(tr("网盘目录"), draft.dir, (v) => (draft.dir = v), tr("不填则为整个网盘"));
    const local = text(tr("本地文件夹"), draft.local, (v) => (draft.local = v), tr("这台电脑上的文件夹"));
    const modes = el("div", { className: "kinds" });
    modes.setAttribute("role", "radiogroup");
    modes.setAttribute("aria-label", tr("下载方式"));
    for (const [value, name, hint] of ways) {
      const node = button("", name, () => ((draft.mirror = value), fields()), "");
      node.append(el("b", { textContent: name }), el("small", { textContent: hint }));
      node.setAttribute("role", "radio");
      node.setAttribute("aria-checked", String(draft.mirror === value));
      modes.append(node);
    }
    const later = el("input", { type: "checkbox", checked: !!draft.later });
    later.onchange = () => (draft.later = later.checked);
    const every = periods.some(([v]) => v === draft.every) ? periods : [...periods, [draft.every, period(draft.every)]];
    $("download-fields").replaceChildren(
      ...[
        labelled(
          tr("网盘"),
          pick(
            tr("网盘"),
            drives.map((d) => [d.id, d.name]),
            draft.drive,
            (v) => {
              Object.assign(draft, { drive: v, dir: "" });
              chooser = null;
              fields();
            },
          ),
        ),
        labelled(tr("网盘目录"), el("div", { className: "with-button" }, dir, button(tr("选择…"), tr("选择网盘目录"), () => browse(draft.dir)))),
        chooser,
        labelled(tr("本地文件夹"), el("div", { className: "with-button" }, local, button(tr("选择…"), tr("选择本地文件夹"), folder))),
        modes,
        draft.mirror ? null : el("label", { className: "check" }, later, el("span", { textContent: tr("不下载目录里现有的文件，只下载以后新增的") })),
        el(
          "div",
          { className: "pair" },
          labelled(tr("检查间隔"), pick(tr("检查间隔"), every, draft.every, (v) => (draft.every = Number(v)))),
          labelled(tr("文件类型"), pick(tr("文件类型"), kinds, draft.kind || "", (v) => ((draft.kind = v), fields()))),
        ),
        draft.kind === "custom"
          ? labelled(tr("扩展名"), text(tr("扩展名"), (draft.ext || []).join(tr("、")), (v) => (draft.ext = v.split(/[\s,，、;；]+/).filter(Boolean)), tr("例如 mp4、mkv")))
          : null,
        el("div", { className: "pair" }, megabytes(tr("最小（MB）"), "min"), megabytes(tr("最大（MB）"), "max")),
      ].filter(Boolean),
    );
  }

  async function folder() {
    try {
      const dir = await anypath.pickDirectory();
      if (!dir) return;
      draft.local = dir;
      fields();
    } catch (e) {
      toast(said(e), "error");
    }
  }

  // 逐层选择网盘目录。
  let chooser = null;
  async function browse(path) {
    path = path.replace(/^\/+|\/+$/g, "");
    const drive = draft.drive;
    const list = el("ul", { ariaLabel: tr("网盘文件夹") });
    const state = el("p", { className: "hint", textContent: tr("正在读取…") });
    const box = el(
      "div",
      { className: "chooser" },
      el("p", {}, el("b", { textContent: drives.find((d) => d.id === drive)?.name + (path ? " / " + path.replaceAll("/", " / ") : "") })),
      state,
      list,
      el(
        "div",
        { className: "actions" },
        button(tr("取消"), tr("取消选择目录"), () => ((chooser = null), fields())),
        button(
          path ? tr("选这个目录") : tr("选整个网盘"),
          path ? tr("选这个目录") : tr("选整个网盘"),
          () => {
            draft.dir = path;
            chooser = null;
            fields();
          },
          "btn primary",
        ),
      ),
    );
    chooser = box;
    fields();
    const go = (name, to, mark) => el("li", {}, el("button", { type: "button", on: { click: () => browse(to) } }, icon(mark), el("span", { textContent: name })));
    if (path) list.append(go(tr("上一级"), path.split("/").slice(0, -1).join("/"), "back"));
    try {
      const { folders } = await request("folders", "POST", { drive, path });
      state.textContent = tr("里面没有文件夹");
      state.hidden = folders.length > 0;
      list.append(...folders.map((n) => go(n, path ? path + "/" + n : n, "dir")));
    } catch (e) {
      state.className = "form-error";
      state.textContent = said(e);
    }
  }

  async function save() {
    if (busy) return;
    const problem = (text) => {
      $("download-error").textContent = text;
      $("download-error").hidden = false;
      $("download-save").scrollIntoView({ block: "nearest" });
    };
    if (!(draft.min >= 0) || !(draft.max >= 0)) return problem(tr("大小请填写数字"));
    const { drive, dir, local, mirror, later, every, kind, ext, min, max } = draft;
    const value = { drive, dir: dir.trim(), local: local.trim(), mirror: !!mirror, later: !!later && !mirror, every, kind: kind || "", ext, min, max };
    busy = true;
    $("download-save").disabled = true;
    $("download-error").hidden = true;
    try {
      const was = editing;
      await call(was ? "downloads/" + was.id : "downloads", was ? "PUT" : "POST", value);
      toast(was ? tr("已保存") : tr("已添加，开始检查"));
      close();
    } catch (e) {
      problem(said(e));
    } finally {
      busy = false;
      $("download-save").disabled = false;
    }
  }

  $("download-add").onclick = () => form();
  $("download-cancel").onclick = () => busy || close();
  $("download-save").onclick = save;

  window.downloadsPage = {
    count: (drive) => tasks.filter((t) => t.drive === drive).length,
    async load(list) {
      drives = list;
      try {
        await call("downloads", "GET");
      } catch (e) {
        toast(said(e), "error");
      }
    },
  };
})();
