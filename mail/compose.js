// 写信、回复、转发和草稿。
let letter = null; // 正在写的邮件：账号、回复关系、草稿位置
let files = []; // { name, size, id } 新加的，或 { name, size, keep } 沿用原邮件的
let written = ""; // 打开或上次存草稿时的内容，用来判断有没有改动
let sending = false;

const content = () => JSON.stringify([...["from", "to", "cc", "bcc", "subject", "text"].map((k) => $("c-" + k).value), files.map((f) => f.name)]);

async function compose(l) {
  if (letter) return; // 写信盖住了整个界面，不会同时开两封
  letter = l;
  files = l.files || [];
  $("c-title").textContent = l.title || tr("写信");
  $("c-from").replaceChildren(...state.accounts.map((a) => new Option(a.name ? `${a.name} <${a.email}>` : a.email, a.id)));
  $("c-from").value = l.account || state.accounts[0]?.id || "";
  // 沿用的附件在原邮箱里，换了发件人就取不到。
  $("c-from").disabled = !!(l.draft || l.answer || files.length);
  show("c-from-line", state.accounts.length > 1);
  for (const k of ["to", "cc", "bcc", "subject", "text"]) $("c-" + k).value = l[k] || "";
  moreRecipients(!!(l.cc || l.bcc));
  show("c-error", false);
  drawFiles();
  busyWith(false);
  written = content();
  show("compose", true);
  if (l.to) {
    $("c-text").focus();
    $("c-text").setSelectionRange(0, 0);
    $("c-text").scrollTop = 0;
  } else $("c-to").focus();
}

function moreRecipients(on) {
  for (const n of document.querySelectorAll(".more-to")) n.hidden = !on;
  show("c-more", !on);
}

const join = (list) =>
  list
    .filter((p) => p.addr)
    .map((p) => (p.name ? `${p.name.replace(/[,;，；<>"]/g, " ").trim()} <${p.addr}>` : p.addr))
    .join(", ");
const prefix = (word, subject) => (new RegExp(`^(${word})\\s*[:：]`, "i").test(subject) ? subject : `${word.split("|")[0]}: ${subject}`);
const stamp = (m) => {
  const d = new Date(m.date);
  return `${day(d)} ${time(d)}`;
};

function replyTo(m, all) {
  const own = account(m.account)?.email.toLowerCase();
  const others = (list, seen) =>
    list.filter((p) => {
      const a = p.addr.toLowerCase();
      return a && a !== own && !seen.has(a) && seen.add(a);
    });
  const seen = new Set();
  // 回复自己发出的邮件，是接着写给原来的收件人。
  const mine = m.from.some((p) => p.addr.toLowerCase() === own);
  let to = others(mine ? m.to : m.replyTo.length ? m.replyTo : m.from, seen);
  if (!to.length) to = m.from;
  const cc = all ? others(mine ? m.cc : [...m.to, ...m.cc], seen) : [];
  const quoted = m.text
    .trimEnd()
    .split("\n")
    .map((l) => (l.startsWith(">") ? ">" + l : "> " + l))
    .join("\n");
  compose({
    title: all ? tr("全部回复") : tr("回复"),
    account: m.account,
    to: join(to),
    cc: join(cc),
    subject: prefix("Re|回复|答复", m.subject), // 原文
    text: tr("\n\n{0}，{1} 写道：\n{2}", stamp(m), m.from.map(full).join(tr("，")), quoted),
    inReplyTo: m.messageId,
    references: m.references || m.inReplyTo,
    answer: { folder: m.folder, uid: m.uid },
  });
}

const kept = (m) => m.attachments.map((a) => ({ name: a.name, size: a.size, keep: { folder: m.folder, uid: m.uid, part: a.part } }));

function forwardMail(m) {
  const head = [
    tr("---------- 转发的邮件 ----------"),
    tr("发件人：{0}", m.from.map(full).join(tr("，"))),
    tr("时间：{0}", stamp(m)),
    tr("主题：{0}", m.subject),
    tr("收件人：{0}", m.to.map(full).join(tr("，"))),
    ...(m.cc.length ? [tr("抄送：{0}", m.cc.map(full).join(tr("，")))] : []),
  ];
  compose({
    title: tr("转发"),
    account: m.account,
    subject: prefix("Fwd|Fw|转发", m.subject), // 原文
    text: `\n\n${head.join("\n")}\n\n${m.text}`,
    references: m.messageId,
    files: kept(m),
  });
}

function editDraft(m) {
  compose({
    title: tr("草稿"),
    account: m.account,
    to: join(m.to),
    cc: join(m.cc),
    bcc: join(m.bcc),
    subject: m.subject,
    text: m.text.replace(/\n$/, ""),
    inReplyTo: m.inReplyTo,
    references: m.references,
    draft: { folder: m.folder, uid: m.uid },
    files: kept(m),
  });
}

// mailto: 链接只取地址、主题和正文；密送和附件不听邮件的。
function composeTo(id, href) {
  let to = "",
    params;
  try {
    const u = new URL(href);
    to = decodeURIComponent(u.pathname);
    params = u.searchParams;
  } catch {
    return;
  }
  compose({ account: id, to, cc: params.get("cc") || "", subject: params.get("subject") || "", text: params.get("body") || "" });
}

