// 两步验证器的界面。计算在 logic.js；内容由 AnyPath 加密保存和同步
// （anypath.secret），本插件拿不到密钥。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
};
const button = (text, run, style = "", label) => {
  const b = el("button", { type: "button", className: "btn " + style, textContent: text, onclick: run });
  if (label) b.setAttribute("aria-label", label);
  return b;
};
// 只有图标的按钮，名称给读屏和悬停提示用。
function icon(d, run, style, label) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", d);
  svg.append(path);
  const b = el("button", { type: "button", className: "icon " + style, title: label, onclick: run }, svg);
  b.setAttribute("aria-label", label);
  return b;
}
const hint = (...c) => el("p", { className: "hint" }, ...c);

function toast(text, type = "ok") {
  const node = el("div", { className: "toast " + type }, text);
  node.setAttribute("role", type === "error" ? "alert" : "status");
  ($("box").open ? $("box") : $("toasts")).append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" ? 9000 : 3000);
}
const failed = (e) => toast(said(e) || tr("操作失败"), "error");
function copy(text) {
  const before = document.activeElement;
  const area = el("textarea", { value: text, className: "away" });
  ($("box").open ? $("box") : document.body).append(area);
  area.select();
  const done = document.execCommand("copy");
  area.remove();
  before?.focus({ preventScroll: true });
  toast(done ? tr("已复制") : tr("没能复制，请手动选中"), done ? "ok" : "error");
}

// 对话框。draw(close) 返回内容；关闭后以 close 的参数完成，点空白处或按 Esc 等于取消。
let closing;
function dialog(title, draw) {
  closing?.();
  const box = $("box");
  return new Promise((done) => {
    const close = (closing = (value) => {
      closing = undefined;
      box.oncancel = box.onclick = null;
      if (box.open) box.close();
      box.replaceChildren();
      done(value);
    });
    box.oncancel = (e) => {
      e.preventDefault();
      close();
    };
    box.onclick = (e) => {
      if (e.target === box) close();
    };
    box.setAttribute("aria-label", title);
    box.replaceChildren(el("div", { className: "sheet" }, el("div", { className: "head" }, el("h2", { textContent: title }), button("×", () => close(), "quiet", tr("关闭"))), draw(close)));
    box.showModal();
  });
}
const ask = (title, text, yes, style = "primary") =>
  dialog(title, (close) => el("div", { className: "body" }, ...[text].flat().map((t) => el("p", { textContent: t })), el("div", { className: "row end" }, button(tr("取消"), () => close()), button(yes, () => close(true), style))));
function field(name, props = {}) {
  const input = el("input", { type: "text", autocomplete: "off", spellcheck: false, ...props });
  return { input, node: el("label", { className: "field" }, el("span", { textContent: name }), input) };
}

// ---- 内容 ----

// sync：是否开启、有没有同步成功过、本机有没有还没上传的修改。
let state = { items: {}, sync: { on: false, seen: false, dirty: false } };
let device = "";
let changes = 0; // 本机修改的次数，用来发现同步途中的修改
let writing = Promise.resolve();
// 先写到磁盘再显示。change 得到一份副本，返回 false 表示不用写。
function commit(change) {
  const run = async () => {
    const next = structuredClone(state);
    if (change(next) === false) return;
    next.items = clean(next.items);
    await anypath.secret.set(JSON.stringify({ v: 1, ...next }));
    state = next;
  };
  const done = writing.then(run);
  writing = done.catch(() => {});
  return done;
}
const stamp = (old) => ({ rev: (old?.rev ?? 0) + 1, by: device });
// 用户的修改，之后同步给其他设备。
async function edit(change) {
  await commit((s) => {
    if (change(s.items) === false) return false;
    changes++;
    s.sync.dirty = s.sync.on;
  });
  draw();
  syncNow();
}
// 加入账号，已有的跳过。返回加入了几个。
async function join(items) {
  let added = 0;
  await edit((all) => {
    let order = Math.max(0, ...listed(all).map((i) => i.order));
    for (const i of items) {
      const old = all[i.id];
      if (old && !old.gone) continue;
      all[i.id] = { ...i, order: ++order, ...stamp(old) };
      added++;
    }
    return added > 0;
  });
  return added;
}

// ---- 列表 ----

