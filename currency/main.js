// 汇率数据地址。来源须允许跨域读取（Access-Control-Allow-Origin: *）。
const RATES = "https://anypath.org/data/rates.json";
const $ = (id) => document.getElementById(id);
const names = new Map(CURRENCIES.map((c) => [c.code, c]));
let state = restore("", [...names.keys()]);
let busy = false;
let cards = new Map();
// 切换基准时保留换算出的精确值，来回切换不会累积舍入误差；用户一输入就以输入为准。
let exact = null;
const amountValue = () => exact ?? parseAmount(state.amount);
const ICON = {
  copy: '<path d="M9 9h10v11H9zM5 15V4h10" />',
  done: '<path d="M5 12.5l4.5 4.5L19 7" />',
  grip: '<path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" />',
};
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICON[name];
  return svg;
}
// 框架内由点击触发，浏览器允许写剪贴板，无需宿主确认。
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = el("textarea", { value: text, readOnly: true });
    area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
// 有国旗的货币显示国旗，图片以 data 地址载入，多面旗帜的内部 id 互不干扰。
function badge(code) {
  const svg = FLAGS[code];
  if (svg) {
    const img = el("img", { src: "data:image/svg+xml," + encodeURIComponent(svg), alt: "" });
    const node = el("span", { className: "symbol flag" }, img);
    node.setAttribute("aria-hidden", "true");
    return node;
  }
  const text = symbol(code);
  const node = el("span", { className: "symbol" + (text.length > 2 ? " long" : "") }, text);
  node.style.setProperty("--hue", hue(code));
  node.setAttribute("aria-hidden", "true");
  return node;
}
// 汇率数据里有的币种才可选；还没有数据时全部可选。
const offered = () =>
  CURRENCIES.filter((c) => !state.quote || state.quote.rates[c.code] > 0);
const rates = () => (state.quote ? state.quote.rates : {});

