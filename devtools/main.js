// 开发工具箱：界面。计算在 json.js、time.js、codec.js、regex.js 和 qr.js。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
};
function toast(text, type = "ok") {
  const node = el("div", { className: "toast " + type }, text);
  node.setAttribute("role", type === "error" ? "alert" : "status");
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" ? 9000 : 4000);
}
function copy(text) {
  if (!text) return toast(tr("还没有结果"), "error");
  const before = document.activeElement;
  const area = el("textarea", { value: text });
  document.body.append(area);
  area.select();
  const done = document.execCommand("copy");
  area.remove();
  before?.focus();
  toast(done ? tr("已复制") : tr("没能复制，请手动选中"), done ? "ok" : "error");
}
const say = (id, text, bad = false) => {
  $(id).textContent = text;
  $(id).className = "message " + (bad ? "warn" : "hint");
};
// 名称、值、复制按钮的一行。
const valueRow = (name, value) => {
  const b = el("button", { type: "button", className: "btn", textContent: tr("复制"), onclick: () => copy(value) });
  b.setAttribute("aria-label", tr("复制{0}", name));
  return el("div", {}, el("span", { textContent: name }), el("code", { textContent: value }), b);
};
// 内容多时等停下来再算。
const soon = (run) => {
  let timer;
  return (e) => {
    clearTimeout(timer);
    const size = e?.target?.value?.length || 0;
    if (size < 20000) run();
    else timer = setTimeout(run, 300);
  };
};
const count = (n) => new Intl.NumberFormat(LOCALE).format(n);

// 只记住选项，不保存输入的内容。
const options = { tab: "json", indent: "2", sort: false, zone: "", kind: "base64", way: "encode", flags: "", level: "M" };
const remember = (change) => {
  Object.assign(options, change);
  anypath.storage.set(JSON.stringify(options)).catch(() => {});
};

// ---- JSON ----

function drawJson() {
  const text = $("json-in").value;
  $("json-out").value = "";
  if (!text.trim()) return say("json-message", tr("数字和字符串保持原样，大整数不会丢失精度。"));
  try {
    let node = parseJson(text),
      note = "";
    const inner = unwrapJson(node);
    if (inner) ((node = inner), (note = tr("输入是被转义过的字符串，已还原。")));
    $("json-out").value = writeJson(node, { indent: { 2: "  ", 4: "    ", tab: "\t", 0: "" }[options.indent], sort: options.sort });
    say("json-message", note || tr("格式正确，{0}", node.items ? tr("数组，共 {0} 项", count(node.items.length)) : node.pairs ? tr("对象，共 {0} 个键", count(node.pairs.length)) : tr("单个值")));
  } catch (e) {
    say("json-message", said(e), true);
  }
}
$("json-in").oninput = soon(drawJson);
$("json-indent").onchange = (e) => (remember({ indent: e.target.value }), drawJson());
$("json-sort").onchange = (e) => (remember({ sort: e.target.checked }), drawJson());
$("json-clear").onclick = () => (($("json-in").value = ""), drawJson(), $("json-in").focus());
$("json-copy").onclick = () => copy($("json-out").value);

// ---- 时间 ----

