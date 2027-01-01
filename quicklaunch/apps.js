// 启动器的「应用管理」：列出已安装的应用，按空间或日期排序，卸载。
globalThis.appManager = ({ $, el, call, toast }) => {
  let list = [];
  let shown = ""; // 画出的内容，没有变化就不重画
  let timer;
  let opened = false;
  const icons = new Map(); // 编号 → 图标，没有图标时为空
  // 正在卸载的：编号 → { name, since, told }
  const going = new Map();
  const WAIT = 600_000; // 卸载程序打开后最多等这么久

  const size = (n) => (n < 1e9 ? Math.max(1, Math.round(n / 1e6)) + " MB" : (n / 1e9).toFixed(1) + " GB");
  const day = (ms) => new Date(ms).toLocaleDateString(LOCALE, { year: "numeric", month: "numeric", day: "numeric" });

  function sorted() {
    const by = $("sort").value;
    const q = $("query").value.trim().toLowerCase();
    const found = list.filter((a) => !q || (a.name + "\n" + a.publisher).toLowerCase().includes(q));
    // 程序已按名称排好；不知道的排在最后。
    return by === "name" ? found : found.sort((a, b) => (b[by] ?? -1) - (a[by] ?? -1));
  }
  function row(a) {
    const icon = el("img", { className: "icon", alt: "" });
    if (icons.get(a.id)) icon.src = icons.get(a.id);
    const facts = [a.version, a.publisher, a.date && tr("{0} 安装", day(a.date)), $("sort").value === "used" && a.used && tr("{0} 用过", day(a.used))];
    const about = el("div", {}, el("span", { textContent: a.name }), el("small", { textContent: facts.filter(Boolean).join(" · ") }));
    const node = el("div", { className: "app" }, icon, about, el("span", { className: "size", textContent: a.size ? size(a.size) : "" }));
    const state = going.get(a.id)?.state;
    if (state === "started") about.append(el("small", { textContent: a.how === "program" ? tr("卸载程序已打开，完成后这里会自动更新") : tr("已在访达里选中它，按 ⌘⌫ 移到废纸篓，完成后这里会自动更新") }));
    if (a.how) {
      const button = el("button", { type: "button", className: "btn", textContent: state === "running" ? tr("正在卸载…") : tr("卸载"), disabled: state === "running", onclick: () => ask(a) });
      button.setAttribute("aria-label", tr("卸载 {0}", a.name));
      node.append(button);
    }
    node.dataset.id = a.id;
    return node;
  }
  function draw() {
    const now = sorted();
    const text = JSON.stringify([now, $("sort").value, [...going]]);
    if (text === shown) return;
    shown = text;
    $("list").replaceChildren(...now.map(row));
    const total = now.reduce((n, a) => n + (a.size ?? 0), 0);
    $("sum").textContent = now.length ? tr("{0} 个应用，共占用 {1}", now.length, size(total)) : tr("没有找到");
  }
  async function draft() {
    const missing = list.map((a) => a.id).filter((id) => !icons.has(id));
    for (let n = 0; n < missing.length && opened; n += 20) {
      const ids = missing.slice(n, n + 20);
      const got = await call("apps/icons", "POST", { ids }).catch(() => ({}));
      for (const id of ids) {
        icons.set(id, got[id] ?? "");
        const img = [...$("list").children].find((c) => c.dataset.id === id)?.querySelector("img");
        if (img && got[id]) img.src = got[id];
      }
    }
  }

  let turn = 0;
  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    let wait = 0;
    try {
      const next = await call("apps");
      if (mine !== turn || !opened) return;
      list = next.apps;
      const here = new Set(list.map((a) => a.id));
      for (const [id, g] of going) {
        const r = next.removals[id];
        if (!here.has(id)) {
          toast(tr("已卸载 {0}", g.name));
          going.delete(id);
        } else if (r?.state === "failed") {
          toast(said(r.error), "error");
          going.delete(id);
        } else if (Date.now() - g.since > WAIT) going.delete(id);
        else if (r) g.state = r.state;
      }
      draw();
      draft();
      if (going.size) wait = 1500;
      else if (next.measuring) wait = 2000;
    } catch (e) {
      if (mine !== turn || !opened) return;
      if (!list.length) $("sum").textContent = said(e) || tr("操作失败");
      wait = 3000;
    }
    if (wait) timer = setTimeout(refresh, wait);
  }

  let chosen;
  let pressed;
  addEventListener("pointerdown", (e) => (pressed = e.target), true);
  $("confirm").addEventListener("click", (e) => e.target === $("confirm") && pressed === $("confirm") && $("confirm").close());
  function ask(a) {
    chosen = a;
    $("question").textContent = tr("卸载「{0}」？", a.name);
    $("effect").textContent = {
      program: tr("会打开它自己的卸载程序，按提示完成。"),
      store: tr("它的数据也会一起删除，不能恢复。"),
      trash: tr("会移到废纸篓，可以放回。它的设置和缓存会留在电脑上。"),
      finder: tr("移走它需要管理员密码。会在访达里选中它，按 ⌘⌫ 移到废纸篓。"),
    }[a.how];
    $("confirm").showModal();
  }
  $("no").onclick = () => $("confirm").close();
  $("yes").onclick = async () => {
    $("confirm").close();
    const a = chosen;
    going.set(a.id, { name: a.name, since: Date.now(), state: "running" });
    draw();
    try {
      await call("apps/remove", "POST", { id: a.id });
    } catch (e) {
      going.delete(a.id);
      toast(said(e) || tr("操作失败"), "error");
    }
    refresh();
  };
  $("query").oninput = draw;
  $("sort").onchange = draw;
  addEventListener("focus", () => {
    if (opened) refresh();
  });

  return {
    open() {
      opened = true;
      refresh();
    },
    close() {
      opened = false;
      clearTimeout(timer);
    },
  };
};