// 列表成员变化时重建卡片；输入金额时只更新数值，不打断正在输入的框。
function build() {
  cards = new Map();
  const nodes = state.list.map((code) => {
    const c = names.get(code);
    const input = el("input", {
      inputMode: "decimal",
      autocomplete: "off",
      maxLength: 20,
      placeholder: "0",
    });
    input.setAttribute("aria-label", tr("{0} {1} 金额", c.name, code));
    // 在哪张卡片输入，哪张就是基准。
    input.onfocus = () => {
      if (state.base !== code) {
        const value = convert(amountValue() ?? NaN, state.base, code, rates());
        exact = value;
        state.base = code;
        state.amount = plain(value);
        input.value = state.amount;
        commit(true);
      }
      input.select();
    };
    input.oninput = () => {
      exact = null;
      state.base = code;
      state.amount = input.value;
      commit(true);
    };
    // 处理函数返回 false 会取消按键，所以写成语句，不返回比较结果。
    input.onkeydown = (e) => {
      if (e.key === "Enter") input.blur();
    };
    const remove = el("button", { type: "button", className: "remove" }, "×");
    remove.setAttribute("aria-label", tr("移除 {0}", c.name));
    remove.onclick = (e) => {
      e.stopPropagation();
      state.list = state.list.filter((v) => v !== code);
      if (state.base === code) {
        const next = state.list[0];
        exact = convert(amountValue() ?? NaN, code, next, rates());
        state.amount = plain(exact);
        state.base = next;
      }
      build();
      commit();
    };
    const copy = el("button", { type: "button", className: "copy" }, icon("copy"));
    copy.setAttribute("aria-label", tr("复制{0}金额", c.name));
    copy.title = tr("复制金额");
    // 先停止冒泡：复制在微任务里换图标，等冒泡到卡片时目标已脱离文档。
    copy.onclick = async (e) => {
      e.stopPropagation();
      const value = code === state.base ? amountValue() : convert(amountValue() ?? NaN, state.base, code, rates());
      const text = plain(value);
      if (!text) return;
      if (await copyText(text)) {
        copy.replaceChildren(icon("done"));
        copy.classList.add("done");
        copy.setAttribute("aria-label", tr("已复制"));
        setTimeout(() => {
          copy.replaceChildren(icon("copy"));
          copy.classList.remove("done");
          copy.setAttribute("aria-label", tr("复制{0}金额", c.name));
        }, 1200);
      } else $("hint").textContent = tr("无法复制，请选中数字后手动复制");
    };
    const grip = el("button", { type: "button", className: "grip" }, icon("grip"));
    grip.setAttribute("aria-label", tr("拖动排序 {0}", c.name));
    grip.title = tr("拖动排序，或按方向键移动");
    grip.onkeydown = (e) => {
      const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const from = state.list.indexOf(code);
      const next = move(state.list, from, from + step);
      if (next === state.list) return;
      reorder(next);
      cards.get(code).grip.focus();
    };
    const rate = el("span", { className: "rate" });
    const card = el(
      "div",
      { className: "card" },
      badge(code),
      el("div", { className: "who" }, el("b", {}, code), el("span", {}, c.name), el("em", { className: "tag" }, tr("基准"))),
      rate,
      el("div", { className: "amount" }, input, copy),
      el("div", { className: "tools" }, ...(state.list.length > 1 ? [grip, remove] : [])),
    );
    card.dataset.code = code;
    card.onclick = (e) => {
      if (dragged) return (dragged = false);
      if (!e.target.closest("button, input")) input.focus();
    };
    card.addEventListener("pointerdown", (e) => press(e, card, e.target.closest(".grip")));
    cards.set(code, { card, input, rate, grip });
    return card;
  });
  $("cards").replaceChildren(...nodes);
  update();
}
// 动画移动卡片：记下旧位置，改顺序后从旧位置滑到新位置。
function animate(change) {
  const before = new Map([...cards].map(([code, { card }]) => [code, card.getBoundingClientRect()]));
  change();
  for (const [code, { card }] of cards) {
    if (card.classList.contains("dragging")) continue;
    const a = before.get(code),
      b = card.getBoundingClientRect();
    if (a && (a.left !== b.left || a.top !== b.top))
      card.animate(
        [{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: "none" }],
        { duration: 160, easing: "ease-out" },
      );
  }
}
function reorder(next) {
  animate(() => {
    for (const code of next) $("cards").append(cards.get(code).card);
  });
  state.list = next;
  commit();
}
// 拖动排序：鼠标移动几像素即开始，触屏长按开始，握柄上立即开始。
let drag = null;
let dragged = false;
function press(e, card, immediate) {
  if (e.button !== 0 || (!immediate && e.target.closest("input, button"))) return;
  const start = { x: e.clientX, y: e.clientY };
  const touch = e.pointerType !== "mouse";
  let timer = 0;
  const begin = () => {
    drag = { card, id: e.pointerId };
    card.classList.add("dragging");
    card.setPointerCapture(e.pointerId);
    navigator.vibrate?.(10);
  };
  const moveTo = (ev) => {
    if (!drag) {
      const far = Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > (touch ? 8 : 5);
      if (!far) return;
      if (touch && !immediate) return stop();
      begin();
    }
    ev.preventDefault();
    if (ev.clientY < 40) scrollBy(0, -12);
    else if (ev.clientY > innerHeight - 40) scrollBy(0, 12);
    card.style.pointerEvents = "none";
    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".card");
    card.style.pointerEvents = "";
    // 正在滑动的卡片还停在旧位置附近，跳过以免来回交换。
    if (!over || over === card || over.getAnimations().length) return;
    const items = [...$("cards").children];
    const after = items.indexOf(over) > items.indexOf(card);
    animate(() => $("cards").insertBefore(card, after ? over.nextSibling : over));
  };
  const stop = () => {
    clearTimeout(timer);
    removeEventListener("pointermove", moveTo);
    removeEventListener("pointerup", stop);
    removeEventListener("pointercancel", stop);
    card.removeEventListener("touchmove", hold);
    if (!drag) return;
    card.classList.remove("dragging");
    drag = null;
    dragged = true;
    setTimeout(() => (dragged = false), 0);
    const next = [...$("cards").querySelectorAll(".card")].map((c) => c.dataset.code);
    if (next.join() !== state.list.join()) {
      state.list = next;
      commit();
    }
  };
  // 长按开始后阻止页面滚动。
  const hold = (ev) => drag && ev.preventDefault();
  card.addEventListener("touchmove", hold, { passive: false });
  addEventListener("pointermove", moveTo, { passive: false });
  addEventListener("pointerup", stop);
  addEventListener("pointercancel", stop);
  if (immediate) e.preventDefault();
  if (touch && !immediate) timer = setTimeout(begin, 350);
}
function update() {
  const amount = amountValue();
  for (const [code, { card, input, rate }] of cards) {
    const base = code === state.base;
    card.classList.toggle("base", base);
    const unit = convert(1, state.base, code, rates());
    rate.textContent = base
      ? tr("在任一卡片输入金额即以它为基准")
      : unit === null
        ? tr("暂无汇率")
        : `1 ${state.base} = ${format(unit)} ${code}`;
    if (base) {
      if (document.activeElement !== input) input.value = state.amount;
    } else {
      const value = amount === null ? null : convert(amount, state.base, code, rates());
      input.value = value === null ? "" : format(value);
    }
  }
  const bad = state.amount.trim() && amount === null;
  if (bad) $("hint").textContent = tr("请输入数字");
  else if ($("hint").textContent === tr("请输入数字")) $("hint").textContent = "";
  const time = $("time");
  time.textContent = state.quote ? tr("汇率日期 {0}", (state.quote.date || tr("未知"))) : tr("尚无汇率");
}
let saving;
function commit(later) {
  update();
  // 连续输入金额时合并成一次写入，其余改动立即保存。
  clearTimeout(saving);
  const save = () => anypath.storage.set(JSON.stringify(state)).catch(() => {});
  if (later) saving = setTimeout(save, 300);
  else save();
}
async function refresh(manual) {
  if (busy) return;
  busy = true;
  $("refresh").disabled = true;
  $("refresh").classList.add("busy");
  try {
    const response = await fetch(RATES, { cache: "no-store" });
    if (!response.ok) throw Error();
    const quote = normalize(await response.json());
    if (!quote) throw Error();
    state.quote = quote;
    state.fetched = Date.now();
    $("time").classList.remove("offline");
    $("hint").textContent = "";
    commit();
  } catch {
    $("time").classList.add("offline");
    $("hint").textContent = state.quote
      ? tr("未能更新，正在使用上次的汇率")
      : tr("未能获取汇率，请检查网络后点刷新");
  } finally {
    busy = false;
    $("refresh").disabled = false;
    $("refresh").classList.remove("busy");
    if (manual && !$("hint").textContent) $("hint").textContent = "";
  }
}

