// 云资源：总览、服务器、费用。账号、提醒和同步在 settings.js。
// 全部经宿主的本机通道 anypath.local 到达本机程序 ../clouds-service。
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

let state = { accounts: [], notes: {}, settings: {}, sync: {}, proxied: false };
let tab = "overview";
const pick = { account: "", month: "" };

function toast(text, type = "ok") {
  const node = el("div", { className: "toast " + type }, text);
  node.setAttribute("role", type === "error" ? "alert" : "status");
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" ? 9000 : 4000);
}
const failed = (e) => toast(said(e) || tr("操作失败"), "error");

async function call(name, value = {}) {
  const r = await anypath.local(name, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  let body;
  try {
    body = JSON.parse(r.body);
  } catch {
    throw Error(tr("操作失败"));
  }
  if (r.status !== 200) throw Error(said(body.error) || tr("操作失败"));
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
  toast(done ? tr("已复制") : tr("没能复制，请手动选中"), done ? "ok" : "error");
}

// 对话框。draw(close) 返回内容；关闭后以 close 的参数完成。
// sheet 为样式名：内容自带标题栏（含 #box-title）和底部按钮，中间单独滚动。
function dialog(title, draw, sheet) {
  return new Promise((done) => {
    const box = $("box");
    const close = (value) => {
      box.close();
      box.replaceChildren();
      done(value);
    };
    box.className = sheet || "";
    box.replaceChildren(...(sheet ? [] : [el("h3", { id: "box-title", textContent: title })]), draw(close));
    // 在第二页按 Esc 是返回，不丢掉已填的内容。
    box.oncancel = (e) => {
      const back = box.querySelector("[data-back]:not([hidden])");
      if (!back) return done();
      e.preventDefault();
      back.click();
    };
    if (!box.open) box.showModal();
    box.querySelector("[data-first]")?.focus();
  });
}
const ask = (title, text, yes, style = "primary") =>
  dialog(title, (close) =>
    el("div", { className: "body" }, el("p", {}, text), el("div", { className: "row end" }, button(tr("取消"), () => close(false)), button(yes, () => close(true), style))),
  );

// ---- 数字和时间 ----

const money = (n, currency) => {
  try {
    return new Intl.NumberFormat(LOCALE, { style: "currency", currency }).format(n / 1e6);
  } catch {
    return currency + " " + (n / 1e6).toFixed(2);
  }
};
const pad = (n) => String(n).padStart(2, "0");
const clock = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  return m < 1 ? tr("刚刚") : m < 60 ? tr("{0} 分钟前", m) : m < 1440 ? tr("{0} 小时前", Math.floor(m / 60)) : tr("{0} 天前", Math.floor(m / 1440));
}
// 账单按云厂商所在时区分日：阿里云为北京时间，谷歌云为太平洋时间。
const today = (a) => new Date().toLocaleDateString("sv-SE", { timeZone: a.kind === "google" ? "America/Los_Angeles" : "Asia/Shanghai" });
const shift = (day, n) => {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const shiftMonth = (month, n) => {
  const d = new Date(month + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
};
const sum = (products) => Object.values(products || {}).reduce((x, y) => x + y, 0);
const costs = (a, period) => (period.length > 7 ? a.result.days : a.result.months)[period]?.costs || {};
const currencies = (list) => [...new Set(list.flatMap((a) => [...Object.values(a.result.months), ...Object.values(a.result.days)].flatMap((p) => Object.keys(p.costs || {}))))].sort();
const total = (list, period, currency) => list.reduce((n, a) => n + sum(costs(a, typeof period === "function" ? period(a) : period)[currency]), 0);

// 本月到最近一个完整的、已出账的日子，与上月同样天数相比。
function compare(list, currency) {
  let now = 0,
    before = 0,
    known = false;
  for (const a of list) {
    const t = today(a),
      month = t.slice(0, 7);
    // 账单导出从上月中途才开始时，少的那几天会让对比失真。
    const first = Object.keys(a.result.days).sort()[0];
    if (currencies([a]).includes(currency) && !(first <= shiftMonth(month, -1) + "-03")) return null;
    const end = Object.keys(a.result.days)
      .filter((d) => d < t && d.startsWith(month) && sum(costs(a, d)[currency]))
      .sort()
      .at(-1);
    if (!end) continue;
    for (let n = 1; n <= Number(end.slice(8)); n++) {
      now += sum(costs(a, month + "-" + pad(n))[currency]);
      const old = costs(a, shiftMonth(month, -1) + "-" + pad(n))[currency];
      if (old) known = true;
      before += sum(old);
    }
  }
  return known && before > 0 ? { now, before } : null;
}

// ---- 图 ----

function columns(items, currency, label) {
  const top = Math.max(...items.map((i) => i.value), 0);
  if (!top) return hint(tr("没有花费"));
  const unit = 10 ** Math.floor(Math.log10(top));
  const max = [1, 2, 3, 4, 5, 6, 8, 10].map((n) => n * unit).find((n) => n >= top);
  const step = Math.ceil(items.length / 6);
  // 币种已写在标题里，刻度只写数字；左边按最长的刻度留位置。
  const ticks = [1, 0.5].map((f) => new Intl.NumberFormat(LOCALE, { maximumSignificantDigits: 3 }).format((max * f) / 1e6));
  const grid = ticks.map((t) => el("div", { className: "grid" }, el("span", { textContent: t })));
  grid.forEach((g, i) => (g.style.bottom = [100, 50][i] + "%"));
  const cols = items.map((item, i) => {
    const bar = el("i");
    bar.style.height = Math.max((item.value / max) * 100, item.value > 0 ? 0.7 : 0) + "%";
    return el("div", { className: "col" }, bar, (items.length - 1 - i) % step === 0 && el("em", { textContent: item.label }));
  });
  const tip = el("div", { className: "tip", hidden: true });
  const chart = el("div", { className: "chart", tabIndex: 0 }, ...grid, ...cols, tip);
  chart.style.marginLeft = Math.max(...ticks.map((t) => t.length)) + 1 + "ch";
  chart.setAttribute("role", "img");
  chart.setAttribute("aria-label", tr("{0}，左右键逐项查看，下方有表格", label));
  let at = -1;
  const show = (i) => {
    cols[at]?.classList.remove("on");
    at = i;
    tip.hidden = i < 0;
    if (i < 0) return;
    cols[i].classList.add("on");
    tip.textContent = items[i].full + "  " + money(items[i].value, currency);
    const x = cols[i].offsetLeft + cols[i].offsetWidth / 2 - tip.offsetWidth / 2;
    tip.style.left = Math.max(0, Math.min(x, chart.clientWidth - tip.offsetWidth)) + "px";
  };
  chart.onpointermove = (e) => show(Math.max(0, Math.min(items.length - 1, Math.floor(((e.clientX - chart.getBoundingClientRect().left) / chart.clientWidth) * items.length))));
  chart.onpointerleave = chart.onblur = () => show(-1);
  chart.onkeydown = (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    show(Math.max(0, Math.min(items.length - 1, at < 0 ? items.length - 1 : at + step)));
  };
  const table = el("details", {}, el("summary", { textContent: tr("表格") }), el("table", {}, el("tbody", {}, ...items.toReversed().map((i) => el("tr", {}, el("td", { textContent: i.full }), el("td", { className: "num", textContent: money(i.value, currency) }))))));
  return el("div", {}, chart, table);
}
function dailyChart(list, currency) {
  const last = list.map(today).sort().at(-1);
  const items = Array.from({ length: 30 }, (_, i) => shift(last, i - 29)).map((d) => ({ label: `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`, full: d, value: total(list, d, currency) }));
  return el("div", { className: "card" }, el("h3", { textContent: tr("最近 30 天每日花费（{0}）", currency) }), columns(items, currency, tr("每日花费")));
}

// ---- 总览 ----

const billed = () => state.accounts.filter((a) => Object.keys(a.result.months).length);
const left = (s) => (s.expires - Date.now()) / 86400000;
const due = (s) => (left(s) <= 0 ? tr("已到期") : left(s) < 1 ? tr("不到 1 天") : tr("还有 {0} 天", Math.floor(left(s))));
const servers = () => state.accounts.flatMap((a) => a.result.servers.map((s) => ({ ...s, account: a, note: state.notes[a.id + "/" + s.id] || "" })));

function drawOverview() {
  const box = $("overview");
  if (!state.accounts.length) {
    box.replaceChildren(
      el(
        "div",
        { className: "card stack" },
        el("h3", { textContent: tr("先添加一个云账号") }),
        hint(tr("支持阿里云（国内站、国际站）和谷歌云。只读取信息，不会改动任何资源；密钥加密保存在本机，只发往云厂商。")),
        el("div", { className: "row" }, button(tr("添加阿里云"), () => editAccount("aliyun"), "primary"), button(tr("添加谷歌云"), () => editAccount("google"), "primary")),
        button(tr("已在另一台电脑上开启同步？输入同步密钥"), startSync, "link"),
      ),
    );
    return;
  }
  const list = billed(),
    all = servers();
  const tiles = currencies(list).map((c) => {
    const p = compare(list, c);
    const change = p && Math.round((p.now / p.before - 1) * 100);
    return el(
      "div",
      { className: "card tile" },
      el("span", { className: "hint", textContent: tr("本月花费（{0}）", c) }),
      el("strong", { textContent: money(total(list, (a) => today(a).slice(0, 7), c), c) }),
      el("small", { textContent: p ? (change === 0 ? tr("与上月同期持平") : (change > 0 ? tr("比上月同期多 {0}%（同期 {1}）", change, money(p.before, c)) : tr("比上月同期少 {0}%（同期 {1}）", -change, money(p.before, c)))) : tr("没有完整的上月同期数据") }),
    );
  });
  for (const a of state.accounts)
    if (a.result.balance) {
      const b = a.result.balance,
        low = a.low && b.amount < a.low;
      tiles.push(
        el(
          "div",
          { className: "card tile" },
          el("span", { className: "hint", textContent: tr("余额 · {0}", a.name) }),
          el("strong", { textContent: money(b.amount, b.currency) }),
          el("small", { className: low ? "warn" : "", textContent: low ? tr("低于提醒值 {0}", money(a.low, b.currency)) : a.low ? tr("低于 {0} 时提醒", money(a.low, b.currency)) : tr("没有设置余额提醒") }),
        ),
      );
    }
  tiles.push(
    el(
      "div",
      { className: "card tile" },
      el("span", { className: "hint", textContent: tr("服务器") }),
      el("strong", { textContent: tr("{0} 台", all.length) }),
      el("small", { textContent: tr("{0} 台运行中", all.filter((s) => s.status === "running").length) }),
    ),
  );
  const soon = all.filter((s) => s.expires && left(s) <= 30).sort((a, b) => a.expires - b.expires);
  box.replaceChildren(
    el("div", { className: "tiles" }, ...tiles),
    ...(soon.length
      ? [
          el(
            "div",
            { className: "card" },
            el("h3", { textContent: tr("30 天内到期") }),
            el("ul", { className: "lines" }, ...soon.map((s) => el("li", {}, el("div", {}, s.name, el("small", { textContent: s.account.name + (s.note ? " · " + s.note : "") })), el("span", { className: left(s) <= 7 ? "warn" : "", textContent: due(s) }), el("span", { className: "hint", textContent: clock(s.expires) })))),
          ),
        ]
      : []),
    ...currencies(list).map((c) => dailyChart(list, c)),
    ...noExport(state.accounts),
    list.length ? note(list) : "",
  );
}
const note = (list) => {
  const last = list.flatMap((a) => Object.keys(a.result.days).filter((d) => Object.keys(costs(a, d)).length)).sort().at(-1);
  return hint(last ? tr("费用数据截至 {0}，最近两天可能不全，最终金额以云厂商账单为准。", last) : tr("最近两天的费用可能不全，最终金额以云厂商账单为准。"));
};
const noExport = (list) =>
  list
    .filter((a) => a.result.noExport)
    .map((a) =>
      el(
        "div",
        { className: "card" },
        el("h3", { textContent: tr("「{0}」还看不到费用", a.name) }),
        hint(tr("谷歌云要先把账单导出到 BigQuery，才能读取费用：")),
        el(
          "ol",
          {},
          el("li", { textContent: tr("在谷歌云控制台打开「结算 → 结算导出 → BigQuery Export」，启用「标准使用费」，数据集位置选 US 或 EU 多区域（这样会补上上月的数据）。") }),
          el("li", { textContent: tr("给服务账号授予数据集所在项目的「BigQuery Data Viewer」，以及密钥所在项目的「BigQuery Job User」。") }),
          el("li", { textContent: tr("数据集不在上面列出的项目里时，在账号设置里填写账单数据表。") }),
        ),
        hint(tr("首次导出要等几小时到几天。查询通常在每月 1 TiB 的免费额度内，每次最多扫描 2 GiB。")),
      ),
    );

// ---- 服务器 ----

const kinds = { ecs: "ECS", swas: tr("轻量"), gce: tr("谷歌云") };
const statuses = { running: tr("运行中"), stopped: tr("已停止"), changing: tr("变更中") };
const size = (s) => [s.cpu && tr("{0} 核", s.cpu), s.memory && +(s.memory / 1024).toFixed(1) + " GB"].filter(Boolean).join(" ");
// 阿里云给的地域名是中文的，对照表里没有时用地域编号。
const place = (s) => (LANG !== "zh" && chinese.test(said(s.regionName || "")) ? s.region : said(s.regionName) || s.region);
const chinese = /[\u4e00-\u9fff]/;
// 阿里云账单里的产品名也是中文的，写法有没有空格不一定；没有对照的照原文显示。
const products =
  LANG !== "zh" &&
  new Map(
    [
      ["云服务器 ECS", "ECS"], // 原文
      ["轻量应用服务器", tr("轻量应用服务器")], // 原文
      ["对象存储 OSS", tr("对象存储 OSS")], // 原文
      ["块存储", tr("块存储")], // 原文
      ["弹性公网 IP", tr("弹性公网 IP")], // 原文
      ["负载均衡", tr("负载均衡")], // 原文
      ["专有网络 VPC", tr("专有网络 VPC")], // 原文
      ["NAT 网关", tr("NAT 网关")], // 原文
      ["云数据库 RDS 版", tr("云数据库 RDS 版")], // 原文
      ["云数据库 Redis 版", tr("云数据库 Redis 版")], // 原文
      ["域名", tr("域名")], // 原文
      ["云解析 DNS", tr("云解析 DNS")], // 原文
      ["短信服务", tr("短信服务")], // 原文
      ["日志服务", tr("日志服务")], // 原文
      ["快照服务", tr("快照服务")], // 原文
      ["容器镜像服务", tr("容器镜像服务")], // 原文
      ["云监控", tr("云监控")], // 原文
      ["大模型服务平台百炼", tr("大模型服务平台百炼")], // 原文
    ].map(([name, english]) => [name.replace(/ /g, ""), english]),
  );
const product = (name) => (products && products.get(name.replace(/ /g, ""))) || name;
const system = (s) => (LANG === "zh" ? s.os : (s.os || "").replace(/ ?64位/, " 64-bit")); // 原文
const labelOf = (p) => {
  const [, kind, region] = LANG !== "zh" && p.source.match(/^(ecs|swas):(.+)/) || [];
  return kind ? `${kind === "ecs" ? "ECS" : "Simple Application Server"} ${region}` : said(p.label);
};

function drawServers() {
  const words = $("search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const all = servers();
  const list = all
    .filter((s) => {
      const text = [s.name, s.id, ...s.public, ...s.private, s.region, s.regionName, s.type, s.os, s.account.name, s.note, kinds[s.kind], statuses[s.status]].join("\n").toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => a.account.name.localeCompare(b.account.name, LOCALE) || a.name.localeCompare(b.name, LOCALE) || (a.id < b.id ? -1 : 1));
  $("count").textContent = words.length ? tr("{0} / {1} 台", list.length, all.length) : tr("{0} 台", all.length);
  if (!list.length) return $("list").replaceChildren(hint(all.length ? tr("没有符合的服务器") : state.accounts.some((a) => a.result.busy) ? tr("正在读取…") : tr("没有服务器")));
  $("list").replaceChildren(
    el(
      "div",
      { className: "card" },
      el(
        "table",
        {},
        el("thead", {}, el("tr", {}, ...[tr("名称"), tr("状态"), "IP", tr("配置"), tr("地域"), tr("到期")].map((t) => el("th", { textContent: t })))),
        el(
          "tbody",
          {},
          ...list.map((s) =>
            el(
              "tr",
              { dataset: { id: s.id, key: keyOf(s) }, onclick: () => openServer(s) },
              el("td", {}, el("button", { type: "button", className: "name", textContent: s.name || s.id }), el("small", { textContent: s.account.name + " · " + kinds[s.kind] + (s.note ? " · " + s.note : "") })),
              el("td", {}, el("span", { className: "status " + s.status, textContent: statuses[s.status] })),
              el("td", {}, s.public[0] || s.private[0] || "—", s.public[0] && s.private[0] ? el("small", { textContent: s.private[0] }) : null),
              el("td", {}, size(s) || s.type, el("small", { textContent: system(s) || "" })),
              el("td", { textContent: place(s) }),
              el("td", {}, s.expires ? el("span", { className: left(s) <= 7 ? "warn" : "", textContent: due(s) }) : el("span", { className: "hint", textContent: tr("按量") })),
            ),
          ),
        ),
      ),
    ),
  );
}

// ---- 负载 ----

const spans = { "1h": tr("1 小时"), "24h": tr("24 小时"), "7d": tr("7 天") };
const steps = { "1h": 60000, "24h": 600000, "7d": 3600000 }; // 多久多一个点，也是自动刷新的间隔
let span = "1h";
const groups = { overview: tr("概览"), cpu: "CPU", memory: tr("内存"), disk: tr("磁盘"), network: tr("网络") };
let group = "overview";
const svg = (tag, attrs, ...children) => {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
};
const percent = (n) => (n < 10 ? n.toFixed(1) : Math.round(n)) + "%";
const speed = (n) => {
  let i = 0;
  while (n >= 999.5 && i < 3) (n /= 1024), i++;
  return (i && n < 10 ? n.toFixed(1) : Math.round(n)) + " " + ["B", "KB", "MB", "GB"][i] + "/s";
};
const space = (n) => {
  let i = 0;
  while (n >= 1023.5 && i < 3) (n /= 1024), i++;
  return +n.toFixed(n < 100 && i ? 1 : 0) + " " + ["MB", "GB", "TB", "PB"][i];
};
const times = (n) => tr("{0} 次/s", (n < 10 ? n.toFixed(1) : Math.round(n)));
const packets = (n) => tr("{0} 个/s", (n < 10 ? n.toFixed(1) : new Intl.NumberFormat(LOCALE, { notation: "compact", maximumFractionDigits: 1 }).format(n)));
const count = (n) => String(Math.round(n));
const plain = (n) => n.toFixed(2);
const bytes = (n) => space(n / 1048576);
const limits = {
  percent: (n) => [10, 25, 50, 100].find((x) => x >= n) || Math.max(100, Math.ceil(n / 105) * 100),
  whole: () => 100,
  speed: (n) => {
    const unit = 1024 ** Math.max(0, Math.min(3, Math.floor(Math.log(Math.max(n, 1)) / Math.log(1024))));
    return round(n / unit) * unit;
  },
  times: (n) => round(n),
};
const round = (n) => {
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(n, 1))));
  return [1, 2, 3, 4, 5, 6, 8, 10].map((x) => x * unit).find((x) => x >= n);
};

// 一张折线图：显示指着的那一刻的数值，不指时显示最新的。概览里数值写在标题行，
// 其他组在图下列表，另有平均和最高。
function lines(title, load, list, form, scale, detailed) {
  const max = limits[scale](Math.max(...list.flatMap((s) => s.points.map((p) => p[1]))) * 1.05);
  const x = (t) => ((t - load.from) / (load.to - load.from)) * 100;
  const y = (v) => 100 - (v / max) * 100;
  const path = (points) => points.map((p, i) => (i && p[0] - points[i - 1][0] <= load.step * 2.5 ? "L" : "M") + x(p[0]).toFixed(2) + " " + y(p[1]).toFixed(2)).join("");
  const time = el("small");
  const cross = el("div", { className: "cross", hidden: true }, time);
  const plot = el("div", { className: "plot" }, svg("svg", { viewBox: "0 0 100 100", preserveAspectRatio: "none", "aria-hidden": "true" }, ...list.map((s) => svg("path", { d: path(s.points), class: "line" + s.slot }))), cross, el("span", { textContent: form(max) }));
  const values = list.map(() => el("b"));
  const key = (s) => (list.length > 1 ? el("i", { className: "key line" + s.slot }) : null);
  const moment = el("span");
  const mean = (s) => s.points.reduce((n, p) => n + p[1], 0) / s.points.length;
  const table = () => {
    const cell = (...c) => el("td", {}, ...c);
    const top = [el("span"), moment, tr("平均"), tr("最高")].map((c, i) => Object.assign(el("th", { scope: "col" }, c), i ? {} : { ariaLabel: tr("名称") }));
    return el(
      "table",
      { className: "stats" },
      el("thead", {}, el("tr", {}, ...top)),
      el("tbody", {}, ...list.map((s, i) => el("tr", {}, el("th", { scope: "row" }, key(s), s.label || title), cell(values[i]), cell(form(mean(s))), cell(form(Math.max(...s.points.map((p) => p[1]))))))),
    );
  };
  const node = el(
    "div",
    { className: "metric" },
    el("div", { className: "metric-head" }, el("span", { textContent: title }), ...(detailed ? [] : list.map((s, i) => el("span", {}, key(s), s.label ? s.label + " " : "", values[i])))),
    plot,
    el("div", { className: "ends" }, ...[load.from, load.to].map((t) => el("span", { textContent: load.to - load.from > 86400000 ? clock(t).slice(5, 10) : clock(t).slice(11) }))),
    ...(detailed ? [table()] : []),
  );
  // at 为空时显示最新值；某一刻没有数据时显示横线。
  const show = (at) => {
    cross.hidden = at == null;
    node.classList.toggle("pointed", at != null); // 那一刻的时间写在竖线下，代替两端的时间
    const text = at == null ? "" : clock(at).slice(load.to - load.from > 86400000 ? 5 : 11);
    if (at != null) {
      cross.style.left = x(at) + "%";
      time.style.transform = `translateX(-${x(at)}%)`;
    }
    time.textContent = text;
    moment.textContent = text || tr("当前");
    list.forEach((s, i) => {
      const p = at == null ? s.points.at(-1) : s.points.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a));
      values[i].textContent = at == null || Math.abs(p[0] - at) <= load.step * 1.5 ? form(p[1]) : "—";
    });
  };
  show(null);
  return { node, plot, show };
}

