// 和服务器传文件：连接、浏览、上传、下载和进度。
const files = { term: null, dir: "", drop: [], round: 0 };
let transfers = [];

const bytes = (n) => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  for (; n >= 1024 && i < 4; i++) n /= 1024;
  return (i && n < 100 ? n.toFixed(1) : Math.round(n)) + " " + units[i];
};
const canMove = (t) => !!t?.info.remote && !t.over;
// 多数 Linux 的提示符把「用户@主机: 目录」写进标题。
const titleDir = (t) => t.title.match(/:\s*([~/].*)$/)?.[1].trim() || "";
const readBase64 = (blob) =>
  new Promise((done, bad) => {
    const r = new FileReader();
    r.onload = () => done(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => bad(Error(tr("读不了这个文件")));
    r.readAsDataURL(blob);
  });

function filesError(e) {
  $("f-error").textContent = e ? said(e) || String(e) : "";
  show("f-error", e);
}

// options：drop 是要上传的文件，path 是要下载的文件或要打开的文件夹。
function openFiles({ drop = [], path = "" } = {}) {
  const t = active();
  if (!canMove(t)) return toast(tr("请先连接服务器"), "error");
  files.term = t;
  files.drop = drop;
  $("files-title").textContent = tr("文件 · {0}", t.label());
  $("f-list").replaceChildren();
  $("files").append($("transfers"));
  $("files").showModal();
  connectFiles(path);
}

async function connectFiles(path) {
  const round = ++files.round;
  const here = () => round === files.round && $("files").open;
  const id = files.term.info.id;
  filesError();
  drawDrop();
  show("f-main", false);
  show("f-retry", false);
  show("f-connect", true);
  show("f-asks", false);
  $("f-wait").textContent = tr("正在连接…");
  let x;
  try {
    let s = await call("files", { id });
    if (!s.ready && here()) {
      x = new Xterm.Terminal({ allowProposedApi: true, fontFamily: fonts(), fontSize: 13, rows: 8, cols: 60, theme: theme(), cursorBlink: true });
      followPrompt(x, s.prompt, here);
      while (here() && !s.ready && !s.error) s = await call("files-ready", { id });
    }
    if (!here()) return;
    if (s.error) {
      $("f-wait").textContent = "";
      show("f-retry", true);
      $("f-retry").onclick = () => connectFiles(path);
      return filesError(Error(said(s.error)));
    }
    show("f-connect", false);
    show("f-main", true);
    refreshTransfers();
    await list(path, true);
  } catch (e) {
    if (!here()) return;
    $("f-wait").textContent = "";
    show("f-retry", true);
    $("f-retry").onclick = () => connectFiles(path);
    filesError(e);
  } finally {
    // 没连上时留着，看得到 ssh 说了什么。
    if (x && !(here() && !$("f-retry").hidden)) x.dispose();
  }
}

// ssh 有话要问（密码、是不是这台服务器）时才显示它的终端。
async function followPrompt(x, prompt, here) {
  $("f-prompt").replaceChildren();
  let sending = Promise.resolve();
  x.onData((data) => (sending = sending.then(() => call("input", { id: prompt, data })).catch(() => {})));
  for (let at = 0; here(); ) {
    let r;
    try {
      r = await call("read", { id: prompt, at });
    } catch {
      return;
    }
    if (!here()) return;
    at = r.next;
    if (r.text) {
      await new Promise((done) => x.write(r.text, done));
      const lines = Array.from({ length: x.buffer.active.length }, (_, i) => x.buffer.active.getLine(i).translateToString(true));
      if ($("f-asks").hidden && lines.join("").trim() && here() && !$("f-connect").hidden) {
        show("f-asks", true);
        x.open($("f-prompt"));
        x.focus();
      }
    }
    if (r.over) return;
  }
}

async function list(path, first) {
  const id = files.term.info.id;
  const round = files.round;
  filesError();
  let r;
  try {
    r = await call("files-list", { id, path, dir: titleDir(files.term) });
  } catch (e) {
    if (round !== files.round) return;
    filesError(e);
    // 要找的不在：至少显示当前文件夹。
    if (first && path) {
      await list("");
      filesError(e);
    }
    return;
  }
  if (round !== files.round) return;
  files.dir = r.path;
  $("f-path").value = r.path;
  $("f-up").disabled = r.path === "/";
  drawDrop();
  const join = (name) => (r.path === "/" ? "/" : r.path + "/") + name;
  $("f-list").replaceChildren(
    ...r.entries.map((e) => {
      const label = el("span", { className: "name", textContent: e.name });
      if (e.dir) {
        const open = el("button", { type: "button", className: "entry", onclick: () => list(join(e.name)) }, icon("folder"), label);
        return el("li", {}, open);
      }
      const get = el("button", { type: "button", className: "entry", title: tr("下载"), onclick: () => download(join(e.name)) }, icon("file"), label, el("small", { textContent: bytes(e.size) }), icon("down"));
      get.setAttribute("aria-label", tr("下载 {0}", e.name));
      const row = el("li", {}, get);
      if (e.name === r.file) row.dataset.found = "";
      return row;
    }),
  );
  if (!r.entries.length) $("f-list").append(el("li", { className: "hint", textContent: tr("空文件夹") }));
  if (r.more) $("f-list").append(el("li", { className: "hint", textContent: tr("文件太多，只显示 {0} 个", r.entries.length) }));
  $("f-list").scrollTop = 0;
  $("f-list").querySelector("[data-found]")?.scrollIntoView({ block: "center" });
  if (first && r.file) download(join(r.file));
  else if (first) (files.drop.length ? $("f-drop-yes") : $("f-path")).focus();
}

async function download(path) {
  try {
    await call("download", { id: files.term.info.id, path });
  } catch (e) {
    filesError(e);
  }
  refreshTransfers();
}

function drawDrop() {
  const n = files.drop.length;
  show("f-drop", n);
  $("f-drop-text").textContent = n === 1 ? tr("把「{0}」上传到这个文件夹？", files.drop[0].name) : tr("把 {0} 个文件上传到这个文件夹？", n);
}

async function uploadAll(list) {
  const id = files.term.info.id;
  const dir = files.dir;
  for (const file of list) {
    try {
      const start = { id, dir, name: file.name, size: file.size };
      let t = await call("upload", start);
      if (t.exists) {
        if ((await ask(tr("替换「{0}」？", file.name), tr("{0} 里已有同名文件。", dir), tr("替换"), { danger: true })) === null) continue;
        t = await call("upload", { ...start, replace: true });
      }
      refreshTransfers();
      let at = 0;
      do {
        const part = file.slice(at, at + (2 << 20));
        await call("upload-part", { transfer: t.id, at, data: part.size ? await readBase64(part) : "" }).catch(async (e) => {
          await call("transfer-cancel", { transfer: t.id }).catch(() => {});
          throw e;
        });
        at += part.size;
      } while (at < file.size);
    } catch (e) {
      // 取消和中断已经写在进度里。
      if (e.message !== tr("传输已结束")) toast(tr("「{0}」没有上传：{1}", file.name, said(e)), "error");
    }
  }
  refreshTransfers();
}

// ---- 进度 ----

let looking;
async function refreshTransfers() {
  clearTimeout(looking);
  let r;
  try {
    r = await call("transfers");
  } catch {
    return;
  }
  const moving = (t) => t.state !== "done" && t.state !== "failed";
  // 有文件传到了正在看的文件夹。
  const landed = r.transfers.some((t) => t.up && t.state === "done" && transfers.some((o) => o.id === t.id && moving(o)));
  transfers = r.transfers;
  $("f-save").textContent = r.save;
  drawTransfers();
  if (landed && $("files").open && !$("f-main").hidden && document.activeElement !== $("f-path")) list(files.dir);
  clearTimeout(looking);
  if (transfers.some(moving)) looking = setTimeout(refreshTransfers, 400);
}

const states = { reading: tr("正在读取"), waiting: tr("等待中"), moving: "", done: tr("完成") };
function drawTransfers() {
  show("transfers", transfers.length);
  const old = new Map([...$("t-list").children].map((n) => [n.dataset.id, n]));
  for (const t of transfers) {
    const over = t.state === "done" || t.state === "failed";
    let row = old.get(t.id);
    // 状态没变只改数字，免得换掉正要点的按钮。
    if (row?.dataset.state !== t.state) {
      const act = over
        ? t.state === "done" && !t.up
          ? button(tr("打开文件夹"), () => call("transfer-show", { transfer: t.id }).catch(failed), "link")
          : null
        : button(tr("取消"), () => call("transfer-cancel", { transfer: t.id }).then(refreshTransfers, failed), "link", tr("取消 {0}", t.name));
      const next = el("li", {}, icon(t.up ? "up" : "down"), el("span", { className: "name", textContent: t.name, title: t.to }), el("small"), act, over ? null : el("progress"));
      next.dataset.id = t.id;
      next.dataset.state = t.state;
      row ? row.replaceWith(next) : $("t-list").prepend(next); // 最新的在上面
      row = next;
    }
    old.delete(t.id);
    const bar = row.querySelector("progress");
    if (bar) Object.assign(bar, { max: Math.max(1, t.size), value: t.moved });
    row.querySelector("small").textContent =
      t.state === "failed" ? said(t.error) : t.state === "done" ? tr("{0} · 完成", bytes(t.size)) : [states[t.state], `${bytes(t.moved)} / ${bytes(t.size)}`].filter(Boolean).join(" · ");
  }
  for (const n of old.values()) n.remove();
  $("t-title").textContent = transfers.some((t) => t.state !== "done" && t.state !== "failed") ? tr("正在传文件") : tr("传输记录");
}

// ---- 按钮和拖放 ----

$("files-open").onclick = () => openFiles();
$("files-close").onclick = () => $("files").close();
$("files").onclose = () => {
  files.round++;
  files.drop = [];
  document.body.append($("transfers"));
  active()?.x.focus();
};
$("f-up").onclick = () => list(files.dir + "/..");
$("f-path").onkeydown = (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  const p = $("f-path").value.trim();
  list(/^[~/]/.test(p) ? p : files.dir + "/" + p);
};
$("f-send").onclick = () => $("f-input").click();
$("f-input").onchange = () => {
  const list = [...$("f-input").files];
  $("f-input").value = "";
  uploadAll(list);
};
$("f-drop-yes").onclick = () => {
  const list = files.drop;
  files.drop = [];
  drawDrop();
  uploadAll(list);
};
$("f-drop-no").onclick = () => {
  files.drop = [];
  drawDrop();
};
$("f-save-pick").onclick = async () => {
  try {
    const save = await anypath.pickDirectory();
    if (!save) return;
    state.settings = await call("settings", { settings: { ...state.settings, save } });
    refreshTransfers();
  } catch (e) {
    filesError(e);
  }
};
$("t-clear").onclick = () => call("transfers-clear").then(refreshTransfers, failed);

const carries = (e) => e.dataTransfer?.types.includes("Files");
const welcome = () => ($("files").open ? !$("f-main").hidden : !covered() && canMove(active()));
let leaving;
addEventListener("dragover", (e) => {
  if (!carries(e)) return;
  // 总要接住，否则浏览器会打开这个文件，离开本页。
  e.preventDefault();
  e.dataTransfer.dropEffect = welcome() ? "copy" : "none";
  show("drop-here", welcome() && !$("files").open);
  clearTimeout(leaving);
  leaving = setTimeout(() => show("drop-here", false), 300);
});
addEventListener("drop", (e) => {
  if (!carries(e)) return;
  e.preventDefault();
  show("drop-here", false);
  if (!welcome()) return;
  const items = [...e.dataTransfer.items].filter((i) => i.kind === "file");
  const list = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile());
  if (list.length < items.length) toast(tr("还不能上传文件夹，可以先打包成一个文件"), "error");
  if (!list.length) return;
  if (!$("files").open) return openFiles({ drop: list });
  files.drop = list;
  drawDrop();
  $("f-drop-yes").focus();
});
