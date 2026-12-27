// 网络工具箱：代理与直连比较、延迟、DNS 和测速。测量都在本机程序
// ../nettools-service 里做，页面只发起和显示；离开页面就不再测。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const { dataset, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, dataset);
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
};
const button = (text, run, style = "", label) => {
  const b = el("button", { type: "button", className: "btn " + style, textContent: text, onclick: run });
  if (label) b.setAttribute("aria-label", label);
  return b;
};
const hint = (...c) => el("p", { className: "hint" }, ...c);

function toast(text, type = "ok") {
  const node = el("div", { className: "toast " + type }, text);
  node.setAttribute("role", type === "error" ? "alert" : "status");
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" ? 9000 : 4000);
}
const failed = (e) => toast(e.message || "操作失败", "error");

async function call(name, value = {}) {
  const r = await anypath.local(name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  let body;
  try {
    body = JSON.parse(r.body);
  } catch {
    throw Error("操作失败");
  }
  if (r.status !== 200) throw Error(body.error || "操作失败");
  return body;
}

function copy(text) {
  const before = document.activeElement;
  const area = el("textarea", { value: text });
  ($("box").open ? $("box") : document.body).append(area);
  area.select();
  const done = document.execCommand("copy");
  area.remove();
  before?.focus();
  toast(done ? "已复制" : "没能复制，请手动选中", done ? "ok" : "error");
}

// 对话框。draw(close) 返回内容；关闭后以 close 的参数完成。
function dialog(title, draw) {
  return new Promise((done) => {
    const box = $("box");
    const close = (value) => {
      box.close();
      box.replaceChildren();
      done(value);
    };
    box.replaceChildren(el("h3", { id: "box-title", textContent: title }), draw(close));
    box.oncancel = () => done();
    box.showModal();
    box.querySelector("[data-first]")?.focus();
  });
}

// ---- 数据 ----

let state = { proxy: "", addresses: [], settings: { sites: [], dns: "", speed: "", all: false }, defaults: [] };
async function load() {
  const r = await anypath.local("state");
  const next = JSON.parse(r.body);
  if (r.status !== 200) throw Error(next.error || "读取失败");
  state = next;
}
const routes = () => (state.proxy ? ["direct", "proxy"] : ["direct"]);
const routeName = { direct: "直连", proxy: "代理" };
const save = async (change) => {
  await call("settings", { ...state.settings, ...change });
  await load();
};

// ---- 概况 ----

const exits = {}; // 线路 → 国内外 → 结果；正在查的为 null
const visits = {}; // 线路 → 网址 → 结果
let round = 0;
const countries = new Intl.DisplayNames(["zh-CN"], { type: "region" });
const countryName = (code) => {
  try {
    return countries.of(code);
  } catch {
    return code || "";
  }
};

async function check() {
  const now = ++round;
  try {
    await load(); // 代理可能刚改过
  } catch (e) {
    return failed(e);
  }
  if (now !== round) return;
  const jobs = [];
  for (const route of ["direct", "proxy"]) {
    exits[route] = { cn: null, world: null };
    visits[route] = {};
  }
  for (const route of routes()) for (const place of ["cn", "world"]) jobs.push(async () => ((r) => () => (exits[route][place] = r))(await call("exit", { proxy: route === "proxy", place }).catch((e) => ({ error: e.message }))));
  for (const url of state.settings.sites) for (const route of routes()) jobs.push(async () => ((r) => () => (visits[route][url] = r))(await call("site", { proxy: route === "proxy", url }).catch((e) => ({ error: e.message }))));
  drawRoutes();
  // 同时最多四个，免得互相拖慢，也免得像在攻击。
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let job; now === round && (job = jobs.shift());) {
        const keep = await job();
        if (now === round) (keep(), drawRoutes());
      }
    }),
  );
}