const agentCommand = "curl -sSO https://dl.google.com/cloudagents/add-google-cloud-ops-agent-repo.sh && sudo bash add-google-cloud-ops-agent-repo.sh --also-install";
const agentKnows = { memory: tr("内存"), load: tr("系统负载"), cpuparts: tr("CPU 时间构成"), memparts: tr("内存构成"), packets: tr("数据包"), tcp: tr("TCP 连接"), disk: tr("磁盘空间") };
function noAgent(s, missing) {
  const what = Object.keys(agentKnows).filter((m) => missing.includes(m)).map((m) => agentKnows[m]).join(tr("、"));
  return s.kind === "gce"
    ? el("div", { className: "row" }, hint(tr("{0}要在服务器上安装谷歌的 Ops Agent 才能看到。", what)), button(tr("复制安装命令（Linux）"), () => copy(agentCommand), "link"))
    : hint(tr("{0}要在服务器上安装云监控插件才能看到，可在云监控控制台的「主机监控」里安装。", what));
}

function loadCard(s) {
  const body = el("div", { className: "load" });
  const when = el("span", { className: "hint" });
  let turn = 0;
  let next = 0; // 自动刷新的时间
  let pointed = false; // 正在看某一刻的数值
  let mouse = [],
    rest;
  const draw = (load) => {
    const detailed = group !== "overview";
    // 每条线的颜色按它在图里的位置固定，缺了别的线也不变。
    const some = (...want) => want.flatMap(([id, label], slot) => load.series.filter((x) => x.id === id && !x.name).map((x) => ({ ...x, label, slot })));
    const network = s.kind === "gce" ? tr("网络") : s.public.length ? tr("公网流量") : tr("内网流量");
    const cores = s.cpu ? tr("（共 {0} 核）", s.cpu) : "";
    const disks = load.series.filter((x) => x.id === "disk").map((x) => ({ name: x.name, points: x.points, value: x.points.at(-1)[1], size: x.total ? tr("已用 {0} / 共 {1}", space(x.used / 1048576), space(x.total / 1048576)) : "" }));
    disks.sort((a, b) => b.value - a.value);
    const fullest = disks
      .slice(0, 4)
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((d, slot) => ({ points: d.points, label: d.name || tr("磁盘"), slot }));
    const flow = [tr("磁盘读写"), some(["read", tr("读")], ["write", tr("写")]), speed, "speed"];
    const ops = [tr("磁盘读写次数"), some(["readops", tr("读")], ["writeops", tr("写")]), times, "times"];
    const traffic = [network, some(["in", tr("流入")], ["out", tr("流出")]), speed, "speed"];
    const usage = [tr("CPU 使用率"), some(["cpu"]), percent, "percent"];
    const memory = [tr("内存使用率"), some(["memory"]), percent, "whole"];
    const charts = {
      overview: () => [usage, [tr("系统负载{0}", cores), some(["load1"]), plain, "times"], memory, traffic, flow[1].length ? flow : ops],
      cpu: () => [
        usage,
        [tr("系统负载{0}", cores), some(["load1", tr("1 分钟")], ["load5", tr("5 分钟")], ["load15", tr("15 分钟")]), plain, "times"],
        [tr("CPU 时间构成"), some(["user", tr("用户程序")], ["system", tr("系统")], ["wait", tr("等待磁盘")], ["other", tr("其他")]), percent, "percent"],
        [tr("进程数"), some(["processes", tr("全部")], ["running", tr("正在运行")]), count, "times"],
      ],
      memory: () => [memory, [tr("内存构成"), some(["memused", tr("已用")], ["memcache", tr("缓存")], ["memfree", tr("空闲")]), bytes, "speed"], [tr("交换空间使用率"), some(["swap"]), percent, "whole"]],
      disk: () => [flow, ops, [tr("磁盘忙碌时间占比"), some(["busy"]), percent, "whole"], [tr("空间使用率"), fullest, percent, "whole"]],
      network: () => [
        traffic,
        [tr("内网流量"), some(["lanin", tr("流入")], ["lanout", tr("流出")]), speed, "speed"],
        [tr("数据包"), some(["packetsin", tr("收")], ["packetsout", tr("发")]), packets, "times"],
        [tr("TCP 连接"), some(["tcpopen", tr("已建立")], ["tcpother", tr("其他状态")]), count, "times"],
      ],
    }
      [group]()
      .filter(([, list]) => list.length)
      .map(([title, list, form, scale]) => lines(title, load, list, form, scale, detailed));
    const day = (t) => clock(t).slice(5);
    const latest = Math.max(...load.series.flatMap((x) => x.points.at(-1)[0]));
    const show = (at) => {
      pointed = at != null;
      when.textContent = load.series.length ? tr("最新 {0}", day(latest)) : "";
      for (const c of charts) c.show(at);
    };
    let at = null;
    const move = (t) => show((at = t == null ? null : load.from + Math.round((Math.max(load.from, Math.min(load.to, t)) - load.from) / load.step) * load.step));
    const grid = el("div", { className: "metrics", tabIndex: charts.length ? 0 : -1 }, ...charts.map((c) => c.node));
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-label", tr("监控曲线，左右键查看各个时刻"));
    // 鼠标停着不动时回到最新，不然数值一直是那一刻的，也不会自动刷新。
    for (const c of charts)
      c.plot.onpointermove = (e) => {
        if (e.screenX === mouse[0] && e.screenY === mouse[1]) return; // 换图时浏览器补发的
        mouse = [e.screenX, e.screenY];
        clearTimeout(rest);
        rest = setTimeout(() => move(null), 8000);
        const r = c.plot.getBoundingClientRect();
        move(load.from + ((e.clientX - r.left) / r.width) * (load.to - load.from));
      };
    grid.onpointerleave = grid.onblur = () => {
      clearTimeout(rest);
      move(null);
    };
    grid.onkeydown = (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      clearTimeout(rest);
      move(at == null ? latest : at + step * load.step);
    };
    // 图是单数时，磁盘空间放在最后一张图旁边。
    const spaces = disks.length
      ? el(
              "div",
              { className: "disks" },
              el("span", { textContent: tr("磁盘空间") }),
              ...disks.slice(0, 6).map((d) => {
                const fill = el("i");
                fill.style.width = Math.min(100, d.value) + "%";
                return el("div", { className: "disk" }, el("small", { textContent: d.name || tr("磁盘") }), el("div", { className: "track" }, fill), el("span", { textContent: d.size }), el("b", { className: d.value >= 90 ? "warn" : "", textContent: (d.value >= 90 ? tr("快满了 ") : "") + percent(d.value) }));
              }),
            )
      : null;
    const focused = body.contains(document.activeElement) && document.activeElement.className === "metrics";
    const beside = spaces && charts.length % 2 === 1;
    if (beside) grid.append(spaces);
    body.replaceChildren(
      ...load.problems.map((t) => el("p", { className: "error", textContent: t })),
      ...(charts.length ? [grid] : load.problems.length ? [] : [hint(s.status === "running" ? tr("这段时间没有监控数据") : tr("服务器没有运行，这段时间没有监控数据"))]),
      ...(spaces && !beside ? [spaces] : []),
      ...(charts.length && load.missing.length ? [noAgent(s, load.missing)] : []),
    );
    if (focused) grid.focus({ preventScroll: true });
    show(null);
  };
  // 自动刷新时原来的曲线一直显示着，读不到也留着。
  const read = async (quiet) => {
    const mine = ++turn;
    next = Infinity;
    if (!quiet) {
      body.setAttribute("aria-busy", "true");
      when.textContent = tr("正在读取…");
    }
    const every = steps[span];
    try {
      const load = await call("load", { id: s.account.id, server: s.id, span, group });
      if (mine !== turn) return;
      const wait = quiet && pointed; // 读的时候指上去了，移开再换
      next = Date.now() + (wait ? 0 : every);
      if (!wait) draw(load);
    } catch (e) {
      if (mine !== turn) return;
      next = Date.now() + every;
      if (quiet) return void (when.textContent = tr("自动刷新失败：{0}", said(e)));
      when.textContent = "";
      body.replaceChildren(el("p", { className: "error", textContent: said(e) }));
    }
    if (mine === turn) body.removeAttribute("aria-busy");
  };
  const choice = el(
    "div",
    { className: "seg" },
    ...Object.entries(spans).map(([k, t]) => el("label", {}, el("input", { type: "radio", name: "span", value: k, checked: k === span, onchange: () => ((span = k), read()) }), el("span", { textContent: t }))),
  );
  choice.setAttribute("role", "radiogroup");
  choice.setAttribute("aria-label", tr("时间范围"));
  const auto = el("input", { type: "checkbox", checked: state.auto });
  auto.onchange = async () => {
    state.auto = auto.checked;
    try {
      await call("auto", { auto: auto.checked });
    } catch (e) {
      state.auto = auto.checked = !auto.checked;
      failed(e);
    }
  };
  tick = () => {
    if (state.auto && !pointed && Date.now() >= next) read(true);
  };
  const title = el("h3");
  reread = () => {
    title.textContent = group === "overview" ? tr("监控") : groups[group];
    return read();
  };
  reread();
  return el("section", { className: "card stack-load" }, el("div", { className: "load-head" }, title, when, el("label", { className: "tick", title: tr("停在这个页面时，有新数据就更新曲线") }, auto, tr("自动刷新")), choice), body);
}