function drawFiles() {
  $("c-files").replaceChildren(
    ...files.map((f) =>
      el(
        "li",
        {},
        el("span", { className: "name", textContent: f.name }),
        el("small", {
          textContent: f.failed || (f.done < f.size ? tr("正在读取 {0}%", Math.floor((f.done / f.size) * 100)) : size(f.size)),
          className: f.failed ? "error" : "",
        }),
        button(tr("移除"), () => dropFile(f), "", tr("移除 · {0}", f.name)),
      ),
    ),
  );
}

function dropFile(f) {
  f.gone = true;
  files = files.filter((x) => x !== f);
  if (f.id) call("upload/drop", { ids: [f.id] }).catch(() => {});
  drawFiles();
}

const base64 = (blob) =>
  new Promise((done, bad) => {
    const r = new FileReader();
    r.onload = () => done(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => bad(Error(tr("读不了这个文件")));
    r.readAsDataURL(blob);
  });

const attachLimit = 25 * 1048576;
async function attach(list) {
  for (const file of list) {
    if (files.reduce((n, f) => n + f.size, file.size) > attachLimit) {
      toast(tr("「{0}」放不下：附件合计不能超过 25 MB", file.name), "error");
      continue;
    }
    const f = { name: file.name, size: file.size, done: 0 };
    files.push(f);
    drawFiles();
    f.ready = (async () => {
      try {
        do {
          const part = file.slice(f.done, f.done + (2 << 20));
          const r = await call("upload", { id: f.id, name: file.name, data: part.size ? await base64(part) : "" });
          f.id = r.id;
          f.done += part.size;
          if (f.gone) return void call("upload/drop", { ids: [f.id] }).catch(() => {});
          drawFiles();
        } while (f.done < file.size);
      } catch (e) {
        f.failed = said(e);
        drawFiles();
      }
    })();
    await f.ready;
  }
}

function busyWith(text) {
  sending = !!text;
  $("c-send").textContent = text === "send" ? tr("正在发送…") : tr("发送");
  $("c-draft").textContent = text === "draft" ? tr("正在保存…") : tr("存草稿");
  for (const n of $("compose").querySelectorAll("button, input, textarea")) n.disabled = sending;
}

async function submit(name) {
  if (sending || !letter) return;
  show("c-error", false);
  busyWith(name);
  try {
    await Promise.all(files.map((f) => f.ready));
    const bad = files.find((f) => f.failed);
    if (bad) throw Error(tr("附件「{0}」没有读取成功，请移除后重试", bad.name));
    return await call(name, {
      account: $("c-from").value,
      ...Object.fromEntries(["to", "cc", "bcc", "subject", "text"].map((k) => [k, $("c-" + k).value])),
      inReplyTo: letter.inReplyTo || "",
      references: letter.references || "",
      uploads: files.filter((f) => f.id).map((f) => f.id),
      keep: files.filter((f) => f.keep).map((f) => f.keep),
      draft: letter.draft || null,
      answer: letter.answer || null,
    });
  } catch (e) {
    $("c-error").textContent = said(e);
    show("c-error", true);
    $("c-error").scrollIntoView({ block: "nearest" });
    return null;
  } finally {
    busyWith(false);
    $("c-from").disabled = !!(letter.draft || letter.answer || files.some((f) => f.keep));
  }
}

// after 在草稿箱或已发送有变化后刷新正在看的列表。
function after(id) {
  if (id !== at.account) return;
  const role = here()?.role;
  if (role === "drafts") closeMail();
  if (role === "drafts" || role === "sent" || letter?.answer) refresh(true);
  loadFolders(id).catch(() => {});
}

async function send() {
  if (!$("c-subject").value.trim() && !sending && $("c-to").value.trim()) if ((await ask(tr("没有写主题"), tr("仍然发送吗？"), [tr("发送"), "primary"])) !== 0) return;
  const id = $("c-from").value;
  const r = await submit("send");
  if (!r) return;
  after(id);
  leave();
  if (r.note) toast(r.note, "error");
  else toast(tr("已发送"));
}

// 存好后附件已在草稿里；继续写时沿用草稿里的，不再上传。
async function saveDraft() {
  const id = $("c-from").value;
  const r = await submit("draft");
  if (!r) return false;
  const used = files.filter((f) => f.id).map((f) => f.id);
  if (r.draft) {
    letter.draft = r.draft;
    if (files.length)
      try {
        const m = await call("message", { account: id, ...r.draft });
        files = kept({ ...m, ...r.draft });
        if (used.length) call("upload/drop", { ids: used }).catch(() => {});
        drawFiles();
      } catch (e) {
        failed(e);
      }
  } else letter.draft = null;
  $("c-from").disabled = true;
  written = content();
  after(id);
  toast(tr("已存草稿"));
  return true;
}

function leave() {
  const ids = files.filter((f) => f.id).map((f) => f.id);
  for (const f of files) f.gone = true;
  if (ids.length) call("upload/drop", { ids }).catch(() => {});
  letter = null;
  files = [];
  show("compose", false);
}

$("c-close").onclick = async () => {
  if (content() !== written) {
    const n = await ask(tr("关闭写信"), tr("这封邮件还没有发送。"), [tr("放弃"), "danger"], [tr("存草稿"), "primary"]);
    if (n < 0 || (n === 1 && !(await saveDraft()))) return;
  }
  leave();
};
$("c-send").onclick = send;
$("c-draft").onclick = saveDraft;
$("c-more").onclick = () => {
  moreRecipients(true);
  $("c-cc").focus();
};
$("c-attach").onclick = () => $("c-input").click();
$("c-input").onchange = () => {
  const list = [...$("c-input").files];
  $("c-input").value = "";
  attach(list);
};
