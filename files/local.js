// 本机共享：设置本机插件程序共享的文件夹和回收站，只经宿主的本机通道
// anypath.local 到达本机程序（共享只能在本机设置）。
(() => {
  const $ = (id) => document.getElementById(id);
  let shares = [];
  let loaded = false;

  async function call(path, init) {
    const r = await anypath.local(path, init);
    const body = r.body ? JSON.parse(r.body) : null;
    if (r.status >= 400) throw Error((body && body.error) || "操作失败");
    return body;
  }
  const json = (method, value) => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
  const say = (text, kind) => toast(text, kind);

  function button(text, label, onclick, className = "btn") {
    return el("button", { type: "button", className, ariaLabel: label, textContent: text, on: { click: onclick } });
  }

  async function save(next, done) {
    try {
      shares = await call("shares", json("PUT", next));
      render();
      say(done);
    } catch (e) {
      say(e.message, "error");
    }
  }

  function render() {
    $("shares-empty").hidden = shares.length > 0;
    $("shares").replaceChildren(
      ...shares.map((s) => {
        const mode = el("select", { ariaLabel: "共享方式 · " + s.name });
        for (const [v, t] of [
          ["ro", "只读"],
          ["rw", "读写"],
        ])
          mode.append(new Option(t, v, false, s.mode === v));
        mode.onchange = () =>
          save(
            shares.map((x) => (x === s ? { ...s, mode: mode.value } : x)),
            mode.value === "rw" ? "已改为读写" : "已改为只读",
          );
        return el(
          "li",
          {},
          el("b", { textContent: s.name }),
          el("span", { className: "path", textContent: s.path }),
          mode,
          button("停止共享", "停止共享 · " + s.name, () =>
            save(
              shares.filter((x) => x !== s),
              "已停止共享，文件夹中的文件不受影响",
            ),
          ),
        );
      }),
    );
  }

  async function trash() {
    const items = await call("trash", { method: "GET" });
    $("trash-empty").hidden = items.length > 0;
    $("trash").replaceChildren(
      ...items.map((it) =>
        el(
          "li",
          {},
          el("b", { textContent: it.share + "/" + it.path }),
          el("small", { textContent: "删除于 " + new Date(it.deleted).toLocaleString() }),
          button("还原", "还原 · " + it.path, async () => {
            try {
              await call("trash/restore", json("POST", { id: it.id }));
              say("已还原 " + it.path);
              await trash();
            } catch (e) {
              say(e.message, "error");
            }
          }),
        ),
      ),
    );
  }

  $("pick").onclick = async () => {
    try {
      const dir = await anypath.pickDirectory();
      if (!dir) return;
      $("path").value = dir;
      if (!$("name").value) $("name").value = dir.split(/[\\/]/).filter(Boolean).pop() || "";
    } catch (e) {
      say(e.message, "error");
    }
  };
  // 宿主的隔离框架没有 allow-forms：Chromium（Windows 上的 WebView2）在那里
  // 不会提交表单，添加不能依赖提交事件。
  function add() {
    const name = $("name").value.trim(),
      path = $("path").value.trim();
    if (!path) return say("请先选择或填写文件夹", "error");
    if (!name) return say("请填写共享名称", "error");
    const next = [...shares, { name, path, mode: $("share-mode").value }];
    save(next, "已共享").then(() => {
      if (shares.length === next.length) $("add").reset();
    });
  }
  $("save").onclick = add;
  $("add").onsubmit = (e) => e.preventDefault();
  for (const id of ["path", "name"])
    $(id).onkeydown = (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      add();
    };

  window.localShares = {
    async load() {
      try {
        if (!loaded) {
          shares = await call("shares", { method: "GET" });
          loaded = true;
        }
        render();
        await trash();
      } catch (e) {
        say("本机文件共享未运行：" + e.message, "error");
      }
    },
  };
})();