// ---- 服务器详情页 ----

let opened = ""; // 账号/实例 ID，空为列表
let before = 0; // 列表滚动到的位置
let reread; // 重新读取负载
let tick; // 到时间就自动刷新负载
setInterval(() => opened && tab === "servers" && document.visibilityState === "visible" && tick?.(), 1000);
const keyOf = (s) => s.account.id + "/" + s.id;

function openServer(s) {
  before = scrollY;
  opened = keyOf(s);
  group = "overview";
  draw();
  scrollTo(0, 0);
  $("server-title").focus();
}
function closeServer() {
  const was = opened;
  opened = "";
  draw();
  scrollTo(0, before);
  [...$("list").querySelectorAll("tr[data-id]")].find((r) => r.dataset.key === was)?.querySelector(".name").focus({ preventScroll: true });
}

function facts(s) {
  const ips = (list) => (list.length ? list.map((ip) => el("div", {}, ip + " ", button(tr("复制"), () => copy(ip), "link", tr("复制 {0}", ip)))) : [tr("无")]);
  const rows = [
    [tr("状态"), [el("span", { className: "status " + s.status, textContent: statuses[s.status] })]],
    [tr("配置"), [[size(s), s.type].filter(Boolean).join(" · ")]],
    [tr("公网 IP"), ips(s.public)],
    [tr("内网 IP"), ips(s.private)],
    [tr("系统"), [system(s) || tr("未知")]],
    [tr("位置"), [[place(s), s.zone || s.region].join(" · ")]],
    [tr("到期"), [s.expires ? tr("{0}（{1}）", clock(s.expires), due(s)) : tr("按量付费")]],
    [tr("账号"), [s.account.name + " · " + kinds[s.kind]]],
    [tr("实例 ID"), [s.id]],
  ];
  return rows.map(([k, v]) => el("div", {}, el("span", { textContent: k }), el("div", {}, ...v)));
}

