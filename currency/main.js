// 汇率数据地址。来源须允许跨域读取（Access-Control-Allow-Origin: *）。
const RATES = "https://anypath.org/data/rates.json";
const $ = (id) => document.getElementById(id);
const names = new Map(CURRENCIES.map((c) => [c.code, c]));
let state = restore("", [...names.keys()]);
let busy = false;
let cards = new Map();

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
function badge(code) {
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
    input.setAttribute("aria-label", `${c.name} ${code} 金额`);
    // 在哪张卡片输入，哪张就是基准。
    input.onfocus = () => {
      if (state.base !== code) {
        const value = convert(parseAmount(state.amount) ?? NaN, state.base, code, rates());
        state.base = code;
        state.amount = plain(value);
        input.value = state.amount;
        commit(true);
      }
      input.select();
    };
    input.oninput = () => {
      state.base = code;
      state.amount = input.value;
      commit(true);
    };
    input.onkeydown = (e) => e.key === "Enter" && input.blur();
    const remove = el("button", { type: "button", className: "remove" }, "×");
    remove.setAttribute("aria-label", "移除 " + c.name);
    remove.onclick = (e) => {
      e.stopPropagation();
      state.list = state.list.filter((v) => v !== code);
      if (state.base === code) {
        const next = state.list[0];
        state.amount = plain(convert(parseAmount(state.amount) ?? NaN, code, next, rates()));
        state.base = next;
      }
      build();
      commit();
    };
    const rate = el("span", { className: "rate" });
    const card = el(
      "div",
      { className: "card" },
      badge(code),
      el("div", { className: "who" }, el("b", {}, code), el("span", {}, c.name), el("em", { className: "tag" }, "基准")),
      rate,
      input,
      ...(state.list.length > 1 ? [remove] : []),
    );
    card.onclick = (e) => e.target !== input && input.focus();
    cards.set(code, { card, input, rate });
    return card;
  });
  const add = el("button", { type: "button", className: "new" }, el("b", {}, "＋"), "添加币种");
  add.onclick = openPicker;
  $("cards").replaceChildren(...nodes, add);
  update();
}
function update() {
  const amount = parseAmount(state.amount);
  for (const [code, { card, input, rate }] of cards) {
    const base = code === state.base;
    card.classList.toggle("base", base);
    const unit = convert(1, state.base, code, rates());
    rate.textContent = base
      ? "在任一卡片输入金额即以它为基准"
      : unit === null
        ? "暂无汇率"
        : `1 ${state.base} = ${format(unit)} ${code}`;
    if (base) {
      if (document.activeElement !== input) input.value = state.amount;
    } else {
      const value = amount === null ? null : convert(amount, state.base, code, rates());
      input.value = value === null ? "" : format(value);
    }
  }
  const bad = state.amount.trim() && amount === null;
  if (bad) $("hint").textContent = "请输入数字";
  else if ($("hint").textContent === "请输入数字") $("hint").textContent = "";
  const time = $("time");
  time.textContent = state.quote ? "汇率日期 " + (state.quote.date || "未知") : "尚无汇率";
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
      ? "未能更新，正在使用上次的汇率"
      : "未能获取汇率，请检查网络后点刷新";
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
          add.setAttribute("aria-label", `添加 ${c.name} ${c.code}`);
          add.onclick = () => {
            state.list.push(c.code);
            build();
            commit();
            results();
            $("query").focus();
          };
          return el("li", {}, add);
        })
      : [el("li", { className: "empty" }, "没有匹配的币种")]),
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
$("picker").onclick = (e) => e.target === $("picker") && closePicker();
$("picker").onkeydown = (e) => e.key === "Escape" && closePicker();
$("query").oninput = results;
$("refresh").onclick = () => refresh(true);

const paint = (theme) => (document.documentElement.dataset.theme = theme);
anypath.ready.then(async () => {
  paint(anypath.theme);
  anypath.onTheme(paint);
  state = restore(await anypath.storage.get().catch(() => ""), [...names.keys()]);
  build();
  if (stale(state.fetched, Date.now())) refresh(false);
});