function exitText(r) {
  if (!r) return el("span", { className: "hint", textContent: "查询中…" });
  if (r.error) return el("span", { className: "warn", textContent: r.error });
  return el("span", {}, el("code", { textContent: r.ip }), el("small", { textContent: r.where || countryName(r.country) }));
}
function drawRoutes() {
  $("exits").replaceChildren(
    ...routes().map((route) =>
      el(
        "div",
        { className: "card" },
        el("h3", {}, routeName[route] + "出口", route === "proxy" && el("small", { textContent: "经 " + state.proxy })),
        el("dl", { className: "pairs" }, el("dt", { textContent: "国内网站看到" }), el("dd", {}, exitText(exits[route]?.cn)), el("dt", { textContent: "国外网站看到" }), el("dd", {}, exitText(exits[route]?.world))),
      ),
    ),
    ...(state.proxy ? [] : [el("div", { className: "card" }, el("h3", { textContent: "没有设置代理" }), el("p", { className: "hint", textContent: "在 AnyPath 的网络设置里填写代理，或在插件详情里给这个插件单独选代理，这里就会比较两条线路。" }))]),
  );
  const cell = (url, route) => {
    const r = visits[route]?.[url];
    if (!r) return el("td", { className: "num hint", textContent: "…" });
    if (r.error) return el("td", { className: "num warn", textContent: r.error });
    const other = visits[route === "proxy" ? "direct" : "proxy"]?.[url];
    const better = other && (other.error || other.ms > r.ms * 1.2);
    return el("td", { className: "num" + (better ? " better" : ""), textContent: r.ms + " ms", title: "状态码 " + r.status });
  };
  $("sites").replaceChildren(
    el("thead", {}, el("tr", {}, el("th", { textContent: "网站" }), ...routes().map((r) => el("th", { className: "num", textContent: routeName[r] })))),
    el("tbody", {}, ...state.settings.sites.map((url) => el("tr", {}, el("td", { textContent: url.replace(/^https:\/\/(www\.)?/, "").replace(/\/$/, "") }), ...routes().map((r) => cell(url, r))))),
  );
  $("addresses").replaceChildren(
    el("h3", { textContent: "本机地址" }),
    state.addresses.length ? el("dl", { className: "pairs" }, ...state.addresses.flatMap((a) => [el("dt", { textContent: a.name }), el("dd", {}, el("code", { textContent: a.ip }))])) : hint("没有连接网络"),
  );
}

// 一个多行或单行输入框的设置。
function ask(title, { value, note, lines, reset, keep }) {
  dialog(title, (close) => {
    const input = el(lines ? "textarea" : "input", { value, spellcheck: false, autocomplete: "off", ...(lines ? { rows: 9 } : { type: "text" }) });
    input.setAttribute("aria-label", title);
    input.dataset.first = "";
    const error = el("p", { className: "error", hidden: true });
    const ok = async () => {
      try {
        await keep(input.value);
        close();
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
      }
    };
    if (!lines) input.onkeydown = (e) => e.key === "Enter" && !e.isComposing && (e.preventDefault(), ok());
    return el(
      "div",
      { className: "body" },
      input,
      hint(note),
      error,
      el("div", { className: "row end" }, reset != null && button("恢复默认", () => (input.value = reset), "quiet"), button("取消", () => close()), button("保存", ok, "primary")),
    );
  });
}
$("sites-edit").onclick = () =>
  ask("要比较的网站", {
    value: state.settings.sites.join("\n"),
    note: "每行一个网址，最多 20 个。",
    lines: true,
    reset: state.defaults.join("\n"),
    keep: async (text) => {
      await save({ sites: text.split(/\s+/).filter(Boolean) });
      check();
    },
  });
$("routes-again").onclick = check;

// ---- 延迟 ----

let pinging = 0,
  pongs = [];