// 备注平时只是一行字，点了才能写：回车或点别处保存，Esc 放弃。
function noteRow(s) {
  const cell = el("div");
  const row = el("div", {}, el("span", { textContent: tr("备注") }), cell);
  let writing = false;
  const show = () => {
    writing = false;
    cell.replaceChildren(s.note, s.note ? " " : "", button(s.note ? tr("修改") : tr("添加"), write, "link", tr("{0}备注", (s.note ? tr("修改") : tr("添加")))));
  };
  const done = () => {
    const focused = cell.contains(document.activeElement);
    show();
    if (focused) cell.querySelector("button").focus();
  };
  const write = () => {
    writing = true;
    const text = el("input", { type: "text", value: s.note, maxLength: 100, placeholder: tr("例如「官网」"), autocomplete: "off" });
    text.setAttribute("aria-label", tr("备注"));
    let busy = false;
    const save = async () => {
      if (busy || !text.isConnected) return;
      busy = true;
      if (text.value.trim() === s.note) return done();
      try {
        await call("note", { id: s.account.id, server: s.id, text: text.value });
        s = { ...s, note: text.value.trim() };
        done();
        await load();
        syncNow();
      } catch (e) {
        busy = false;
        failed(e);
      }
    };
    text.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter") save();
      if (e.key === "Escape") {
        e.preventDefault(); // 不返回列表
        busy = true; // 输入框消失时也会失去焦点，那时不保存
        done();
      }
    };
    // 切到别的窗口时输入框仍是当前元素，继续写
    text.onblur = () => document.activeElement !== text && save();
    cell.replaceChildren(text);
    text.focus();
  };
  show();
  row.update = (next) => {
    s = next;
    if (!writing) done();
  };
  return row;
}