const title = (i) => i.issuer || i.name;
const tone = (text) => [...text].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 7);
let arranging = false;
let redraw; // 「同步与备份」开着时随内容更新
let rows = [];

function row(i) {
  const badge = el("span", { className: "badge", textContent: [...title(i)][0].toUpperCase() });
  badge.style.setProperty("--tone", tone(title(i)));
  const digits = el("span", { className: "code" });
  const text = el("span", { className: "text" }, el("b", { textContent: title(i) }), i.issuer && i.name ? el("small", { textContent: i.name }) : null, digits);
  const li = el("li");
  if (arranging) {
    const grip = icon("M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01", null, "grip", tr("移动 · {0}", title(i)));
    grip.onkeydown = (e) => {
      nudge(e, i.id);
    };
    li.dataset.id = i.id;
    li.append(
      el(
        "div",
        { className: "item" },
        grip,
        badge,
        text,
        el(
          "div",
          { className: "tools" },
          icon("M4 20h4L19 9l-4-4L4 16zM13 7l4 4", () => rename(i.id), "", tr("修改 · {0}", title(i))),
          icon("M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5", () => remove(i.id), "delete", tr("删除 · {0}", title(i))),
        ),
      ),
    );
    if (i.type === "hotp") digits.textContent = "••• •••";
    else rows.push((now) => (digits.textContent = spaced(code(i, step(i, now)))));
    return li;
  }
  const main = el("button", { type: "button", className: "item" }, badge, text);
  li.append(main);
  const say = (c) => main.setAttribute("aria-label", tr("复制验证码 · {0}", [title(i), i.issuer && i.name, c].filter(Boolean).join(" ")));
  if (i.type === "hotp") {
    let current = "";
    digits.textContent = "••• •••";
    main.onclick = async () => {
      if (current) return copy(current);
      try {
        // 先记下用掉了这一次再显示，免得同一个码用两遍。
        let used;
        await commit((s) => {
          const x = s.items[i.id];
          used = x.counter;
          s.items[i.id] = { ...x, counter: x.counter + 1, ...stamp(x) };
          s.sync.dirty = s.sync.on;
          changes++;
        });
        current = code(i, used);
        digits.textContent = spaced(current);
        say("");
        next.hidden = false;
        syncNow();
      } catch (e) {
        failed(e);
      }
    };
    const next = button(tr("下一个"), () => ((current = ""), main.click()), "", tr("下一个 · {0}", title(i)));
    next.hidden = true;
    li.append(next);
    main.setAttribute("aria-label", tr("显示验证码 · {0}", title(i)));
    return li;
  }
  const ring = el("span", { className: "ring" });
  main.append(ring);
  let shown = -1,
    current = "";
  rows.push((now) => {
    const n = step(i, now),
      rest = left(i, now);
    if (n !== shown) {
      shown = n;
      current = code(i, n);
      digits.textContent = spaced(current);
      say("");
    }
    ring.textContent = Math.ceil(rest);
    ring.style.setProperty("--part", rest / i.period);
    li.classList.toggle("late", rest <= 5);
  });
  main.onclick = () => copy(current);
  return li;
}
function draw() {
  if (drag) return; // 放下时再画，免得拖着的卡片消失
  const all = listed(state.items);
  if (!all.length) arranging = false;
  const text = $("query").value.trim();
  const some = arranging || !text ? all : all.filter((i) => found(i, text));
  rows = [];
  $("list").replaceChildren(...some.map(row));
  $("list").classList.toggle("arranging", arranging);
  tick();
  $("query").hidden = arranging || all.length < 2;
  $("arrange").hidden = !all.length;
  $("arrange").textContent = arranging ? tr("完成") : tr("整理");
  $("arrange").classList.toggle("primary", arranging);
  $("settings").hidden = $("add").hidden = arranging;
  $("tip").hidden = !arranging || all.length < 2;
  $("tip").textContent = matchMedia("(pointer: coarse)").matches ? tr("按住左侧的点拖动，调整顺序") : tr("拖动卡片调整顺序");
  $("empty").hidden = some.length > 0;
  $("empty").replaceChildren(
    ...(all.length
      ? [hint(tr("没有找到「{0}」", text))]
      : [
          el("h2", { textContent: tr("还没有账号") }),
          hint(tr("在网站的安全设置里开启两步验证，它会给出一张二维码，用这里扫一下。也可以导入 Google 身份验证器导出的二维码。")),
          el("div", { className: "row" }, button(tr("添加账号"), () => add(), "primary"), button(tr("从其他验证器导入"), () => bring()), button(tr("从 AnyPath 备份恢复"), restore), state.sync.on ? null : button(tr("从其他设备同步"), startSync)),
        ]),
  );
  notice();
  redraw?.();
}
let timer;
function tick() {
  clearTimeout(timer);
  const now = Date.now();
  for (const r of rows) r(now);
  if (rows.length) timer = setTimeout(tick, 1000 - (now % 1000) + 5);
}
document.addEventListener("visibilitychange", () => document.hidden || tick());