async function pingStart() {
  const host = $("ping-host").value.trim();
  if (!host) return $("ping-host").focus();
  const run = ++pinging;
  let bad = 0;
  pongs = [];
  drawPing();
  while (run === pinging) {
    const begun = Date.now();
    let r;
    try {
      r = await call("ping", { host });
      bad = 0;
    } catch (e) {
      // 写错了主机就停下，不反复报错。
      if (run === pinging) (pingStop(), failed(e));
      return;
    }
    if (run !== pinging) return;
    pongs.push(r);
    if (!r.address && ++bad) return (pingStop(), toast(r.error, "error"));
    drawPing();
    await new Promise((done) => setTimeout(done, Math.max(0, 1000 - (Date.now() - begun))));
  }
}
function pingStop() {
  pinging++;
  pinging = -Math.abs(pinging);
  drawPing();
}
const ms = (n) => (n < 10 ? n.toFixed(1) : String(Math.round(n)));
function drawPing() {
  const on = pinging > 0;
  $("ping-go").textContent = on ? "停止" : "开始";
  const good = pongs.filter((p) => !p.error).map((p) => p.ms);
  const last = pongs.at(-1);
  if (!last) return $("ping-out").replaceChildren(hint(on ? "正在测…" : "每秒测一次，显示丢包和波动。没写端口时用 ICMP（ping），对方不回应可以加上端口再试，如 :443。测的是直连，不经过代理。"));
  const lost = pongs.length - good.length;
  // 抖动：相邻两次之差的平均。
  const jitter = good.length > 1 ? good.slice(1).reduce((s, v, i) => s + Math.abs(v - good[i]), 0) / (good.length - 1) : null;
  const stat = (name, value, unit = "ms") => el("div", {}, el("span", { textContent: name }), el("b", { textContent: value ?? "—" }), value != null && el("i", { textContent: " " + unit }));
  const shown = pongs.slice(-60);
  const top = Math.max(...shown.filter((p) => !p.error).map((p) => p.ms), 1);
  const plot = el("div", { className: "plot" }, ...shown.map((p) => Object.assign(el("div", { className: p.error ? "lost" : "", title: p.error || ms(p.ms) + " ms" }), {})));
  plot.setAttribute("role", "img");
  plot.setAttribute("aria-label", "最近的延迟");
  [...plot.children].forEach((n, i) => !shown[i].error && (n.style.height = Math.max(3, (shown[i].ms / top) * 92) + "%"));
  $("ping-out").replaceChildren(
    el(
      "div",
      { className: "card" },
      el(
        "div",
        { className: "stats" },
        stat("最近", last.error ? null : ms(last.ms)),
        stat("平均", good.length ? ms(good.reduce((a, b) => a + b) / good.length) : null),
        stat("最低", good.length ? ms(Math.min(...good)) : null),
        stat("最高", good.length ? ms(Math.max(...good)) : null),
        stat("抖动", jitter == null ? null : ms(jitter)),
        stat("丢包", String(Math.round((lost / pongs.length) * 100)), "%"),
      ),
      plot,
      el("p", { className: "hint" }, `${last.address}，${last.way}，共 ${pongs.length} 次`, last.error && el("span", { className: "warn", textContent: `，最近一次：${last.error}` })),
      good.length === 0 && pongs.length >= 3 && last.way === "ICMP" && hint("对方可能不回应 ping，试试加上端口，如 :443。"),
    ),
  );
}
$("ping-go").onclick = () => (pinging > 0 ? pingStop() : pingStart());

// ---- DNS ----

const servers = () => [
  ["系统", ""],
  ["阿里", "223.5.5.5"],
  ["腾讯", "119.29.29.29"],
  ["Cloudflare", "1.1.1.1"],
  ["Google", "8.8.8.8"],
  ...(state.settings.dns ? [["自己的", state.settings.dns]] : []),
];
let dnsRound = 0;
async function dnsStart() {
  const name = $("dns-name").value.trim();
  if (!name) return $("dns-name").focus();
  const run = ++dnsRound,
    type = $("dns-type").value;
  const list = servers().map(([label, server]) => ({ label, server, r: null }));
  let told = false;
  drawDns(list);
  await Promise.all(
    list.map(async (x) => {
      try {
        x.r = await call("dns", { server: x.server, name, type });
      } catch (e) {
        x.r = { records: [], error: e.message };
        if (!told && run === dnsRound) ((told = true), failed(e));
      }
      if (run === dnsRound) drawDns(list);
    }),
  );
}
function drawDns(list) {
  if (!list) return $("dns-out").replaceChildren(hint("同时问系统、国内和国外的服务器，对照结果。直接发往各服务器，不经过代理。"));
  const answers = list.filter((x) => x.r && !x.r.error);
  const kinds = new Set(answers.map((x) => x.r.records.join("\n")));
  $("dns-out").replaceChildren(
    el(
      "div",
      { className: "card" },
      el(
        "table",
        { className: "table" },
        el("thead", {}, el("tr", {}, el("th", { textContent: "服务器" }), el("th", { textContent: "结果" }), el("th", { className: "num", textContent: "耗时" }))),
        el(
          "tbody",
          {},
          ...list.map(({ label, server, r }) =>
            el(
              "tr",
              {},
              el("td", {}, label, server && el("small", { textContent: server })),
              !r
                ? el("td", { className: "hint", textContent: "查询中…" })
                : el("td", {}, ...r.records.map((t) => el("span", { className: "record", textContent: t })), r.note && el("small", { className: r.records.length ? "warn" : "", textContent: r.note }), r.error && el("span", { className: "warn", textContent: r.error })),
              el("td", { className: "num", textContent: r && !r.error ? r.ms + " ms" : "" }),
            ),
          ),
        ),
      ),
      list.every((x) => x.r) && kinds.size > 1 && hint("结果不同不一定有问题：大网站会按你的位置给出不同的地址。"),
    ),
  );
}
$("dns-go").onclick = dnsStart;
$("dns-own").onclick = () =>
  ask("自己的解析服务器", {
    value: state.settings.dns,
    note: "写 IP 地址，如 192.168.1.1；留空则不用。",
    keep: async (text) => {
      await save({ dns: text.trim() });
      drawLinks();
    },
  });