function drawServer(s) {
  const page = $("server");
  // 定时更新时只换基本信息，不动负载和正在写的备注。
  if (page.dataset.key === opened) {
    const old = [...page.querySelector(".facts").children];
    const note = old.pop();
    for (const n of old) n.remove();
    note.before(...facts(s));
    return note.update(s);
  }
  page.dataset.key = opened;
  const about = el("div", { className: "card" }, el("div", { className: "facts" }, ...facts(s), noteRow(s)));
  const views = el(
    "div",
    { className: "seg views" },
    ...Object.entries(groups).map(([k, t]) =>
      el(
        "label",
        {},
        el("input", {
          type: "radio",
          name: "group",
          value: k,
          checked: k === group,
          onchange: () => {
            group = k;
            about.hidden = k !== "overview";
            reread();
          },
        }),
        el("span", { textContent: t }),
      ),
    ),
  );
  views.setAttribute("role", "radiogroup");
  views.setAttribute("aria-label", tr("监控分组"));
  page.replaceChildren(
    el("div", { className: "server-head" }, button(tr("‹ 返回"), closeServer, "quiet", tr("返回服务器列表")), el("h2", { id: "server-title", tabIndex: -1, textContent: s.name || s.id }), views),
    about,
    loadCard(s),
  );
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented && opened && tab === "servers" && !$("box").open) closeServer();
});

