// 邮箱：文件夹、邮件列表、看信、账号与设置。写信在 compose.js。
// 全部经宿主的本机通道 anypath.local 到达本机程序 ../mail-service。
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
};
const button = (text, run, style = "", label) => {
  const b = el("button", { type: "button", className: "btn " + style, textContent: text, onclick: run });
  if (label) b.setAttribute("aria-label", label);
  return b;
};
const show = (id, on) => ($(id).hidden = !on);

const roles = { inbox: tr("收件箱"), sent: tr("已发送"), drafts: tr("草稿箱"), trash: tr("已删除"), junk: tr("垃圾邮件"), archive: tr("归档"), all: tr("所有邮件") };
let state = { accounts: [], providers: [], dir: "", proxied: false, outlook: false };
const folders = new Map(); // 账号编号 → 文件夹
let at = { account: "", folder: "" }; // 正在看的文件夹
let query = "";
let items = [];
let total = 0;
let mail = null; // 打开的邮件，连同它的账号和文件夹
const picked = new Set();
let turn = 0; // 切换文件夹后，先前请求的结果作废

function toast(text, type = "ok", action) {
  const node = el("div", { className: "toast " + type }, text, action);
  node.setAttribute("role", type === "error" ? "alert" : "status");
  $("toasts").append(node);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => node.remove(), type === "error" || action ? 9000 : 4500);
}

// 返回所点按钮的序号；关闭对话框返回 -1。choices：[文字, 样式]。
function ask(title, text, ...choices) {
  return new Promise((done) => {
    const box = $("ask");
    const close = (value) => {
      box.close();
      done(value);
    };
    $("ask-title").textContent = title;
    $("ask-text").textContent = text;
    $("ask-buttons").replaceChildren(
      button(tr("取消"), () => close(-1)),
      ...choices.map(([name, style], i) => button(name, () => close(i), style)),
    );
    box.oncancel = () => done(-1);
    box.showModal();
  });
}