function results() {
  const found = search($("query").value, offered(), state.list);
  $("results").replaceChildren(
    ...(found.length
      ? found.map((c) => {
          const add = el(
            "button",
            { type: "button" },
            badge(c.code),
            el("span", {}, el("b", {}, `${c.code} · ${c.name}`), el("small", {}, c.places)),
          );
          add.setAttribute("aria-label", tr("添加 {0} {1}", c.name, c.code));
          add.onclick = () => {
            state.list.push(c.code);
            build();
            commit();
            results();
            $("query").focus();
          };
          return el("li", {}, add);
        })
      : [el("li", { className: "empty" }, tr("没有匹配的币种"))]),
  );
}
function openPicker() {
  $("picker").hidden = false;
  $("query").value = "";
  results();
  $("query").focus();
}
const closePicker = () => {
  $("picker").hidden = true;
  $("add").focus();
};
$("add").onclick = openPicker;
$("close").onclick = closePicker;
$("picker").onclick = (e) => {
  if (e.target === $("picker")) closePicker();
};
$("picker").onkeydown = (e) => {
  if (e.key === "Escape") closePicker();
};
$("query").oninput = results;
$("refresh").onclick = () => refresh(true);

const paint = (theme) => (document.documentElement.dataset.theme = theme);
anypath.ready.then(async () => {
  paint(anypath.theme);
  anypath.onTheme(paint);
  state = restore(await anypath.storage.get().catch(() => ""), [...names.keys()]);
  exact = null;
  build();
  if (stale(state.fetched, Date.now())) refresh(false);
});