// ---- 费用 ----

function drawCosts() {
  const list = billed();
  if (!list.length) return $("cost-body").replaceChildren(...noExport(state.accounts), hint(state.accounts.some((a) => a.result.busy) ? tr("正在读取账单…") : tr("还没有费用数据"))), $("costs").firstElementChild.setAttribute("hidden", "");
  $("costs").firstElementChild.removeAttribute("hidden");
  if (!list.some((a) => a.id === pick.account)) pick.account = "";
  const chosen = pick.account ? list.filter((a) => a.id === pick.account) : list;
  const fill = (id, options, value) => {
    const key = JSON.stringify(options);
    if ($(id).dataset.key !== key) {
      $(id).dataset.key = key;
      $(id).replaceChildren(...options.map(([v, t]) => el("option", { value: v, textContent: t })));
    }
    $(id).value = value;
  };
  const now = chosen.map(today).sort().at(-1).slice(0, 7);
  const months = Array.from({ length: 12 }, (_, i) => shiftMonth(now, -i));
  if (!months.includes(pick.month)) pick.month = now;
  fill("cost-account", [["", tr("全部账号")], ...list.map((a) => [a.id, a.name])], pick.account);
  fill("cost-month", months.map((m) => [m, m === now ? tr("本月") : m]), pick.month);
  $("cost-body").replaceChildren(
    el(
      "div",
      { className: "stack-wide" },
      ...currencies(chosen).flatMap((c) => {
        const products = {};
        for (const a of chosen) for (const [name, n] of Object.entries(costs(a, pick.month)[c] || {})) products[name] = (products[name] || 0) + n;
        const ranked = Object.entries(products).sort((a, b) => b[1] - a[1]);
        const top = Math.max(...ranked.map((r) => r[1]), 1);
        return [
          el(
            "div",
            { className: "card" },
            el("h3", { textContent: tr("{0} 按产品（{1}），共 {2}", pick.month === now ? tr("本月") : pick.month, c, money(sum(products), c)) }),
            ranked.length
              ? el(
                  "table",
                  {},
                  el(
                    "tbody",
                    {},
                    ...ranked.map(([name, n]) => {
                      const bar = el("div", { className: "bar" });
                      bar.style.width = Math.max(0, (n / top) * 100) + "%";
                      return el("tr", {}, el("td", {}, product(name), bar), el("td", { className: "num", textContent: money(n, c) }));
                    }),
                  ),
                )
              : hint(tr("这个月没有花费")),
          ),
          dailyChart(chosen, c),
          el("div", { className: "card" }, el("h3", { textContent: tr("最近 12 个月（{0}）", c) }), columns(months.toReversed().map((m) => ({ label: LANG === "zh" ? Number(m.slice(5)) + "月" : new Date(m + "-01T00:00").toLocaleDateString(LOCALE, { month: "short" }) /* 原文 */, full: m, value: total(chosen, m, c) })), c, tr("每月花费"))),
        ];
      }),
      ...noExport(chosen.length === list.length ? state.accounts : []),
      note(chosen),
    ),
  );
}

