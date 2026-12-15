// 汇率数据地址。来源须允许跨域读取（Access-Control-Allow-Origin: *）。
const RATES = "https://anypath.org/data/rates.json";
const $ = (id) => document.getElementById(id);
const names = new Map(CURRENCIES.map((c) => [c.code, c]));
let state = restore("", [...names.keys()]);
let busy = false;

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
// 汇率数据里有的币种才可选；还没有数据时全部可选。
const offered = () =>
  CURRENCIES.filter((c) => !state.quote || state.quote.rates[c.code] > 0);

function draw() {
  const base = names.get(state.base);
  $("base-name").textContent = base.name;
  $("base-code").textContent = base.code;
  const amount = parseAmount(state.amount);
  const rates = state.quote ? state.quote.rates : {};
  const rows = state.list
    .filter((code) => code !== state.base)
    .map((code) => {
      const c = names.get(code);
      const value = amount === null ? null : convert(amount, state.base, code, rates);
      const unit = convert(1, state.base, code, rates);
      const pick = el(
        "button",
        { type: "button", className: "row", title: "设为基准" },
        el("span", { className: "who" }, el("b", {}, code), el("small", {}, c.name)),
        el(
          "span",
          { className: "value" },
          el("strong", {}, format(value)),
          el("small", {}, unit === null ? "暂无汇率" : `1 ${state.base} = ${format(unit)} ${code}`),
        ),
      );
      pick.setAttribute("aria-label", `${c.name} ${code}`);
      pick.onclick = () => {
        state.base = code;
        commit();
      };
      const remove = el("button", { type: "button", className: "remove" }, "×");
      remove.setAttribute("aria-label", "移除 " + c.name);
      remove.onclick = () => {
        state.list = state.list.filter((v) => v !== code);
        commit();
      };
      return el("li", {}, pick, remove);
    });
  $("list").replaceChildren(
    ...(rows.length ? rows : [el("li", { className: "empty" }, "点“添加币种”加入要换算的货币")]),
  );
  $("time").textContent = state.quote
    ? "汇率日期 " + (state.quote.date || "未知")
    : "尚无汇率";
  if (state.amount.trim() && amount === null) $("hint").textContent = "请输入数字";
  else if ($("hint").textContent === "请输入数字") $("hint").textContent = "";
  if (!$("picker").hidden) results();
}
function results() {
  const found = search($("query").value, offered(), state.list);
  $("results").replaceChildren(
    ...(found.length
      ? found.map((c) => {
          const add = el(
            "button",
            { type: "button", className: "row" },
            el("b", {}, c.code),
            el("span", { className: "who" }, c.name, el("small", {}, c.places)),
          );
          add.setAttribute("aria-label", `添加 ${c.name} ${c.code}`);
          add.onclick = () => {
            state.list.push(c.code);
            commit();
          };
          return el("li", {}, add);
        })
      : [el("li", { className: "empty" }, "没有匹配的币种")]),
  );
}
let saving;
function commit(later) {
  draw();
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
  if (manual) $("hint").textContent = "正在更新汇率…";
  try {
    const response = await fetch(RATES, { cache: "no-store" });
    if (!response.ok) throw Error();
    const quote = normalize(await response.json());
    if (!quote) throw Error();
    state.quote = quote;
    state.fetched = Date.now();
    $("hint").textContent = manual ? "汇率已更新" : "";
    commit();
  } catch {
    $("hint").textContent = state.quote
      ? "未能更新，正在使用上次的汇率"
      : "未能获取汇率，请检查网络后点刷新";
  } finally {
    busy = false;
    $("refresh").disabled = false;
  }
}

$("amount").oninput = (e) => {
  state.amount = e.target.value;
  commit(true);
};
$("refresh").onclick = () => refresh(true);
$("add").onclick = () => {
  $("picker").hidden = false;
  $("query").value = "";
  results();
  $("query").focus();
};
$("close").onclick = () => ($("picker").hidden = true);
$("query").oninput = results;

const paint = (theme) => (document.documentElement.dataset.theme = theme);
anypath.ready.then(async () => {
  paint(anypath.theme);
  anypath.onTheme(paint);
  state = restore(await anypath.storage.get().catch(() => ""), [...names.keys()]);
  $("amount").value = state.amount;
  draw();
  if (stale(state.fetched, Date.now())) refresh(false);
});
