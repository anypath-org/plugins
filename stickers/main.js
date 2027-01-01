// 表情包：插件页，导入和整理图片。小窗口是 ../stickers-service 里的程序画的，
// 图片也由它保管，经宿主的本机通道 anypath.local 到达。
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const BATCH = 60; // 一次显示和读取的张数
  const MOST = 10 << 20;
  let items = []; // 全部图片
  let found = null; // 搜到的编号，没有搜索时为 null
  let shown = []; // 现在列出的
  let drawn = 0; // 已经画出的张数
  let version = -1;
  let number = null; // 上次见到的导入
  const chosen = new Set();
  const pictures = new Map(); // 编号 → 缩略图
  let current; // 正在看的图片

  function toast(text, type = "ok") {
    const node = el("div", { className: "toast " + type, textContent: text });
    node.setAttribute("role", type === "error" ? "alert" : "status");
    const box = $("toasts");
    box.append(node);
    while (box.children.length > 3) box.firstChild.remove();
    // 重新放到最上层，弹窗开着时也看得见。
    if (box.showPopover) {
      if (box.matches(":popover-open")) box.hidePopover();
      box.showPopover();
    }
    setTimeout(() => node.remove(), type === "error" ? 8000 : 4500);
  }
  const wrong = (e) => toast(said(e) || tr("操作失败"), "error");

  async function call(path, value, method = value === undefined ? "GET" : "POST") {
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
  // 执行期间按钮不能再点。
  async function run(button, work) {
    button.disabled = true;
    try {
      await work();
      return true;
    } catch (e) {
      wrong(e);
    } finally {
      button.disabled = false;
    }
  }

  // 图片
  const label = (i) => i.title || i.tags.join(" ") || tr("没有名称的图片");
  function card(i) {
    const img = el("img", { alt: "", draggable: false });
    if (pictures.has(i.id)) img.src = pictures.get(i.id);
    const look = el("button", { type: "button", className: "look", onclick: () => detail(i) }, img);
    look.setAttribute("aria-label", label(i));
    if (i.animated) look.append(el("span", { className: "badge", textContent: tr("动图") }));
    look.append(el("span", { className: "title", textContent: i.title || " " }));
    const check = el("input", { type: "checkbox", checked: chosen.has(i.id) });
    check.setAttribute("aria-label", tr("选择 {0}", label(i)));
    check.onchange = () => {
      if (check.checked) chosen.add(i.id);
      else chosen.delete(i.id);
      bulk();
    };
    const node = el("div", { className: "card", title: [i.title, i.tags.join(" ")].filter(Boolean).join(" · ") }, look, el("label", { className: "check" }, check));
    node.dataset.id = i.id;
    return node;
  }
  async function more(upto = drawn + BATCH) {
    const next = shown.slice(drawn, upto);
    if (!next.length) return;
    drawn += next.length;
    $("grid").append(...next.map(card));
    watch();
    const missing = next.map((i) => i.id).filter((id) => !pictures.has(id));
    for (let n = 0; n < missing.length; n += BATCH) {
      try {
        for (const [id, data] of Object.entries(await call("thumbs", { ids: missing.slice(n, n + BATCH) }))) {
          pictures.set(id, data);
          const img = $("grid").querySelector(`[data-id="${id}"] img`);
          if (img) img.src = data;
        }
      } catch (e) {
        return wrong(e);
      }
    }
  }
  // 接近末尾时再画下一批；重新观察才会在仍然看得见时再次通知。
  const seen = new IntersectionObserver((list) => list.some((e) => e.isIntersecting) && more(), { rootMargin: "600px" });
  function watch() {
    seen.unobserve($("more"));
    if (drawn < shown.length) seen.observe($("more"));
  }
  function list(keep) {
    const upto = keep ? Math.max(drawn, BATCH) : BATCH;
    const by = found && new Map(items.map((i) => [i.id, i]));
    shown = found ? found.map((id) => by.get(id)).filter(Boolean) : items;
    drawn = 0;
    $("grid").replaceChildren();
    $("nothing").hidden = !found || shown.length > 0;
    more(upto);
  }
  function bulk() {
    $("bulk").hidden = !chosen.size;
    $("chosen").textContent = tr("已选 {0} 张", chosen.size);
    $("home").classList.toggle("choosing", chosen.size > 0);
  }

  // 状态：导入和识别文字在后台进行，在小窗口里也能收藏，所以页面开着时隔一会儿看一次。
  let timer;
  async function refresh() {
    clearTimeout(timer);
    let wait = 3000;
    try {
      const s = await call("state");
      if (s.import.running) wait = 600;
      await draw(s);
    } catch {}
    clearTimeout(timer);
    timer = setTimeout(refresh, wait);
  }
  async function draw(s) {
    const p = s.import;
    if (number !== null && p.number > number && !p.running) {
      const text = [tr("新增 {0} 张", p.added), p.same && tr("重复 {0} 张", p.same), p.failed && tr("{0} 个不能识别", p.failed)].filter(Boolean).join(tr("，"));
      if (p.error) toast(tr("导入没有完成：{0}", said(p.error)) + tr("；") + text, "error");
      else toast(p.total ? tr("导入完成：{0}", text) : tr("这个文件夹里没有图片"));
    }
    if (!p.running) number = p.number;
    else if (number === null) number = p.number - 1;
    $("folder").disabled = p.running;
    $("progress").hidden = !p.running && !s.unread;
    $("progress").textContent = p.running ? tr("正在导入 {0} / {1}", p.done, p.total) : tr("正在识别图上的文字，还剩 {0} 张", s.unread);
    $("count").textContent = s.count || "";
    // 导入途中不反复重画，结束后再列出。
    if (s.version === version || (p.running && version >= 0)) return;
    await reload();
  }
  async function reload() {
    const next = await call("items");
    version = next.version;
    // 识别出文字也算变化，但列出的内容没有不同，不必重画。
    const same = JSON.stringify(next.items) === JSON.stringify(items);
    items = next.items;
    const ids = new Set(items.map((i) => i.id));
    for (const id of chosen) if (!ids.has(id)) chosen.delete(id);
    for (const id of pictures.keys()) if (!ids.has(id)) pictures.delete(id);
    $("empty").hidden = items.length > 0;
    $("query").hidden = !items.length;
    bulk();
    if (!same || found) await search(true);
  }

  // 搜索
  let asked = 0;
  async function search(keep) {
    const text = $("query").value.trim();
    const turn = ++asked;
    if (!text) found = null;
    else {
      try {
        const r = await call("find", { text });
        if (turn !== asked) return;
        found = r.ids;
      } catch (e) {
        return wrong(e);
      }
    }
    list(keep);
  }
  let typing;
  $("query").oninput = (e) => {
    clearTimeout(typing);
    if (!e.isComposing) typing = setTimeout(search, 120);
  };
  $("query").addEventListener("compositionend", () => search());

  // 收藏
  async function paste() {
    const r = await call("paste", {});
    toast(
      r.frozen
        ? tr("已收藏。网页动图只能复制到一帧，要保留动画请另存为文件后导入")
        : r.added
          ? tr("已收藏 {0} 张", r.added)
          : tr("已经收藏过，已移到最前"),
    );
    await refresh();
  }
  $("paste").onclick = () => run($("paste"), paste);
  addEventListener("paste", (e) => {
    if (/^(INPUT|TEXTAREA)$/.test(e.target.tagName) || document.querySelector("dialog[open]") || $("home").hidden || $("paste").disabled) return;
    e.preventDefault();
    run($("paste"), paste);
  });
  const base64 = (file) =>
    new Promise((done, fail) => {
      const r = new FileReader();
      r.onload = () => done(r.result.slice(r.result.indexOf(",") + 1));
      r.onerror = () => fail(Error(tr("无法读取 {0}", file.name)));
      r.readAsDataURL(file);
    });
  $("pick").onclick = () => $("files").click();
  $("files").onchange = async () => {
    const files = [...$("files").files];
    $("files").value = "";
    if (!files.length) return;
    await run($("pick"), async () => {
      let added = 0;
      let same = 0;
      const bad = [];
      for (const [n, file] of files.entries()) {
        $("progress").hidden = false;
        $("progress").textContent = tr("正在导入 {0} / {1}", n + 1, files.length);
        try {
          if (file.size > MOST) throw Error(tr("图片超过 10 MB"));
          if ((await call("add", { name: file.name, data: await base64(file) })).added) added++;
          else same++;
        } catch (e) {
          bad.push(file.name + tr("：") + said(e));
        }
      }
      if (added || same) toast([added && tr("新增 {0} 张", added), same && tr("重复 {0} 张", same)].filter(Boolean).join(tr("，")));
      if (bad.length) toast(bad.slice(0, 3).join("\n") + (bad.length > 3 ? "\n" + tr("共 {0} 个没能导入", bad.length) : ""), "error");
    });
    await refresh();
  };
  $("folder").onclick = async () => {
    try {
      const dir = await anypath.pickDirectory();
      if (!dir) return;
      await call("import", { dir });
    } catch (e) {
      wrong(e);
    }
    refresh();
  };

  // 弹窗：点空白处关闭。在输入框里按下、拖到外面松开不算。
  let pressed;
  addEventListener("pointerdown", (e) => (pressed = e.target), true);
  for (const d of document.querySelectorAll("dialog")) d.addEventListener("click", (e) => e.target === d && pressed === d && d.close());
  let answer;
  const confirmed = (n) => {
    $("question").textContent = tr("从这台电脑上删除这 {0} 张图片？删除后不能恢复。", n);
    $("confirm").showModal();
    return new Promise((done) => (answer = done));
  };
  $("yes").onclick = () => (answer?.(true), (answer = null), $("confirm").close());
  $("no").onclick = () => $("confirm").close();
  $("confirm").onclose = () => (answer?.(false), (answer = null));

  async function detail(i) {
    current = i;
    $("name").value = i.name;
    $("tags").value = i.tags.join(" ");
    $("image").src = pictures.get(i.id) ?? "";
    const facts = `${i.w} × ${i.h} · ${i.bytes < 1 << 20 ? Math.ceil(i.bytes / 1024) + " KB" : (i.bytes / (1 << 20)).toFixed(1) + " MB"}`;
    $("facts").textContent = facts;
    $("detail").showModal();
    try {
      const r = await call("picture", { id: i.id });
      if (current !== i) return;
      $("image").src = r.data;
      if (r.text) $("facts").textContent = facts + " · " + tr("图上的文字：{0}", r.text);
    } catch (e) {
      wrong(e);
    }
  }
  $("detail").onclose = () => {
    current = undefined;
    $("image").removeAttribute("src");
  };
  $("close").onclick = () => $("detail").close();
  $("save").onclick = async () => {
    if (await run($("save"), () => call("item", { id: current.id, name: $("name").value, tags: $("tags").value }, "PUT"))) $("detail").close();
    refresh();
  };
  // 隔离框架里不能提交表单，所以不用 <form>。
  $("detail").onkeydown = (e) => {
    if (e.key === "Enter" && e.target.tagName === "INPUT" && !e.isComposing) $("save").click();
  };
  $("copy").onclick = () => run($("copy"), async () => (await call("copy", { id: current.id }), toast(tr("已复制"))));
  $("remove").onclick = async () => {
    const id = current.id;
    if (!(await confirmed(1))) return;
    if (await run($("remove"), () => call("remove", { ids: [id] }))) $("detail").close();
    refresh();
  };

  // 多张一起
  $("label").onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) $("tag").click();
  };
  $("tag").onclick = async () => {
    const add = $("label").value.trim();
    if (!add) return $("label").focus();
    const n = chosen.size;
    if (!(await run($("tag"), () => call("tag", { ids: [...chosen], add })))) return;
    $("label").value = "";
    chosen.clear();
    toast(tr("已给 {0} 张加上标签", n));
    bulk();
    refresh();
  };
  $("drop").onclick = async () => {
    const ids = [...chosen];
    if (!(await confirmed(ids.length))) return;
    if (await run($("drop"), () => call("remove", { ids }))) toast(tr("已删除 {0} 张", ids.length));
    refresh();
  };
  $("none").onclick = () => {
    chosen.clear();
    for (const c of $("grid").querySelectorAll("input")) c.checked = false;
    bulk();
  };

  $("open").onclick = () => run($("open"), () => call("open", {}));
  const readKeys = hotkeyRows({ box: $("keys"), failed: (text) => toast(text, "error"), title: () => tr("快捷键") });

  (async () => {
    const info = await anypath.ready;
    if (!info.local) {
      // 电脑上没有程序：还在下载，或启动失败（插件中心会显示原因）。
      if (info.platform === "macos" || info.platform === "windows") $("unsupported").textContent = tr("插件程序还没有就绪，请稍后重新打开。");
      return ($("unsupported").hidden = false);
    }
    try {
      await call("state");
    } catch (e) {
      $("failed").textContent = tr("无法读取收藏：{0}", said(e) || tr("插件程序没有响应"));
      return ($("failed").hidden = false);
    }
    $("home").hidden = false;
    readKeys();
    refresh();
    addEventListener("focus", () => (readKeys(), refresh()));
    document.documentElement.addEventListener("pointerenter", () => (readKeys(), refresh()));
  })();
})();