// ---- 整体 ----

function drawProblems() {
  $("problems").replaceChildren(
    ...state.accounts.flatMap((a) => {
      // 同一原因合并成一条，地域多时不刷屏。
      const groups = new Map();
      for (const p of a.result.problems) groups.set(p.text, [...(groups.get(p.text) || []), p]);
      return [...groups].map(([text, list]) => {
        const since = Math.min(...list.map((p) => p.since || 0));
        const names = list.slice(0, 3).map(labelOf).join(tr("、")) + (list.length > 3 ? tr(" 等 {0} 项", list.length) : "");
        return el("p", { className: "problem" }, tr("「{0}」{1}：{2}", a.name, names, said(text)), since ? el("small", { textContent: tr("显示的是 {0} 的结果", clock(since)) }) : null);
      });
    }),
  );
}

// 这是读取服务器列表和费用的时间；详情页里监控另有自己的时间，不在这里显示。
function drawUpdated() {
  const busy = state.accounts.some((a) => a.result.busy);
  const checked = Math.min(...state.accounts.map((a) => a.result.checked || 0));
  $("updated").textContent = !state.accounts.length ? "" : busy ? tr("正在读取…") : checked && !opened ? tr("{0}更新", ago(checked)) : "";
  $("refresh").hidden = !state.accounts.length;
  $("refresh").disabled = busy;
}
function draw() {
  for (const name of ["overview", "servers", "costs", "settings"]) {
    $(name).hidden = name !== tab;
    $("tab-" + name).setAttribute("aria-selected", name === tab);
  }
  const server = opened && servers().find((s) => keyOf(s) === opened);
  if (!server) {
    opened = "";
    $("server").dataset.key = "";
    $("server").replaceChildren();
  }
  $("server").hidden = !server;
  if (server) $("servers").hidden = true;
  drawUpdated();
  drawProblems();
  if (server) return drawServer(server);
  ({ overview: drawOverview, servers: drawServers, costs: drawCosts, settings: drawSettings })[tab]();
}
for (const name of ["overview", "servers", "costs", "settings"])
  $("tab-" + name).onclick = () => {
    tab = name;
    opened = "";
    draw();
  };