const here = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const zone = () => options.zone || here;
function zones() {
  const near = ["UTC", "Asia/Shanghai", "Asia/Tokyo", "Asia/Singapore", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles"];
  const names = { "Asia/Shanghai": tr("北京"), "Asia/Tokyo": tr("东京"), "Asia/Singapore": tr("新加坡"), "Europe/London": tr("伦敦"), "Europe/Berlin": tr("柏林"), "America/New_York": tr("纽约"), "America/Los_Angeles": tr("洛杉矶") };
  const all = Intl.supportedValuesOf?.("timeZone") || [];
  const list = el("optgroup", { label: tr("全部") }, all.filter((z) => !near.includes(z)).map((z) => el("option", { value: z, textContent: z.replaceAll("_", " ") })));
  $("time-zone").append(el("option", { value: "", textContent: tr("本机时区（{0}）", here) }), ...near.map((z) => el("option", { value: z, textContent: names[z] || z })), list);
  $("time-zone").value = options.zone;
  if ($("time-zone").selectedIndex < 0) ((options.zone = ""), ($("time-zone").value = ""));
}
function drawTime() {
  const now = Date.now();
  let parsed = null,
    error = "";
  try {
    parsed = parseTime($("time-in").value, zone(), now);
  } catch (e) {
    error = said(e);
  }
  if (error) {
    $("time-out").hidden = true;
    return say("time-message", error, true);
  }
  const live = !parsed;
  const d = describeTime(live ? BigInt(now - (now % 1000)) * 1000000n : parsed.ns, zone(), now);
  say("time-message", live ? tr("现在的时间") : (parsed.unit ? tr("按{0}识别，", UNITS[parsed.unit][0]) : "") + d.relative);
  $("time-out").hidden = false;
  const rows = [[tr("时间 {0}", d.zone), d.local], ["UTC", d.utc], ["ISO 8601", d.iso], [tr("秒"), d.s], [tr("毫秒"), d.ms]];
  if (!live && (parsed.unit === "us" || parsed.unit === "ns" || !d.ns.endsWith("000000"))) rows.push([tr("微秒"), d.us], [tr("纳秒"), d.ns]);
  // 走动时只换文字，免得打断选中和焦点。
  const old = $("time-out").children;
  if (live && old.length === rows.length) rows.forEach(([name, value], i) => ((old[i].children[0].textContent = name), (old[i].children[1].textContent = value), (old[i].children[2].onclick = () => copy(value))));
  else $("time-out").replaceChildren(...rows.map((r) => valueRow(...r)));
}
$("time-in").oninput = drawTime;
$("time-zone").onchange = (e) => (remember({ zone: e.target.value }), drawTime());
$("time-now").onclick = () => (($("time-in").value = String(Date.now())), drawTime());
setInterval(() => options.tab === "time" && !document.hidden && !$("time-in").value.trim() && getSelection().isCollapsed && drawTime(), 1000);

// ---- 编码 ----

for (const [id, c] of Object.entries(CODECS)) $("codec-kind").append(el("option", { value: id, textContent: c.name }));
$("codec-kind").append(el("option", { value: "jwt", textContent: tr("读取 JWT") }), el("option", { value: "digest", textContent: tr("摘要（MD5、SHA）") }));
function drawCodec() {
  const text = $("codec-in").value,
    kind = options.kind,
    two = !!CODECS[kind];
  $("codec-way").hidden = $("codec-swap").hidden = !two;
  $("codec-out").hidden = kind === "digest";
  $("codec-copy").hidden = kind === "digest";
  $("codec-digests").hidden = kind !== "digest";
  $("codec-out").value = "";
  if (kind === "digest") {
    $("codec-digests").replaceChildren(...Object.entries(digests(text)).map((r) => valueRow(...r)));
    return say("codec-message", text ? tr("按 UTF-8 计算，共 {0} 字节", count(new TextEncoder().encode(text).length)) : tr("还没有输入，下面是空内容的摘要"));
  }
  if (!text) return say("codec-message", "");
  try {
    if (kind === "jwt") {
      const { header, payload } = readJwt(text);
      const show = (t) => {
        try {
          return writeJson(parseJson(t));
        } catch {
          return t;
        }
      };
      $("codec-out").value = show(header) + "\n\n" + show(payload);
      let times = "";
      try {
        const p = JSON.parse(payload);
        times = [["iat", tr("签发于")], ["nbf", tr("生效于")], ["exp", tr("到期于")]]
          .filter(([k]) => typeof p[k] === "number")
          .map(([k, name]) => {
            const d = describeTime(BigInt(Math.floor(p[k])) * 1000000000n, here);
            return tr("{0} {1}（{2}）", name, d.local.slice(0, 19), d.relative);
          })
          .join(tr("，"));
      } catch {}
      return say("codec-message", tr("没有验证签名。{0}", times && tr("{0}。", times)));
    }
    const r = CODECS[kind][options.way](text);
    $("codec-out").value = r.text;
    say("codec-message", r.note || "", !!r.note);
  } catch (e) {
    say("codec-message", said(e), true);
  }
}
$("codec-in").oninput = soon(drawCodec);
$("codec-kind").onchange = (e) => (remember({ kind: e.target.value }), drawCodec());
$("codec-way").onchange = (e) => (remember({ way: e.target.value }), drawCodec());
$("codec-copy").onclick = () => copy($("codec-out").value);
$("codec-swap").onclick = () => {
  if (!$("codec-out").value) return toast(tr("还没有结果"), "error");
  $("codec-in").value = $("codec-out").value;
  const way = options.way === "encode" ? "decode" : "encode";
  document.querySelector(`[name=way][value=${way}]`).checked = true;
  remember({ way });
  drawCodec();
};

// ---- 正则 ----

const LONGEST = 200000;
function drawRegex() {
  const source = $("pattern").value,
    text = $("regex-in").value;
  let found = [],
    result = "";
  $("pattern").removeAttribute("aria-invalid");
  const done = (message, bad) => {
    say("regex-message", message, bad);
    $("regex-out").value = result;
    marks(text, found);
    const shown = found.slice(0, 200);
    $("regex-list").replaceChildren(
      ...(shown.length
        ? shown.map((m) =>
            el(
              "li",
              {},
              el("small", { textContent: tr("第 {0} 个字符起", count(m.index + 1)) }),
              el("code", { textContent: m.text || tr("（空）") }),
              m.groups.map((g, i) => {
                const name = Object.keys(names).find((k) => names[k].includes(i + 1));
                return el("small", {}, `${name ? `$<${name}>` : `$${i + 1}`}　`, g ? el("code", { textContent: g.text || tr("（空）") }) : tr("没有参与匹配"));
              }),
            ),
          )
        : [el("li", { className: "hint", textContent: tr("匹配的内容和分组显示在这里") })]),
      ...(found.length > shown.length ? [el("li", { className: "hint", textContent: tr("只列出前 {0} 个", shown.length) })] : []),
    );
  };
  let names = {};
  if (!source) return done("");
  if (text.length > LONGEST) return done(tr("文字太长，最多 {0} 个字符", count(LONGEST)), true);
  try {
    const re = compileRegex(source, options.flags);
    names = re.names;
    const r = runRegex(re, text);
    found = r.found;
    if (r.stopped) return done(tr("回溯太多，已停止{0}。检查有没有嵌套的重复，如 (a+)+", found.length ? tr("，之前找到 {0} 个", count(found.length)) : ""), true);
    result = replaceAll(re, text, found, $("regex-replace").value);
    done(!text ? "" : found.length >= 5000 ? tr("匹配太多，只处理前 5,000 个") : found.length ? tr("{0} 个匹配", count(found.length)) : tr("没有匹配"));
  } catch (e) {
    $("pattern").setAttribute("aria-invalid", "true");
    done(e instanceof SyntaxError ? tr("表达式有误：{0}", said(e).replace(/^Invalid regular expression: (\/.*\/\w*: )?/s, "")) : said(e), true);
  }
}
function marks(text, found) {
  const out = [];
  let from = 0;
  for (const m of found.slice(0, 2000)) {
    out.push(text.slice(from, m.index), el("mark", { textContent: m.text }));
    from = m.index + m.text.length;
  }
  out.push(text.slice(from) + "\n");
  $("regex-marks").replaceChildren(...out);
  scrolled();
}
const scrolled = () => ($("regex-marks").scrollTop = $("regex-in").scrollTop);
$("regex-in").onscroll = scrolled;
for (const id of ["pattern", "regex-in", "regex-replace"]) $(id).oninput = soon(drawRegex);
$("flags").onchange = () => {
  remember({ flags: [...$("flags").querySelectorAll("input:checked")].map((x) => x.value).join("") });
  drawRegex();
};
$("regex-copy").onclick = () => copy($("regex-out").value);

// ---- 二维码 ----

let svg = "";
function drawQr() {
  const text = $("qr-in").value;
  svg = "";
  $("qr-image").replaceChildren();
  if (!text) {
    $("qr-image").append(el("p", { className: "hint", textContent: tr("二维码显示在这里") }));
    return say("qr-message", "");
  }
  try {
    const grid = qrCode(text, options.level);
    svg = qrSvg(grid);
    const image = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    image.setAttribute("role", "img");
    image.setAttribute("aria-label", tr("二维码"));
    $("qr-image").append(image);
    say("qr-message", grid.length > 100 ? tr("内容较多，二维码很密，手机可能不好扫") : "");
  } catch (e) {
    say("qr-message", said(e), true);
  }
}
$("qr-in").oninput = soon(drawQr);
$("qr-level").onchange = (e) => (remember({ level: e.target.value }), drawQr());
$("qr-copy").onclick = () => copy(svg);
$("qr-scan").onclick = async () => {
  try {
    const text = await anypath.request("qr.scan");
    if (!text) return;
    $("qr-in").value = text;
    drawQr();
    toast(tr("已识别，内容在输入框里"));
  } catch (e) {
    if (!/取消|拒绝/.test(e.message)) toast(said(e) || tr("没能识别"), "error");
  }
};

// ---- 页面 ----

const tabs = { json: ["json-in", drawJson], time: ["time-in", drawTime], codec: ["codec-in", drawCodec], regex: ["pattern", drawRegex], qr: ["qr-in", drawQr] };
function go(name, focus = true) {
  options.tab = name;
  for (const t of Object.keys(tabs)) {
    $(t).hidden = t !== name;
    $("tab-" + t).setAttribute("aria-selected", t === name);
  }
  tabs[name][1]();
  // 手机上不主动弹出键盘。
  if (focus && matchMedia("(pointer: fine)").matches) $(tabs[name][0]).focus();
}
for (const t of Object.keys(tabs)) $("tab-" + t).onclick = () => (go(t), remember({}));

// 铺到宿主的标题栏那一行，告诉它哪一段空着、可以拖动窗口。
let told = "";
function titleBar() {
  if (!anypath.titleBar) return;
  document.body.classList.toggle("titled", parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--anypath-title-height")) > 0);
  const r = $("space").getBoundingClientRect();
  const now = [Math.ceil(r.left), Math.floor(r.right)];
  if (told === String(now)) return;
  told = String(now);
  anypath.titleBar(...now).catch(() => {});
}
const moved = new ResizeObserver(titleBar);
for (const n of [document.documentElement, $("space"), $("tabs")]) moved.observe(n);
new MutationObserver(titleBar).observe(document.documentElement, { attributeFilter: ["style"] });

async function begin() {
  try {
    const saved = JSON.parse((await anypath.storage.get()) || "{}");
    for (const k of Object.keys(options)) if (typeof saved[k] === typeof options[k]) options[k] = saved[k];
  } catch {}
  if (!tabs[options.tab]) options.tab = "json";
  zones();
  $("json-indent").value = options.indent;
  $("json-sort").checked = options.sort;
  $("codec-kind").value = options.kind;
  if ($("codec-kind").selectedIndex < 0) $("codec-kind").value = options.kind = "base64";
  if (!CODECS.base64[options.way]) options.way = "encode";
  document.querySelector(`[name=way][value=${options.way}]`).checked = true;
  options.flags = options.flags.replace(/[^imsu]/g, "");
  for (const x of $("flags").querySelectorAll("input")) x.checked = options.flags.includes(x.value);
  $("qr-level").value = options.level;
  if ($("qr-level").selectedIndex < 0) $("qr-level").value = options.level = "M";
  titleBar();
  go(options.tab, false);
}
begin();