// 失败时抛出程序给出的说明。费时的操作程序先回 202，之后来取结果。
async function call(name, value = {}) {
  const post = (path, v) => anypath.local(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
  let r = await post(name, value);
  let body;
  for (;;) {
    try {
      body = JSON.parse(r.body);
    } catch {
      throw Error(tr("操作失败"));
    }
    if (r.status !== 202) break;
    r = await post("wait", { job: body.job });
  }
  if (r.status !== 200) throw Error(said(body.error) || tr("操作失败"));
  return body;
}
const failed = (e) => toast(said(e) || tr("操作失败"), "error");

const account = (id) => state.accounts.find((a) => a.id === id);
const folderName = (f) => roles[f.role] || f.name;
const here = () => (folders.get(at.account) || []).find((f) => f.path === at.folder);
const person = (p) => p.name || p.addr;
const full = (p) => (p.name && p.addr ? `${p.name} <${p.addr}>` : p.addr || p.name);
const size = (n) => (n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB");
const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const time = (d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
function when(ms) {
  const d = new Date(ms),
    now = new Date();
  if (day(d) === day(now)) return time(d);
  return d.getFullYear() === now.getFullYear() ? d.toLocaleDateString(LOCALE, { month: LANG === "zh" ? "long" : "short", day: "numeric" }) : day(d);
}
const screen = (name) => ($("app").dataset.screen = name);

// ---- 状态 ----

async function load() {
  const r = await anypath.local("state");
  const next = JSON.parse(r.body);
  if (r.status !== 200) throw Error(said(next.error) || tr("读取失败"));
  const before = new Map(state.accounts.map((a) => [a.id, a]));
  state = next;
  for (const id of folders.keys()) if (!account(id)) folders.delete(id);
  return state.accounts.filter((a) => {
    const old = before.get(a.id);
    return old && old.changes !== a.changes;
  });
}

async function loadFolders(id) {
  try {
    folders.set(id, await call("folders", { account: id }));
  } finally {
    drawTree();
  }
}

function drawTree() {
  $("tree").replaceChildren(
    ...state.accounts.map((a) => {
      const open = a.id === at.account;
      const head = el("button", { type: "button", className: "account", onclick: () => openAccount(a.id) }, el("span", { textContent: a.email }));
      head.setAttribute("aria-expanded", open);
      if (a.state === "error") {
        head.title = said(a.error);
        head.append(el("em", { textContent: a.login ? tr("需要重新登录") : tr("连接失败") }));
      }
      const list = el("ul");
      if (open)
        for (const f of folders.get(a.id) || []) {
          if (f.closed) continue;
          const b = el("button", { type: "button", onclick: () => openFolder(a.id, f.path) }, el("span", { textContent: folderName(f) }));
          if (f.unseen && f.role !== "trash" && f.role !== "junk")
            b.append(el("b", { textContent: f.unseen > 999 ? "999+" : f.unseen, title: tr("{0} 封未读", f.unseen) }));
          if (f.path === at.folder) b.setAttribute("aria-current", "true");
          list.append(el("li", {}, b));
        }
      return el("div", {}, head, list);
    }),
  );
}

async function openAccount(id) {
  const inbox = () => (folders.get(id) || []).find((f) => f.role === "inbox")?.path || "INBOX";
  if (at.account !== id) openFolder(id, inbox());
  try {
    await loadFolders(id);
  } catch (e) {
    failed(e);
  }
}

// ---- 列表 ----

function openFolder(id, path) {
  at = { account: id, folder: path };
  query = $("search").value = "";
  items = [];
  total = 0;
  picked.clear();
  closeMail();
  screen("list");
  drawTree();
  drawRows(tr("正在加载…"));
  return refresh();
}

// refresh 重新读取第一页；已加载更多时保留后面的。
async function refresh(quiet) {
  const mine = ++turn;
  if (!at.account) return;
  try {
    const p = await call("messages", { ...at, query, offset: 0 });
    if (mine !== turn) return;
    const last = p.items.at(-1)?.uid ?? 0;
    items = p.items.length < p.total ? [...p.items, ...items.filter((m) => m.uid < last)] : p.items;
    total = p.total;
    for (const uid of picked) if (!items.some((m) => m.uid === uid)) picked.delete(uid);
    drawRows();
  } catch (e) {
    if (mine !== turn || quiet) return;
    drawRows(" ");
    $("list-error").textContent = said(e);
    show("list-error", true);
  }
}

async function more() {
  const mine = turn;
  $("more").disabled = true;
  try {
    const p = await call("messages", { ...at, query, offset: items.length });
    if (mine !== turn) return;
    items = [...items, ...p.items.filter((m) => !items.some((o) => o.uid === m.uid))];
    total = p.total;
    drawRows();
  } catch (e) {
    failed(e);
  } finally {
    $("more").disabled = false;
  }
}

function drawRows(hint = "") {
  const f = here();
  $("folder-name").textContent = f ? folderName(f) : tr("收件箱");
  show("list-error", false);
  const outgoing = f?.role === "sent" || f?.role === "drafts";
  $("rows").replaceChildren(
    ...items.map((m) => {
      const who = (outgoing ? m.to : m.from).map(person).join(tr("、")) || (outgoing ? tr("（没有收件人）") : tr("（未知发件人）"));
      const subject = m.subject || tr("（无主题）");
      const box = el("input", { type: "checkbox", checked: picked.has(m.uid), onchange: () => pick(m.uid, box.checked) });
      box.setAttribute("aria-label", tr("选择 · {0}", subject));
      const open = el(
        "button",
        { type: "button", onclick: () => openMail(m) },
        el("span", { className: "who", textContent: who }),
        el("time", { textContent: when(m.date) }),
        el("span", { className: "subject", textContent: subject }),
        el("span", { className: "marks", textContent: (m.attached ? "📎" : "") + (m.answered ? "↩" : "") + (m.flagged ? "★" : "") }),
      );
      if (!m.seen) open.setAttribute("aria-label", tr("未读 · {0} · {1}", who, subject));
      const row = el("li", { className: m.seen ? "" : "unseen" }, box, open);
      if (mail && mail.uid === m.uid && mail.folder === at.folder && mail.account === at.account) row.setAttribute("aria-current", "true");
      return row;
    }),
  );
  $("list-hint").textContent = hint || (items.length ? "" : query ? tr("没有找到邮件。") : tr("没有邮件。"));
  show("list-hint", $("list-hint").textContent.trim());
  show("more", items.length < total);
  drawPicked();
}

function pick(uid, on) {
  if (on) picked.add(uid);
  else picked.delete(uid);
  drawPicked();
}

function drawPicked() {
  show("pick-bar", picked.size > 0);
  show("list-bar", picked.size === 0);
  $("pick-count").textContent = tr("已选 {0} 封", picked.size);
  if (picked.size) fillMove($("pick-move"), at.account, at.folder);
}

function fillMove(select, id, folder) {
  select.replaceChildren(
    new Option(tr("移到…"), ""),
    ...(folders.get(id) || []).filter((f) => !f.closed && f.path !== folder && f.role !== "all").map((f) => new Option(folderName(f), f.path)),
  );
}

// ---- 对邮件的操作 ----

// gone 从列表里去掉邮件，不等服务器的下一次刷新。
function gone(where, uids) {
  if (mail && mail.account === where.account && mail.folder === where.folder && uids.includes(mail.uid)) closeMail();
  if (at.account !== where.account || at.folder !== where.folder) return;
  const kept = items.filter((m) => !uids.includes(m.uid));
  total -= items.length - kept.length;
  items = kept;
  for (const uid of uids) picked.delete(uid);
  drawRows();
  refresh(true);
}

async function flag(where, uids, name, on) {
  try {
    await call("flag", { ...where, uids, flag: name, on });
  } catch (e) {
    failed(e);
    return false;
  }
  if (at.account === where.account && at.folder === where.folder) {
    for (const m of items) if (uids.includes(m.uid)) m[name] = on;
    drawRows();
  }
  if (name === "seen") loadFolders(where.account).catch(() => {});
  return true;
}

async function move(where, uids, target) {
  try {
    await call("move", { ...where, uids, target });
    toast(tr("已移动"));
    gone(where, uids);
    loadFolders(where.account).catch(() => {});
  } catch (e) {
    failed(e);
  }
}

async function remove(where, uids) {
  const list = folders.get(where.account) || [];
  const trash = list.find((f) => f.role === "trash");
  const forever = !trash || trash.path === where.folder;
  if (forever) {
    const text = tr("{0}删除后无法恢复。", (trash ? "" : tr("这个邮箱没有「已删除」文件夹。")));
    if ((await ask(tr("永久删除 {0} 封邮件？", uids.length), text, [tr("永久删除"), "danger"])) !== 0) return;
  }
  try {
    await call("delete", { ...where, uids, forever });
    toast(forever ? tr("已永久删除") : tr("已移到「已删除」"));
    gone(where, uids);
    loadFolders(where.account).catch(() => {});
  } catch (e) {
    failed(e);
  }
}

// ---- 看信 ----

function closeMail() {
  mail = null;
  reading++;
  show("mail", false);
  show("read-error", false);
  $("read-empty").textContent = tr("选择一封邮件查看");
  show("read-empty", true);
  if ($("app").dataset.screen === "mail") screen("list");
}

let reading = 0;
async function openMail(m) {
  const where = { ...at };
  closeMail();
  const mine = reading;
  mail = { ...where, uid: m.uid };
  $("read-empty").textContent = tr("正在加载…");
  screen("mail");
  drawRows();
  try {
    const got = await call("message", { ...where, uid: m.uid });
    if (mine !== reading) return;
    mail = { ...got, ...where, flagged: m.flagged };
    drawMail();
    if (!m.seen) flag(where, [m.uid], "seen", true);
  } catch (e) {
    if (mine !== reading) return;
    mail = null;
    show("read-empty", false);
    $("read-error").textContent = said(e);
    show("read-error", true);
    // 窄屏上没有打开的邮件，也要能回到列表。
    $("read-error").append(
      " ",
      button(tr("返回列表"), () => (closeMail(), screen("list")), "link"),
    );
  }
}

function drawMail() {
  const role = (folders.get(mail.account) || []).find((f) => f.path === mail.folder)?.role;
  show("read-empty", false);
  show("mail", true);
  show("edit-draft", role === "drafts");
  for (const id of ["reply", "reply-all", "forward"]) show(id, role !== "drafts");
  $("subject").textContent = mail.subject || tr("（无主题）");
  const line = (name, list) => (list.length ? [el("dt", { textContent: name }), el("dd", { textContent: list.map(full).join(tr("，")) })] : []);
  const d = new Date(mail.date);
  $("people").replaceChildren(
    ...line(tr("发件人"), mail.from),
    ...line(tr("收件人"), mail.to),
    ...line(tr("抄送"), mail.cc),
    ...line(tr("密送"), mail.bcc),
    el("dt", { textContent: tr("时间") }),
    el("dd", { textContent: `${day(d)} ${time(d)}` }),
  );
  drawStar();
  fillMove($("move"), mail.account, mail.folder);
  $("files").replaceChildren(
    ...mail.attachments.map((a) => {
      const b = button(tr("保存"), () => saveFile(b, a), "", tr("保存 · {0}", a.name));
      return el("li", {}, el("span", { className: "name", textContent: a.name }), el("small", { textContent: size(a.size) }), b);
    }),
  );
  show("remote", mail.remote);
  show("cut", mail.cut);
  drawBody();
  $("read").scrollTop = 0;
}

function drawStar() {
  $("star").textContent = mail.flagged ? tr("取消星标") : tr("加星标");
}

// 邮件的 HTML 已由程序清理，这里再隔开样式：影子树加上绘制范围，
// 使它碰不到界面的其余部分。
function drawBody() {
  const box = el("div", { className: "sheet-of-mail" });
  $("body").replaceChildren(box);
  const root = box.attachShadow({ mode: "closed" });
  const css = el("style", {
    textContent: `:host { all: initial; display: block; contain: content; overflow: auto; background: #fff; color: #18212b; color-scheme: light;
        font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; padding: 16px; border-radius: 8px; overflow-wrap: anywhere; }
      img { max-width: 100%; height: auto; } a { color: #00705d; cursor: pointer; } pre { white-space: pre-wrap; }
      blockquote { margin: 8px 0; padding-left: 12px; border-left: 3px solid #d5dce4; }
      .text { white-space: pre-wrap; }`,
  });
  const content = el("div");
  if (mail.html) {
    content.innerHTML = mail.html;
    // 链接的文字可以骗人，真实地址写在提示里。
    for (const a of content.querySelectorAll("a[href]")) a.title = a.getAttribute("href");
  } else {
    content.className = "text";
    // 只把网址变成链接，其余原样。
    for (const part of mail.text.split(/(https?:\/\/[^\s<>"'，。；、）】》]+)/)) {
      if (/^https?:\/\//.test(part)) {
        const a = el("a", { textContent: part, title: part });
        a.setAttribute("href", part);
        content.append(a);
      } else content.append(part);
    }
  }
  const follow = (e) => {
    const a = e.target.closest?.("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") || "";
    if (/^mailto:/i.test(href)) composeTo(mail.account, href);
    else if (/^https?:/i.test(href)) call("open", { url: href }).catch(failed);
  };
  content.addEventListener("click", follow);
  content.addEventListener("auxclick", follow);
  root.append(css, content);
}

async function saveFile(b, a) {
  b.disabled = true;
  try {
    const r = await call("save", { account: mail.account, folder: mail.folder, uid: mail.uid, part: a.part });
    toast(
      tr("已保存「{0}」", r.name),
      "ok",
      button(tr("打开所在文件夹"), () => call("reveal", { path: r.path }).catch(failed), "link"),
    );
  } catch (e) {
    failed(e);
  } finally {
    b.disabled = false;
  }
}

// ---- 账号与设置 ----

function drawSettings() {
  $("broken").textContent = said(state.error) || "";
  show("broken", state.error);
  show("no-accounts", !state.accounts.length && !state.error);
  show("settings-close", state.accounts.length);
  $("dir").textContent = state.dir;
  $("accounts").replaceChildren(
    ...state.accounts.map((a) => {
      const p = state.providers.find((x) => x.id === a.provider);
      const notes = [p?.name, a.quiet ? tr("不提醒") : "", state.proxied && a.direct ? tr("不走代理") : ""].filter(Boolean).join(" · ");
      return el(
        "li",
        {},
        el(
          "div",
          { className: "name" },
          el("strong", { textContent: a.email }),
          el("small", { textContent: notes }),
          a.state === "error" ? el("small", { className: "error", textContent: said(a.error) }) : null,
        ),
        a.provider === "outlook" && a.login ? button(tr("重新登录"), () => signInAgain(a), "primary", tr("重新登录 · {0}", a.email)) : null,
        button(tr("修改"), () => openForm(a), "", tr("修改 · {0}", a.email)),
        button(tr("移除"), () => dropAccount(a), "", tr("移除 · {0}", a.email)),
      );
    }),
  );
}

function openSettings() {
  drawSettings();
  show("settings", true);
}

async function dropAccount(a) {
  if ((await ask(tr("移除 {0}？", a.email), tr("这台电脑上保存的账号信息会删除，邮箱里的邮件不变。"), [tr("移除"), "danger"])) !== 0) return;
  try {
    await call("account/remove", { id: a.id });
    await load();
    if (at.account === a.id) {
      at = { account: "", folder: "" };
      closeMail();
      items = [];
      total = 0;
      turn++;
      drawRows(" ");
      if (state.accounts[0]) openAccount(state.accounts[0].id);
    }
    drawTree();
    drawSettings();
    toast(tr("已移除"));
  } catch (e) {
    failed(e);
  }
}

let editing = null;
let kind = "";
let manual = false; // 用户自己选过类型后，不再按地址改
let flow = null; // 正在进行的微软登录

function openForm(a) {
  editing = a;
  manual = false;
  $("form-title").textContent = a ? tr("修改 {0}", a.email) : tr("添加邮箱");
  $("f-email").value = a?.email || "";
  $("f-password").value = "";
  $("f-name").value = a?.name || "";
  $("f-notify").checked = !a?.quiet;
  $("f-direct").checked = !!a?.direct;
  $("f-user").value = a && a.user !== a.email ? a.user : "";
  for (const [k, port] of [
    ["imap", 993],
    ["smtp", 465],
  ]) {
    $("f-" + k).value = a?.[k].host || "";
    $(`f-${k}-port`).value = a?.[k].port || port;
    $(`f-${k}-tls`).value = a?.[k].starttls ? "1" : "";
  }
  show("kinds", !a);
  show("l-email", !a);
  show("l-direct", state.proxied || a?.direct);
  $("kinds").replaceChildren(
    ...state.providers.map((p) => {
      const input = el("input", { type: "radio", name: "kind", value: p.id, onchange: () => ((manual = true), choose(p.id)) });
      return el("label", {}, input, el("span", { textContent: p.name }));
    }),
  );
  choose(a?.provider || "qq");
  wait("");
  show("form", true);
  if (!a) $("f-email").focus();
}

function choose(id) {
  kind = id;
  const p = state.providers.find((x) => x.id === id);
  const outlook = id === "outlook";
  const closed = outlook && !editing && !state.outlook;
  for (const r of $("kinds").querySelectorAll("input")) r.checked = r.value === id;
  $("form-help").replaceChildren(
    ...(closed
      ? [tr("Outlook 暂时不可用：微软要求先登记应用，登记完成后会在新版本里开放。")]
      : outlook
        ? [tr("会打开浏览器，在微软的页面登录并同意；AnyPath 不会接触你的微软密码。")]
        : [p.help || "", p.link ? button(tr("打开网页"), () => call("open", { url: p.link }).catch(failed), "link") : ""]),
  );
  $("f-secret").textContent = (p.secret || tr("密码")) + (editing ? tr("（不改就留空）") : "");
  show("l-password", !outlook);
  show("servers", id === "other");
  $("form-save").textContent = outlook && !editing ? tr("用微软账号登录") : editing ? tr("保存") : tr("验证并添加");
  $("form-save").disabled = closed;
  show("form-error", false);
}

// 填了地址就按域名选好类型。
function guess() {
  const domain = $("f-email").value.trim().split("@")[1]?.toLowerCase();
  const p = domain && state.providers.find((x) => x.domains?.includes(domain));
  if (p && !manual && p.id !== kind) choose(p.id);
}

function wait(text, cancel) {
  $("form-wait").textContent = text;
  show("form-wait", text);
  show("form-cancel", cancel);
  $("form-save").disabled = !!text;
}

async function saveForm() {
  show("form-error", false);
  const server = (k) => ({ host: $("f-" + k).value.trim(), port: Number($(`f-${k}-port`).value) || 0, starttls: !!$(`f-${k}-tls`).value });
  const input = {
    id: editing?.id,
    provider: kind,
    email: $("f-email").value.trim(),
    password: $("f-password").value,
    name: $("f-name").value,
    user: $("f-user").value,
    imap: server("imap"),
    smtp: server("smtp"),
    direct: $("f-direct").checked,
    quiet: !$("f-notify").checked,
  };
  const outlook = kind === "outlook" && !editing;
  try {
    let id = editing?.id;
    if (outlook) id = await signIn(input);
    else {
      wait(tr("正在连接邮箱服务器…"));
      id = (await call(editing ? "account/edit" : "account/add", input)).id || id;
    }
    await load();
    $("f-password").value = "";
    show("form", false);
    toast(editing ? tr("已保存") : tr("已添加 {0}", input.email));
    if (!editing) {
      show("settings", false);
      openAccount(id);
    } else {
      drawSettings();
      drawTree();
    }
  } catch (e) {
    if (e.silent) return;
    $("form-error").textContent = said(e);
    show("form-error", true);
  } finally {
    wait("");
  }
}

async function signIn(input) {
  const f = (flow = await call("signin", input));
  wait(tr("请在浏览器里完成登录…"), true);
  for (;;) {
    await new Promise((done) => setTimeout(done, 1000));
    if (flow !== f) throw Object.assign(Error(tr("已取消")), { silent: true });
    if ((await call("signin/status", { id: f.id })).done) break;
  }
  flow = null;
  return f.account;
}

function cancelSignIn() {
  if (!flow) return;
  flow = null;
  call("signin/cancel").catch(() => {});
}

async function signInAgain(a) {
  toast(tr("请在浏览器里完成登录"));
  try {
    await signIn({ id: a.id });
    await load();
    drawSettings();
    drawTree();
    toast(tr("已重新登录 {0}", a.email));
  } catch (e) {
    if (!e.silent) failed(e);
  }
}

// ---- 事件 ----

$("write").onclick = () => compose({ account: at.account });
$("settings-open").onclick = openSettings;
$("settings-close").onclick = () => state.accounts.length && show("settings", false);
$("account-add").onclick = () => openForm(null);
$("form-close").onclick = () => {
  cancelSignIn();
  $("f-password").value = "";
  show("form", false);
};
$("form-cancel").onclick = cancelSignIn;
$("form-save").onclick = saveForm;
$("f-email").onchange = guess;
$("form").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing || e.target.tagName !== "INPUT") return;
  if (e.target === $("f-email")) guess();
  if (!$("form-save").disabled) saveForm();
});
$("dir-pick").onclick = async () => {
  try {
    const dir = await anypath.pickDirectory();
    if (!dir) return;
    await call("settings", { dir });
    await load();
    drawSettings();
    toast(tr("已更改"));
  } catch (e) {
    failed(e);
  }
};
$("to-side").onclick = () => screen("folders");
$("to-list").onclick = () => screen("list");
$("refresh").onclick = async () => {
  $("refresh").disabled = true;
  await Promise.all([refresh(), at.account && loadFolders(at.account).catch(() => {})]);
  $("refresh").disabled = false;
};
$("search").onkeydown = (e) => {
  if (e.key === "Enter" && !e.isComposing) search();
};
$("search").oninput = () => $("search").value || search(); // 点了清除
function search() {
  const next = $("search").value.trim();
  if (next === query) return;
  query = next;
  items = [];
  total = 0;
  drawRows(tr("正在搜索…"));
  refresh();
}
$("more").onclick = more;
$("pick-none").onclick = () => {
  picked.clear();
  drawRows();
};
const chosen = () => [...picked];
$("pick-seen").onclick = () => flag({ ...at }, chosen(), "seen", true);
$("pick-unseen").onclick = () => flag({ ...at }, chosen(), "seen", false);
$("pick-delete").onclick = () => remove({ ...at }, chosen());
$("pick-move").onchange = (e) => e.target.value && move({ ...at }, chosen(), e.target.value);
const where = () => ({ account: mail.account, folder: mail.folder });
$("star").onclick = async () => {
  const m = mail;
  if (!(await flag(where(), [m.uid], "flagged", !m.flagged))) return;
  m.flagged = !m.flagged;
  if (m === mail) drawStar();
};
$("unseen").onclick = async () => {
  if (await flag(where(), [mail.uid], "seen", false)) (closeMail(), drawRows());
};
$("move").onchange = (e) => e.target.value && move(where(), [mail.uid], e.target.value);
$("delete").onclick = () => remove(where(), [mail.uid]);
$("images").onclick = async () => {
  const m = mail;
  try {
    const got = await call("message", { ...where(), uid: m.uid, images: true });
    if (m !== mail) return;
    Object.assign(mail, { html: got.html, remote: false });
    show("remote", false);
    drawBody();
  } catch (e) {
    failed(e);
  }
};
$("reply").onclick = () => replyTo(mail, false);
$("reply-all").onclick = () => replyTo(mail, true);
$("forward").onclick = () => forwardMail(mail);
$("edit-draft").onclick = () => editDraft(mail);

// 程序在后台收信；页面可见时每几秒看一次有没有变化。
async function poll() {
  if (document.visibilityState === "visible" && $("form").hidden)
    try {
      const changed = await load();
      drawTree();
      if (!$("settings").hidden) drawSettings();
      if (changed.some((a) => a.id === at.account)) {
        if (here()?.role === "inbox" && !query) refresh(true);
        loadFolders(at.account).catch(() => {});
      }
    } catch {}
  setTimeout(poll, 4000);
}

(async () => {
  const ready = await anypath.ready;
  if (!ready.local) {
    $("unsupported").textContent = /windows|macos|linux/.test(ready.platform || "")
      ? tr("插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。")
      : tr("「邮箱」只能在 Windows、macOS 或 Linux 电脑上使用。");
    show("unsupported", true);
    return;
  }
  try {
    await load();
  } catch (e) {
    $("unsupported").textContent = said(e);
    show("unsupported", true);
    return;
  }
  show("app", true);
  if (state.accounts.length) openAccount(state.accounts[0].id);
  else openSettings();
  setTimeout(poll, 4000);
})();