$("search").oninput = drawServers;
$("cost-account").onchange = (e) => ((pick.account = e.target.value), drawCosts());
$("cost-month").onchange = (e) => ((pick.month = e.target.value), drawCosts());
$("refresh").onclick = () => {
  if (opened) reread();
  call("refresh")
    .then(() => load())
    .catch(failed);
};

let shown = "";
async function load(quiet) {
  const r = await anypath.local("state");
  const next = JSON.parse(r.body);
  if (r.status !== 200 || next.error) throw Error(said(next.error) || tr("读取失败"));
  state = next;
  later();
  drawUpdated(); // 内容没变，时间也在走
  // 没有变化时不重画，免得打断正在进行的操作。
  if (quiet && r.body === shown) return;
  if (quiet && tab === "settings" && $("settings").contains(document.activeElement) && document.activeElement.matches("input")) return;
  shown = r.body;
  draw();
}

let timer;
function later() {
  clearTimeout(timer);
  timer = setTimeout(
    async () => {
      if (document.visibilityState === "visible") await load(true).catch(() => {});
      later();
    },
    state.accounts.some((a) => a.result.busy) ? 1500 : 15000,
  );
}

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
for (const n of [document.documentElement, $("space"), $("tabs"), $("updated")]) moved.observe(n);
new MutationObserver(titleBar).observe(document.documentElement, { attributeFilter: ["style"] });

async function begin() {
  const ready = await anypath.ready;
  let problem = "";
  if (!ready.local)
    problem = /windows|macos|linux/.test(ready.platform || "")
      ? tr("插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。")
      : tr("「云资源」只能在 Windows、macOS 或 Linux 电脑上使用。");
  else
    try {
      await load();
    } catch (e) {
      problem = said(e);
    }
  $("unsupported").textContent = problem;
  $("unsupported").hidden = !problem;
  $("app").hidden = !!problem;
  titleBar();
  if (problem) return;
  syncNow();
}