// ---- 测速 ----

let testing = null, // 正在测的测速点
  stopping = false;
const speeds = {}; // 测速点 → 结果
const points = { cn: "国内", world: "国外", proxy: "代理", own: "自己的" };
const chosen = () => $("speed-point").querySelector(":checked").value;
async function speedStart() {
  const point = chosen();
  testing = point;
  stopping = false;
  try {
    speeds[point] = await call("speed/start", { point });
    while (speeds[point].step !== "done") {
      drawSpeed();
      await new Promise((r) => setTimeout(r, 250));
      speeds[point] = await call(stopping ? "speed/stop" : "speed/state");
    }
    if (speeds[point].error) toast(speeds[point].error, stopping ? "ok" : "error");
  } catch (e) {
    failed(e);
  }
  testing = null;
  drawSpeed();
}
const mbps = (n) => (n >= 100 ? String(Math.round(n)) : n.toFixed(1));
const virtual = (ip) => /^198\.1[89]\./.test(ip || "");
function drawSpeed() {
  if (!state.settings.speed && chosen() === "own") $("speed-point").querySelector("[value=cn]").checked = true;
  $("point-own").hidden = !state.settings.speed;
  const point = chosen();
  const s = speeds[point];
  for (const x of $("speed-point").querySelectorAll("input")) x.disabled = !!testing || (x.value === "proxy" && !state.proxy);
  $("speed-all").checked = state.settings.all;
  $("speed-all").disabled = !!testing;
  $("speed-all-row").hidden = point === "world" || point === "proxy";
  $("speed-go").textContent = testing ? "停止" : s ? "重新测速" : "开始测速";
  $("speed-go").classList.toggle("primary", !testing);
  const number = (value, unit) => el("b", {}, value || "—", value ? el("i", { textContent: " " + unit }) : null);
  const meter = (name, value, active, lag) => {
    const bar = el("div", {});
    bar.style.width = active ? s.part * 100 + "%" : value ? "100%" : "0";
    return el("div", {}, el("span", { textContent: name }), number(value && mbps(value), "Mbps"), el("div", { className: "bar" }, bar), el("small", { textContent: lag ? `此时延迟 ${ms(lag)} ms` : "\u00a0" }));
  };
  $("speed-out").replaceChildren(
    ...(point === "own" ? [] : [el("div", {}, el("span", { textContent: "延迟" }), number(s?.ping && ms(s.ping), "ms"))]),
    meter("下载", s?.down, testing && s.step === "down", s?.downPing),
    ...(point === "own" ? [] : [meter("上传", s?.up, testing && s.step === "up", s?.upPing)]),
  );
  // 被代理软件接管的「直连」、占满时的延迟，都会让人误判。
  const verdict = [];
  if (s && !testing) {
    if (virtual(s.ip)) verdict.push("代理软件接管了这台电脑的网络，这次测到的可能不是直连。");
    const busy = Math.max(s.downPing, s.upPing);
    if (s.ping && busy > s.ping + 100) verdict.push(`${s.downPing >= s.upPing ? "下载" : "上传"}占满时延迟从 ${ms(s.ping)} ms 升到 ${ms(busy)} ms，这时开会、玩游戏会卡。`);
  }
  $("speed-verdict").hidden = !verdict.length;
  $("speed-verdict").textContent = verdict.join("");
  const at = s && !virtual(s.ip) && [s.where, s.ip].filter(Boolean).join("，");
  $("speed-hint").textContent = [
    at ? `测速点：${at}。` : "",
    s?.used ? `用掉流量 ${Math.round(s.used / 1e6)} MB。` : "",
    {
      cn: "用苹果的测速服务，国内各运营商有节点，反映宽带本身的速度。",
      world: "用 Cloudflare，在国内直连时要出国，反映访问国外网站的速度。",
      proxy: "经代理连 Cloudflare，反映代理的速度。",
      own: `直连下载 ${state.settings.speed}，不测延迟和上传。`,
    }[point],
    s || point === "own" ? "" : "下载和上传各测约 8 秒" + (state.settings.all && point === "cn" ? "，不限流量。" : "，最多各用 200 MB 流量。"),
  ].join("");
  // 测过两处以上时列在一起。
  const all = Object.keys(points).filter((p) => speeds[p]?.down && speeds[p].step === "done");
  $("speed-table").hidden = all.length < 2;
  const cell = (text) => el("td", { className: "num", textContent: text });
  $("speed-table").replaceChildren(
    el(
      "table",
      { className: "table" },
      el("thead", {}, el("tr", {}, el("th", { textContent: "测速点" }), ...["延迟", "下载", "上传"].map((t) => el("th", { className: "num", textContent: t })))),
      el("tbody", {}, ...all.map((p) => el("tr", {}, el("td", { textContent: points[p] }), cell(speeds[p].ping ? ms(speeds[p].ping) + " ms" : "—"), cell(mbps(speeds[p].down) + " Mbps"), cell(speeds[p].up ? mbps(speeds[p].up) + " Mbps" : "—")))),
    ),
  );
}
$("speed-go").onclick = () => (testing ? (stopping = true) : speedStart());
$("speed-point").onchange = drawSpeed;
$("speed-all").onchange = () => save({ all: $("speed-all").checked }).catch(failed).then(drawSpeed);
$("speed-own").onclick = () =>
  ask("自己的下载地址", {
    value: state.settings.speed,
    note: "填一个大文件的网址（最好在 50 MB 以上），直连，只测下载。留空则去掉。",
    keep: async (text) => {
      await save({ speed: text.trim() });
      delete speeds.own;
      if (state.settings.speed) $("speed-point").querySelector("[value=own]").checked = true;
      drawLinks();
      drawSpeed();
    },
  });

