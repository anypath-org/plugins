// 自动下载：把网盘目录下载到本机文件夹的任务，与本机网盘一样只经
// anypath.local 到达本机程序。
(() => {
  const $ = (id) => document.getElementById(id);
  const { only, select, button } = window.localPage;
  const kinds = [
    ["", "全部文件"],
    ["video", "视频和字幕"],
    ["audio", "音频"],
    ["image", "图片"],
    ["document", "文档"],
    ["custom", "指定扩展名"],
  ];
  const periods = [
    [5, "每 5 分钟"],
    [15, "每 15 分钟"],
    [30, "每 30 分钟"],
    [60, "每小时"],
    [180, "每 3 小时"],
    [720, "每 12 小时"],
    [1440, "每天"],
  ];
  const period = (n) => periods.find(([v]) => v === n)?.[1] || "每 " + n + " 分钟";
  const ways = [
    [false, "只下载新文件", "每个文件下载一次。网盘上改了或删了，本地不变；本地删掉的不再下载。"],
    [true, "与网盘保持一致", "网盘上改了就更新，删了就移走，只跟着网盘的变化走，本地删掉的不会补回。被替换和移走的文件进本地回收站。"],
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
    if (r.status >= 400) throw Error((body && body.error) || "操作失败");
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
      toast(e.message, "error");
    }
  }

  // ---- 任务列表 ----
  const place = (t) => (t.driveName || "已移除的网盘") + (t.dir ? " / " + t.dir.replaceAll("/", " / ") : "");
  function about(t) {
    const size = [t.min ? "不小于 " + formatSize(t.min) : "", t.max ? "不大于 " + formatSize(t.max) : ""];
    const kind = t.kind === "custom" ? t.ext.join("、") : t.kind ? kinds.find(([k]) => k === t.kind)[1] : "";
    return [t.mirror ? "与网盘保持一致" : "只下载新文件", period(t.every), kind, ...size].filter(Boolean).join(" · ");
  }

  const rows = new Map(); // 任务 → { key, node, status, bar, at, got, speed }
  function row(t) {
    const key = JSON.stringify([{ ...t, now: undefined }, !!t.now]);
    const old = rows.get(t.id);
    const keep = old?.key === key ? old : null;
    const r = keep || { key };
    if (!keep) {
      r.status = el("small");
      r.bar = el("progress", { max: 1, value: 0, ariaLabel: "下载进度" });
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
                el("summary", { textContent: t.last.fails + " 个没有下载成功，会自动重试" }),
                el("ul", {}, ...failed.map((f) => el("li", { textContent: f.path + "：" + f.error }))),
              )
            : null,
        ),
        t.paused || t.now ? null : button("立即检查", "立即检查 · " + name, () => act(t.id + "/check", "POST")),
        t.paused
          ? button("继续", "继续 · " + name, () => act(t.id + "/resume", "POST", "已继续"))
          : button("暂停", "暂停 · " + name, () => act(t.id + "/pause", "POST", "已暂停")),
        button("修改", "修改 · " + name, () => form(t)),
        button("移除", "移除 · " + name, () => remove(t)),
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
      text = t.note || "已暂停";
      bad = !!t.note;
    } else if (n?.phase === "download" && n.files) {
      const now = Date.now();
      const was = old?.at ? old : null;
      if (!was || n.got < was.got) Object.assign(r, { at: now, got: n.got, speed: 0 });
      else if (now - was.at >= 1000) Object.assign(r, { at: now, got: n.got, speed: ((n.got - was.got) * 1000) / (now - was.at) });
      else Object.assign(r, { at: was.at, got: was.got, speed: was.speed });
      r.bar.value = n.bytes ? n.got / n.bytes : 0;
      text = [
        "正在下载 " + Math.min(n.done + 1, n.files) + "/" + n.files,
        formatSize(n.got) + " / " + formatSize(n.bytes),
        r.speed ? formatSize(Math.round(r.speed)) + "/s" : "",
        (n.current || []).map((p) => p.split("/").pop()).join("、"),
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (n) {
      text = n.files ? "正在检查，已找到 " + n.files + " 个文件" : "正在检查…";
    } else if (t.last.error) {
      text = t.last.error;
      bad = true;
    } else if (t.last.checked) {
      const got = t.last.got ? "下载了 " + t.last.got + " 个文件" : "没有新文件";
      text = shortTime(t.last.checked) + " 检查，" + got + (t.last.moved ? "，移走 " + t.last.moved + " 个" : "");
    } else text = "等待检查";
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
    $("downloads-empty").textContent = drives.length ? "还没有自动下载任务。" : "先添加网盘，再设置自动下载。";
    $("download-add").disabled = !drives.length;
  }

  // 页面可见时跟踪进度：下载中每秒，其他时候每 10 秒。
  function watch() {
    clearTimeout(timer);
    if (!tasks.length) return;
    timer = setTimeout(
      async () => {
        if ($("local").hidden) return;
        const ran = tasks.some((t) => t.now);
        try {
          await call("downloads", "GET");
          if (ran && !tasks.some((t) => t.now)) trash();
        } catch {
          watch();
        }
      },
      tasks.some((t) => t.now) || tasks.some((t) => !t.paused && !t.last.checked) ? 1000 : 10000,
    );
  }

  async function remove(t) {
    const ok = await ask(
      "移除这个自动下载任务？",
      "不再下载「" + place(t) + "」，已下载的文件保留在 " + t.local + "。" +
        (t.mirror ? "本地回收站里的文件也留在该文件夹的 .anypath-trash 中，不再自动清理。" : ""),
      [["取消", false, "plain"], ["移除", true, "danger"]],
    );
    if (!ok) return;
    await act(t.id, "DELETE", "已移除");
    trash();
  }

  // ---- 本地回收站 ----
  async function trash() {
    let items = [];
    try {
      items = (await request("trash", "GET")).trash;
    } catch (e) {
      toast(e.message, "error");
    }
    $("local-trash-box").hidden = !items.length;
    $("local-trash-items").replaceChildren(
      ...items.slice(0, 200).map((it) =>
        el(
          "li",
          {},
          el("b", { textContent: it.path }),
          el("small", { textContent: [it.local, formatSize(it.size), shortTime(it.deleted) + " 移走"].join(" · ") }),
          button("还原", "还原 · " + it.path, async () => {
            try {
              await request("trash/restore", "POST", { task: it.task, id: it.id });
              toast("已还原 " + it.path);
              trash();
            } catch (e) {
              toast(e.message, "error");
            }
          }),
        ),
      ),
    );
  }

  // ---- 添加与修改 ----
  let draft;
  function form(t) {
    editing = t || null;
    // 程序省略为空的项。
    draft = { drive: drives[0].id, dir: "", local: "", mirror: false, later: false, every: 15, kind: "", ext: [], min: 0, max: 0, ...t };
    only("download-form");
    $("download-title").textContent = t ? "修改自动下载" : "添加自动下载";
    $("download-save").textContent = t ? "保存" : "添加并开始";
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
    const node = text(label, draft[key] ? String(+(draft[key] / MB).toFixed(2)) : "", (v) => (draft[key] = v.trim() ? Math.round(Number(v) * MB) : 0), "不限");
    node.inputMode = "decimal";
    return labelled(label, node);
  };

  function fields() {
    const dir = text("网盘目录", draft.dir, (v) => (draft.dir = v), "不填则为整个网盘");
    const local = text("本地文件夹", draft.local, (v) => (draft.local = v), "这台电脑上的文件夹");
    const modes = el("div", { className: "kinds" });
    modes.setAttribute("role", "radiogroup");
    modes.setAttribute("aria-label", "下载方式");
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
          "网盘",
          pick(
            "网盘",
            drives.map((d) => [d.id, d.name]),
            draft.drive,
            (v) => {
              Object.assign(draft, { drive: v, dir: "" });
              chooser = null;
              fields();
            },
          ),
        ),
        labelled("网盘目录", el("div", { className: "with-button" }, dir, button("选择…", "选择网盘目录", () => browse(draft.dir)))),
        chooser,
        labelled("本地文件夹", el("div", { className: "with-button" }, local, button("选择…", "选择本地文件夹", folder))),
        modes,
        draft.mirror ? null : el("label", { className: "check" }, later, el("span", { textContent: "不下载目录里现有的文件，只下载以后新增的" })),
        el(
          "div",
          { className: "pair" },
          labelled("检查间隔", pick("检查间隔", every, draft.every, (v) => (draft.every = Number(v)))),
          labelled("文件类型", pick("文件类型", kinds, draft.kind || "", (v) => ((draft.kind = v), fields()))),
        ),
        draft.kind === "custom"
          ? labelled("扩展名", text("扩展名", (draft.ext || []).join("、"), (v) => (draft.ext = v.split(/[\s,，、;；]+/).filter(Boolean)), "例如 mp4、mkv"))
          : null,
        el("div", { className: "pair" }, megabytes("最小（MB）", "min"), megabytes("最大（MB）", "max")),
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
      toast(e.message, "error");
    }
  }

  // 逐层选择网盘目录。
  let chooser = null;
  async function browse(path) {
    path = path.replace(/^\/+|\/+$/g, "");
    const drive = draft.drive;
    const list = el("ul", { ariaLabel: "网盘文件夹" });
    const state = el("p", { className: "hint", textContent: "正在读取…" });
    const box = el(
      "div",
      { className: "chooser" },
      el("p", {}, el("b", { textContent: drives.find((d) => d.id === drive)?.name + (path ? " / " + path.replaceAll("/", " / ") : "") })),
      state,
      list,
      el(
        "div",
        { className: "actions" },
        button("取消", "取消选择目录", () => ((chooser = null), fields())),
        button(
          path ? "选这个目录" : "选整个网盘",
          path ? "选这个目录" : "选整个网盘",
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
    if (path) list.append(go("上一级", path.split("/").slice(0, -1).join("/"), "back"));
    try {
      const { folders } = await request("folders", "POST", { drive, path });
      state.textContent = "里面没有文件夹";
      state.hidden = folders.length > 0;
      list.append(...folders.map((n) => go(n, path ? path + "/" + n : n, "dir")));
    } catch (e) {
      state.className = "form-error";
      state.textContent = e.message;
    }
  }

  async function save() {
    if (busy) return;
    const problem = (text) => {
      $("download-error").textContent = text;
      $("download-error").hidden = false;
      $("download-save").scrollIntoView({ block: "nearest" });
    };
    if (!(draft.min >= 0) || !(draft.max >= 0)) return problem("大小请填写数字");
    const { drive, dir, local, mirror, later, every, kind, ext, min, max } = draft;
    const value = { drive, dir: dir.trim(), local: local.trim(), mirror: !!mirror, later: !!later && !mirror, every, kind: kind || "", ext, min, max };
    busy = true;
    $("download-save").disabled = true;
    $("download-error").hidden = true;
    try {
      const was = editing;
      await call(was ? "downloads/" + was.id : "downloads", was ? "PUT" : "POST", value);
      toast(was ? "已保存" : "已添加，开始检查");
      close();
    } catch (e) {
      problem(e.message);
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
        toast(e.message, "error");
      }
      trash();
    },
  };
})();