// 把 id 放到 after 后面，没有 after 时放到最前。
function move(id, after) {
  return edit((items) => {
    if (!items[id] || items[id].gone) return false;
    const before = listed(items);
    const wanted = before.filter((i) => i.id !== id);
    const to = wanted.findIndex((i) => i.id === after) + 1;
    const near = wanted[to - 1]?.order,
      far = wanted[to]?.order;
    wanted.splice(to, 0, items[id]);
    if (wanted.every((i, n) => i.id === before[n].id)) return false;
    // 放到新邻居中间，只改动这一项。
    items[id] = { ...items[id], order: near === undefined ? far - 1 : far === undefined ? near + 1 : (near + far) / 2, ...stamp(items[id]) };
    // 两边的数相同（两台设备同时添加）或挤到分不开时重新编号。
    if (listed(items).some((i, n) => i.id !== wanted[n].id))
      wanted.forEach((i, n) => {
        if (items[i.id].order !== n + 1) items[i.id] = { ...items[i.id], order: n + 1, ...stamp(items[i.id]) };
      });
  });
}
// 键盘：左右移一个，上下移一行。
function nudge(e, id) {
  const columns = getComputedStyle($("list")).gridTemplateColumns.split(" ").length;
  const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
  if (!by || drag) return;
  e.preventDefault();
  const ids = listed(state.items).map((i) => i.id);
  const to = ids.indexOf(id) + by;
  if (to < 0 || to >= ids.length) return;
  const rest = ids.filter((i) => i !== id);
  move(id, rest[to - 1]).then(() => [...$("list").children].find((li) => li.dataset.id === id)?.querySelector(".grip")?.focus(), failed);
}
// 拖动：鼠标可拖整张卡片；触屏只认左侧的点，其余地方照常滚动页面。
// 途中只改 CSS 的 order，不挪动节点，放下才保存。
let drag;
$("list").addEventListener("pointerdown", (e) => {
  const li = e.target.closest("li");
  if (!arranging || drag || !li || e.button || e.target.closest(".tools") || (e.pointerType !== "mouse" && !e.target.closest(".grip"))) return;
  const cards = [...$("list").children];
  // 位置以开始时为准：卡片高低不一，边拖边量会来回跳。
  const slots = cards.map((c) => {
    const r = c.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 + scrollY };
  });
  drag = { pointer: e.pointerId, li, cards, slots, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, active: false };
  $("list").setPointerCapture(e.pointerId);
});
$("list").addEventListener("pointermove", (e) => {
  if (e.pointerId !== drag?.pointer) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (drag.active || Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 5) return;
  drag.active = true;
  drag.li.classList.add("dragging");
  requestAnimationFrame(follow);
});
function arrangeCards() {
  const { li, cards, slots, x, y } = drag;
  const far = slots.map((s) => Math.hypot(s.x - x, s.y - y - scrollY));
  const to = far.indexOf(Math.min(...far));
  if (cards[to] === li) return;
  cards.splice(cards.indexOf(li), 1);
  cards.splice(to, 0, li);
  cards.forEach((c, n) => (c.style.order = n));
}
function follow() {
  if (!drag?.active) return;
  // 靠近上下边缘时滚动
  const edge = 48;
  if (drag.y < edge) scrollBy(0, -8);
  else if (drag.y > innerHeight - edge) scrollBy(0, 8);
  arrangeCards();
  requestAnimationFrame(follow);
}
function drop(save) {
  if (!drag) return;
  if (save && drag.active) arrangeCards();
  const { li, cards, active } = drag;
  drag = undefined;
  if (!save || !active) return draw();
  move(li.dataset.id, cards[cards.indexOf(li) - 1]?.dataset.id).catch((e) => {
    draw();
    failed(e);
  });
}
$("list").addEventListener("pointerup", (e) => e.pointerId === drag?.pointer && drop(true));
$("list").addEventListener("pointercancel", (e) => e.pointerId === drag?.pointer && drop(false));
addEventListener("keydown", (e) => e.key === "Escape" && drop(false));
function rename(id) {
  const i = state.items[id];
  return dialog(tr("修改账号"), (close) => {
    const site = field(tr("网站"), { value: i.issuer, maxLength: 100 }),
      name = field(tr("账号"), { value: i.name, maxLength: 100 });
    const save = async () => {
      if (!short(site.input.value) && !short(name.input.value)) return toast(tr("请填写网站或账号名"), "error");
      try {
        await edit((items) => void (items[id] = { ...items[id], issuer: short(site.input.value), name: short(name.input.value), ...stamp(items[id]) }));
        close(true);
      } catch (e) {
        failed(e);
      }
    };
    const body = el(
      "div",
      { className: "body" },
      site.node,
      name.node,
      el(
        "details",
        {},
        el("summary", { textContent: tr("转到别的验证器") }),
        hint(tr("别的验证器可以用这个链接添加同一个账号。它包含密钥，不要发给别人。")),
        el("code", { textContent: linkOf(i) }),
        button(tr("复制链接"), () => copy(linkOf(i))),
      ),
      el("div", { className: "row end" }, button(tr("取消"), () => close()), button(tr("保存"), save, "primary")),
    );
    onEnter(body, save);
    return body;
  });
}
function onEnter(node, run) {
  node.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.target.matches("input")) run();
  });
}
async function remove(id) {
  const i = state.items[id];
  const text = [tr("请先在网站上关闭两步验证，或确认还有别的验证方式，否则可能登录不了。")];
  if (state.sync.on) text.push(tr("开启了同步的其他设备也会删除它。"));
  if (!(await ask(tr("删除「{0}」？", [i.issuer, i.name].filter(Boolean).join(" ")), text, tr("删除"), "danger"))) return;
  edit((items) => void (items[id] = { id, gone: true, ...stamp(items[id]) })).catch(failed);
}

