// 「我共享的」：设置本机插件程序共享的文件夹，只经宿主的本机通道
// anypath.local 到达本机程序（共享只能在本机设置）。
(() => {
  const $ = (id) => document.getElementById(id);
  let shares = [];
  let loaded = false;

  async function call(path, init) {
    const r = await anypath.local(path, init);
    const body = r.body ? JSON.parse(r.body) : null;
    if (r.status >= 400) throw Error(said(body && body.error) || tr("操作失败"));
    return body;
  }
  const json = (method, value) => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });

  // 保存整份列表；失败时返回错误文字，成功时提示 done。
  async function save(next, done) {
    try {
      shares = (await call("shares", json("PUT", next))) || [];
      render();
      toast(done);
      return "";
    } catch (e) {
      return said(e);
    }
  }
  async function change(next, done) {
    const error = await save(next, done);
    if (error) toast(error, "error");
  }

  function render() {
    $("shares-empty").hidden = shares.length > 0;
    $("local-note").textContent = shares.length ? tr("{0} 个", shares.length) : "";
    $("shares").replaceChildren(
      ...shares.map((s) => {
        const rw = s.mode === "rw";
        return el(
          "li",
          {},
          el("div", { className: "info" }, el("b", { textContent: s.name }), el("small", { className: "path", textContent: s.path })),
          rw ? el("span", { className: "badge rw", textContent: tr("读写") }) : null,
          iconButton("more", tr("更多 · {0}", s.name), () =>
            sheet(s.name, s.path, [
              [
                "edit",
                rw ? tr("改为只读") : tr("改为读写"),
                () =>
                  change(
                    shares.map((x) => (x === s ? { ...s, mode: rw ? "ro" : "rw" } : x)),
                    rw ? tr("已改为只读") : tr("已改为读写"),
                  ),
              ],
              [
                "close",
                tr("停止共享"),
                () =>
                  change(
                    shares.filter((x) => x !== s),
                    tr("已停止共享，文件夹中的文件不受影响"),
                  ),
                { danger: true },
              ],
            ]),
          ),
        );
      }),
    );
  }

  // ---- 添加共享 ----
  const problem = (text) => {
    $("share-error").textContent = text;
    $("share-error").hidden = !text;
  };
  const close = () => ($("share-dialog").hidden = true);
  $("add-open").onclick = () => {
    $("add").reset();
    problem("");
    $("share-dialog").hidden = false;
    $("pick").focus();
  };
  $("share-cancel").onclick = close;
  $("share-dialog").addEventListener("click", (e) => e.target === $("share-dialog") && close());
  $("pick").onclick = async () => {
    try {
      const dir = await anypath.pickDirectory();
      if (!dir) return;
      $("path").value = dir;
      problem("");
      if (!$("name").value) $("name").value = dir.split(/[\\/]/).filter(Boolean).pop() || "";
    } catch (e) {
      problem(said(e));
    }
  };
  // 宿主的隔离框架没有 allow-forms：Chromium（Windows 上的 WebView2）在那里
  // 不会提交表单，添加不能依赖提交事件。
  let adding = false;
  async function add() {
    const name = $("name").value.trim(),
      path = $("path").value.trim();
    if (!path) return problem(tr("请先选择或填写文件夹"));
    if (!name) return problem(tr("请填写共享名称"));
    if (adding) return;
    adding = true;
    const mode = document.querySelector('input[name="share-mode"]:checked').value;
    const error = await save([...shares, { name, path, mode }], tr("已共享"));
    adding = false;
    if (error) problem(error);
    else close();
  }
  $("save").onclick = add;
  $("add").onsubmit = (e) => e.preventDefault();
  for (const id of ["path", "name"])
    $(id).onkeydown = (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      add();
    };
  $("path").oninput = $("name").oninput = () => problem("");

  async function load(quiet) {
    try {
      if (!loaded) {
        shares = (await call("shares", { method: "GET" })) || [];
        loaded = true;
      }
      render();
    } catch (e) {
      if (!quiet) toast(tr("本机文件共享未运行：{0}", said(e)), "error");
    }
  }
  window.localPage = { load: () => load(false) };
  // 左侧「我共享的」标出个数，不必先打开这一页。
  anypath.ready.then((info) => info.local === true && load(true));
})();