// ---- 页面 ----

function drawLinks() {
  $("dns-own").textContent = state.settings.dns ? "修改自己的解析服务器" : "添加自己的解析服务器";
  $("speed-own").textContent = state.settings.speed ? "修改自己的下载地址" : "添加自己的下载地址";
}
const tabs = { routes: null, ping: "ping-host", dns: "dns-name", speed: null };
function go(name) {
  for (const t of Object.keys(tabs)) {
    $(t).hidden = t !== name;
    $("tab-" + t).setAttribute("aria-selected", t === name);
  }
  if (name === "speed") load().then(drawSpeed, failed);
  if (tabs[name]) $(tabs[name]).focus();
}
for (const t of Object.keys(tabs)) $("tab-" + t).onclick = () => go(t);
for (const [id, run] of [
  ["ping-host", pingStart],
  ["dns-name", dnsStart],
])
  $(id).onkeydown = (e) => e.key === "Enter" && !e.isComposing && (e.preventDefault(), run());

// 铺到宿主的标题栏那一行，告诉它哪一段空着、可以拖动窗口。宿主自己显示标题栏时
// （给出的高度为 0），这里不再重复名称。
let told = "";
function titleBar() {
  if (!anypath.titleBar || $("app").hidden) return;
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
  const ready = await anypath.ready;
  let problem = "";
  if (!ready.local) problem = /windows|macos|linux/.test(ready.platform || "") ? "插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。" : "「网络工具箱」只能在 Windows、macOS 或 Linux 电脑上使用。";
  else
    try {
      await load();
    } catch (e) {
      problem = e.message;
    }
  $("unsupported").textContent = problem;
  $("unsupported").hidden = !problem;
  $("app").hidden = !!problem;
  titleBar();
  if (problem) return;
  drawPing();
  drawDns();
  drawSpeed();
  drawLinks();
  go("routes");
  check();
}
begin();