// ---- 添加 ----

const batches = new Map(); // Google 导出分成多张时，已识别的张
async function take(text) {
  const { items, batch, skipped } = parse(text);
  const added = await join(items);
  const said_ = [added ? tr("已添加 {0} 个账号", added) : items.length > 1 ? tr("这些账号都已经有了") : tr("「{0}」已经有了", title(items[0]))];
  if (skipped) said_.push(tr("{0} 个账号的类型不支持，没有导入", skipped));
  let rest = 0;
  if (batch) {
    const seen = batches.get(batch.id) ?? new Set();
    batches.set(batch.id, seen.add(batch.index));
    rest = batch.size - seen.size;
    if (rest > 0) said_.push(tr("这次导出共 {0} 张二维码，还差 {1} 张", batch.size, rest));
  }
  return { text: said_.join(tr("，")), rest };
}
function add() {
  return dialog(tr("添加账号"), (close) => {
    const note = el("p", { className: "note", hidden: true });
    note.setAttribute("role", "status");
    const say = (text, bad) => {
      note.textContent = text;
      note.classList.toggle("error", !!bad);
      note.hidden = !text;
    };
    const finish = async (text) => {
      const r = await take(text);
      if (r.rest <= 0) return close(), toast(r.text);
      scan.textContent = tr("识别下一张");
      say(r.text);
    };
    const scan = button(
      tr("识别二维码"),
      async () => {
        try {
          say("");
          const text = await anypath.request("qr.scan");
          if (text) await finish(text);
        } catch (e) {
          // 用户取消时没有原因。
          if (e.message && e.message !== "null") say(said(e), true);
        }
      },
      "primary wide",
    );
    const several = button(tr("从其他验证器导入"), () => bring(), "wide");
    const secret = field(tr("密钥或链接"), { placeholder: tr("网站显示的一串字母和数字"), autocapitalize: "none" }),
      site = field(tr("网站"), { placeholder: "GitHub", maxLength: 100 }),
      name = field(tr("账号"), { placeholder: "me@example.com", maxLength: 100 });
    // 一次粘贴了几个链接。
    secret.input.addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text") ?? "";
      if ((text.match(/otpauth(-migration)?:\/\//gi) ?? []).length < 2) return;
      e.preventDefault();
      bring(text);
    });
    const pick = (label, options) => {
      const s = el("select", {}, ...options.map(([v, t]) => el("option", { value: v, textContent: t })));
      return { input: s, node: el("label", { className: "field" }, el("span", { textContent: label }), s) };
    };
    const type = pick(tr("类型"), [["totp", tr("按时间")], ["hotp", tr("按次数")]]),
      algorithm = pick(tr("算法"), [["SHA1", "SHA-1"], ["SHA256", "SHA-256"], ["SHA512", "SHA-512"]]),
      digits = pick(tr("位数"), [["6", "6"], ["7", "7"], ["8", "8"]]),
      period = field(tr("周期（秒）"), { type: "number", min: 1, max: 300, value: 30 });
    type.input.onchange = () => (period.node.hidden = type.input.value === "hotp");
    const save = async () => {
      try {
        say("");
        const text = secret.input.value.trim();
        if (/^otpauth/i.test(text)) return await finish(text);
        const item = account({
          type: type.input.value,
          secret: text,
          issuer: site.input.value,
          name: name.input.value,
          algorithm: algorithm.input.value,
          digits: Number(digits.input.value),
          period: type.input.value === "hotp" ? 30 : Number(period.input.value),
        });
        const added = await join([item]);
        if (!added) return say(tr("「{0}」已经有了", title(state.items[item.id])), true);
        close();
        toast(tr("已添加 {0} 个账号", 1));
      } catch (e) {
        say(said(e), true);
      }
    };
    const body = el(
      "div",
      { className: "body" },
      scan,
      hint(tr("网站的二维码，或 Google 身份验证器「转移账号」导出的二维码。")),
      several,
      note,
      el("div", { className: "or", textContent: tr("或手动填写") }),
      secret.node,
      site.node,
      name.node,
      el("details", {}, el("summary", { textContent: tr("更多选项") }), hint(tr("网站没有特别说明就不用改。")), el("div", { className: "grid" }, type.node, algorithm.node, digits.node, period.node)),
      el("div", { className: "row end" }, button(tr("取消"), () => close()), button(tr("添加"), save)),
    );
    onEnter(body, save);
    return body;
  });
}

// ---- 从其他验证器导入 ----

const fullName = (i) => [i.issuer, i.name].filter(Boolean).join(" · ");
// 先选文件或粘贴，再核对列表。given 是已经粘贴的内容。
async function bring(given) {
  let text = given ?? "",
    error = "";
  for (;;) {
    let got;
    if (text) {
      try {
        got = imported(text);
      } catch (e) {
        error = said(e);
      }
    }
    if (!got) {
      text = await source(text, error);
      if (!text) return;
      error = "";
      continue;
    }
    const answer = await review(got);
    if (!answer) return;
    if (answer === "back") {
      text = "";
      continue;
    }
    try {
      return toast(tr("已添加 {0} 个账号", await join(got.items)));
    } catch (e) {
      return failed(e);
    }
  }
}
function source(text, error) {
  return dialog(tr("从其他验证器导入"), (close) => {
    const note = el("p", { className: "note error", hidden: !error, textContent: error });
    note.setAttribute("role", "alert");
    const say = (t) => {
      note.textContent = t;
      note.hidden = !t;
    };
    const file = el("input", { type: "file", hidden: true });
    file.setAttribute("aria-label", tr("选择文件"));
    file.onchange = async () => {
      const f = file.files[0];
      file.value = "";
      if (!f) return;
      if (f.size > 1024 * 1024) return say(tr("文件过大，应在 1 MB 以内"));
      try {
        // 空文件也要说明原因。
        close((await f.text()) || " ");
      } catch {
        say(tr("读不了这个文件"));
      }
    };
    // 出错的内容可能是整个文件，不再显示出来。
    const area = el("textarea", { rows: 4, spellcheck: false, placeholder: "otpauth://totp/…" });
    area.setAttribute("aria-label", tr("粘贴链接，每行一个"));
    return el(
      "div",
      { className: "body" },
      hint(tr("可以导入每行一个 otpauth:// 链接的文本，很多验证器都能这样导出。Chrome 扩展 Authenticator 的 .txt 和不加密的 .json 也可以。")),
      button(tr("选择文件"), () => file.click(), "primary wide"),
      file,
      note,
      el("div", { className: "or", textContent: tr("或粘贴链接，每行一个") }),
      area,
      el("div", { className: "row end" }, button(tr("取消"), () => close()), button(tr("下一步"), () => (area.value.trim() ? close(area.value) : say(tr("请选择文件或粘贴链接"))))),
    );
  });
}
function review({ items, skipped }) {
  const have = (i) => state.items[i.id] && !state.items[i.id].gone;
  const fresh = items.filter((i) => !have(i)).length;
  return dialog(tr("核对账号"), (close) =>
    el(
      "div",
      { className: "body" },
      el("p", { textContent: fresh ? tr("将添加 {0} 个账号", fresh) : tr("没有可以添加的账号") }),
      el(
        "ul",
        { className: "found" },
        items.map((i) => el("li", {}, el("span", { textContent: fullName(i) }), have(i) ? el("small", { textContent: tr("已有，跳过") }) : null)),
        skipped.map((s) => el("li", { className: "left" }, el("span", { textContent: s.name }), el("small", { textContent: tr("不能导入：{0}", s.why) }))),
      ),
      hint(tr("导出的文件里有全部密钥。确认验证码能登录后，记得删掉它。")),
      el("div", { className: "row end" }, button(tr("返回"), () => close("back")), fresh ? button(tr("添加"), () => close("add"), "primary") : button(tr("关闭"), () => close(), "primary")),
    ),
  );
}
// 通用的文本。插件不能存文件，所以复制出去，由用户粘贴保存。
function plainText() {
  const all = listed(state.items);
  const text = all.map(linkOf).join("\n");
  return dialog(tr("复制为通用文本"), (close) =>
    el(
      "div",
      { className: "body" },
      el("p", { textContent: tr("把 {0} 个账号复制成每行一个的 otpauth:// 链接，可以导入很多别的验证器，或粘贴到文本文件里保存。", all.length) }),
      el("p", { className: "note error", textContent: tr("内容没有加密，谁拿到都能生成你的验证码。不要发给别人，用完就删掉，并清空剪贴板。") }),
      el(
        "div",
        { className: "row end" },
        button(tr("取消"), () => close()),
        button(
          tr("复制"),
          () => {
            close();
            copy(text);
          },
          "primary",
        ),
      ),
    ),
  );
}

// ---- 备份 ----

async function backup() {
  try {
    const name = await anypath.secret.backup(JSON.stringify({ v: 1, items: listed(state.items) }));
    if (name) toast(tr("已导出：{0}", name));
  } catch (e) {
    failed(e);
  }
}
async function restore() {
  try {
    const text = await anypath.secret.restore();
    if (text === null) return;
    const file = JSON.parse(text);
    if (file.v !== 1) throw Error(tr("内容来自更新的版本，请先更新插件"));
    const added = await join(file.items.map((i) => account(i)));
    toast(added ? tr("已添加 {0} 个账号", added) : tr("备份里的账号都已经有了"));
  } catch (e) {
    failed(e);
  }
}

// ---- 同步 ----

const sync = { running: false, again: false, state: "", error: "", time: 0, skew: 0 };
const troubles = {
  locked: tr("这台设备没有账号现在的同步密钥，暂时不能同步。验证码照常可用。"),
  empty: tr("空间服务器上的同步数据已被清空，本机的账号没有变。"),
};
async function syncNow(force = false) {
  if (!state.sync.on) return;
  if (sync.running) return void (sync.again = true);
  sync.running = true;
  sync.state = sync.error = "";
  try {
    const start = Date.now();
    let doc = await anypath.sync.get();
    if (doc.offline) throw Error(tr("连不上空间服务器，恢复后再同步"));
    sync.skew = doc.time - (start + Date.now()) / 2;
    for (let i = 0; ; i++) {
      if (i === 6) throw Error(tr("另一台设备也在修改，稍后再同步"));
      if (!doc.value && state.sync.seen && !force) {
        sync.state = "empty";
        break;
      }
      let theirs = {},
        current = false;
      if (doc.value && !force) {
        const opened = await anypath.secret.open(doc.value);
        if (!opened) {
          sync.state = "locked";
          break;
        }
        const d = JSON.parse(opened.text);
        if (d.v !== 1) throw Error(tr("内容来自更新的版本，请先更新插件"));
        theirs = clean(d.items);
        current = opened.current;
      }
      const at = changes;
      let write;
      await commit((s) => {
        s.items = merge(s.items, theirs);
        write = !current || !same(s.items, theirs);
        if (same(s.items, state.items) && write === s.sync.dirty) return false;
        s.sync.dirty = write;
      });
      if (write) {
        const sealed = await anypath.secret.seal(JSON.stringify({ v: 1, items: state.items })).catch((e) => {
          if (!/还没有同步密钥/.test(e.message)) throw e;
        });
        if (!sealed) {
          sync.state = "locked";
          break;
        }
        const r = await anypath.sync.set(sealed, doc.revision);
        if (!r.ok) {
          doc = r;
          force = false;
          continue;
        }
      }
      await commit((s) => {
        const dirty = changes !== at;
        if (s.sync.seen && s.sync.dirty === dirty) return false;
        s.sync.seen = true;
        s.sync.dirty = dirty;
      });
      if (changes !== at) sync.again = true;
      sync.time = Date.now();
      break;
    }
  } catch (e) {
    sync.error = said(e) || tr("同步失败");
  }
  sync.running = false;
  draw();
  if (sync.again) {
    sync.again = false;
    syncNow();
  }
}

async function startSync() {
  try {
    const ok = await dialog(tr("开启加密同步？"), (close) =>
      el(
        "div",
        { className: "body" },
        el("p", { textContent: tr("账号在本机加密后存到空间服务器，在你登录同一 AnyPath 账号的设备间同步。服务器只有密文。") }),
        el(
          "ul",
          { className: "points" },
          el("li", { textContent: tr("把同步密钥抄下来。所有设备都丢了时，没有它就找不回这些账号。") }),
          el("li", { textContent: tr("网站给的恢复码另外存一份，不要只靠验证码。") }),
          el("li", { textContent: tr("AnyPath 登录邮箱自己的验证码不要只放在这里，否则换新设备时可能登录不了。") }),
        ),
        el("div", { className: "row end" }, button(tr("取消"), () => close()), button(tr("开启"), () => close(true), "primary")),
      ),
    );
    if (!ok || !(await anypath.secret.setup())) return;
    await commit((s) => void (s.sync = { on: true, seen: false, dirty: true }));
    await syncNow();
    if (!sync.error && !sync.state) toast(tr("已开启同步"));
  } catch (e) {
    failed(e);
  }
}
// 请用户输入现在的密钥。仍打不开说明数据是用已经丢掉的密钥加密的。
async function unlock() {
  try {
    if (!(await anypath.secret.setup())) return;
    await syncNow();
    if (sync.state === "locked") await upload(tr("空间服务器上的旧数据用的是已经换掉的密钥，打不开了。用这台设备上的账号覆盖它。"));
  } catch (e) {
    failed(e);
  }
}
async function upload(text = tr("空间服务器上的内容会换成这台设备上的账号。")) {
  if (await ask(tr("重新上传？"), text, tr("上传"))) await syncNow(true);
}
async function stopSync() {
  const wipe = el("input", { type: "checkbox" });
  const ok = await dialog(tr("关闭同步？"), (close) =>
    el(
      "div",
      { className: "body" },
      el("p", { textContent: tr("本机的账号会保留，以后的修改不再同步。") }),
      el("label", { className: "tick" }, wipe, tr("同时删除空间服务器上的密文（其他设备也会停止同步）")),
      el("div", { className: "row end" }, button(tr("取消"), () => close()), button(tr("关闭同步"), () => close(true), "primary")),
    ),
  );
  if (!ok) return;
  try {
    if (wipe.checked) {
      const doc = await anypath.sync.get();
      const r = doc.offline ? { ok: false } : doc.value ? await anypath.sync.set("", doc.revision) : { ok: true };
      if (!r.ok) throw Error(tr("没能删除服务器上的数据，同步没有关闭，请稍后再试"));
    }
    await commit((s) => void (s.sync = { on: false, seen: false, dirty: false }));
    sync.state = sync.error = "";
    sync.skew = 0;
    draw();
  } catch (e) {
    failed(e);
  }
}

// 有事要处理时才出现的一行提示。
function notice() {
  const box = $("notice");
  const late = Math.round(Math.abs(sync.skew) / 1000);
  const content = !state.sync.on
    ? []
    : sync.state === "locked"
      ? [troubles.locked, button(tr("设置同步密钥"), unlock)]
      : sync.state === "empty"
        ? [troubles.empty, button(tr("重新上传"), () => upload()), button(tr("关闭同步"), stopSync)]
        : late > 20
          ? [tr("这台设备的时间和服务器相差 {0} 秒，验证码可能无效，请在系统设置里开启自动校时。", late)]
          : [];
  box.replaceChildren(...content);
  box.hidden = !content.length;
}
const clock = (t) => new Date(t).toLocaleTimeString(LANG === "zh" ? "zh-CN" : "en", { hour: "2-digit", minute: "2-digit" });
async function settings() {
  const body = el("div", { className: "body" });
  redraw = () => {
    const status = troubles[sync.state] || sync.error || (sync.running ? tr("正在同步…") : state.sync.dirty ? tr("有改动还没有同步") : sync.time ? tr("已同步 · {0}", clock(sync.time)) : tr("已开启"));
    const has = listed(state.items).length > 0;
    body.replaceChildren(
      el("h3", { textContent: tr("加密同步") }),
      ...(state.sync.on
        ? [hint(status), hint(tr("同步密钥在 AnyPath 的「设置 → 同步密钥」里查看。")), el("div", { className: "row" }, sync.state === "locked" ? button(tr("设置同步密钥"), unlock, "primary") : button(tr("立即同步"), () => syncNow().then(redraw)), button(tr("关闭同步"), stopSync))]
        : [hint(tr("默认关闭。开启后在你的电脑和手机间同步，服务器只保存密文。")), el("div", { className: "row" }, button(tr("开启同步"), startSync, "primary"))]),
      el("h3", { textContent: tr("加密备份") }),
      hint(tr("把全部账号导出成一个用密码加密的文件。恢复时只加入本机没有的账号。")),
      el("div", { className: "row" }, has ? button(tr("导出备份"), backup) : null, button(tr("从 AnyPath 备份恢复"), restore)),
      el("h3", { textContent: tr("其他验证器") }),
      hint(tr("用每行一个链接的通用文本，和别的验证器互相转移账号。")),
      el("div", { className: "row" }, button(tr("从其他验证器导入"), () => bring()), has ? button(tr("复制为通用文本"), plainText) : null),
    );
  };
  redraw();
  await dialog(tr("同步与备份"), () => body);
  redraw = undefined;
}

// ---- 开始 ----

$("add").onclick = () => add();
$("settings").onclick = () => settings();
$("arrange").onclick = () => {
  arranging = !arranging;
  $("query").value = "";
  draw();
};
$("query").oninput = draw;
$("query").onkeydown = (e) => {
  if (e.key === "Escape") {
    $("query").value = "";
    draw();
  }
};
function trouble(text, ...actions) {
  $("app").hidden = true;
  $("trouble").hidden = false;
  $("trouble").replaceChildren(el("h2", { textContent: tr("打不开") }), hint(text), el("div", { className: "row" }, ...actions));
}
async function begin() {
  const ready = await anypath.ready;
  device = ready.device || "";
  if (!anypath.secret || ready.platform === "web") return trouble(tr("「两步验证器」只能在 AnyPath 客户端里使用。"));
  $("trouble").hidden = true;
  try {
    const text = await anypath.secret.get();
    if (text) {
      const saved = JSON.parse(text);
      if (saved.v !== 1) throw Error(tr("内容来自更新的版本，请先更新插件"));
      state = { items: clean(saved.items), sync: saved.sync };
    }
  } catch (e) {
    const again = async () => {
      if (!(await ask(tr("重新开始？"), tr("本机打不开的内容会放到一边，从空列表开始。开启过同步或有备份时，可以再取回账号。"), tr("重新开始"), "danger"))) return;
      $("trouble").hidden = true;
      $("app").hidden = false;
      draw();
    };
    return trouble(said(e), button(tr("重试"), begin, "primary"), button(tr("重新开始"), again));
  }
  $("app").hidden = false;
  draw();
  anypath.sync.onChange(() => syncNow());
  addEventListener("online", () => syncNow());
  syncNow();
}
begin();
