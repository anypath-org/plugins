// 文件管理：经宿主访问账号内设备的 files 服务。插件拿不到代理令牌和会话，
// 宿主替它选路（直连、组网中继或经服务器转发）。
const $ = (id) => document.getElementById(id);
const state = {
  platform: "web",
  devices: [],
  device: null, // 当前设备
  share: null, // {name, mode}
  path: "",
  entries: [],
  sort: { key: "name", desc: false },
  seq: 0, // 丢弃过期的目录结果
};
const readonly = () => state.platform === "android" || !state.share || state.share.mode !== "rw";
const say = (text) => ($("message").textContent = text || "");
const decodeJSON = (r) => JSON.parse(new TextDecoder().decode(r.body));
const call = (path, init) => anypath.call(state.device.id, "files", path, init);
function errorOf(r) {
  try {
    return decodeJSON(r).error || "操作失败（" + r.status + "）";
  } catch {
    return "操作失败（" + r.status + "）";
  }
}
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "on") for (const [e, fn] of Object.entries(v)) node.addEventListener(e, fn);
    else if (k in node && k !== "ariaLabel") node[k] = v;
    else node.setAttribute(k === "ariaLabel" ? "aria-label" : k, v);
  }
  node.append(...children);
  return node;
}

// ---- 对话框 ----
function ask(title, text, buttons, input) {
  return new Promise((resolve) => {
    $("dialog-title").textContent = title;
    $("dialog-text").textContent = text || "";
    const field = $("dialog-input");
    field.hidden = input === undefined;
    if (input !== undefined) field.value = input;
    $("dialog-actions").replaceChildren(
      ...buttons.map(([label, value]) =>
        el("button", {
          type: "button",
          textContent: label,
          on: {
            click: () => {
              $("dialog").hidden = true;
              resolve(input === undefined ? value : value && field.value.trim());
            },
          },
        }),
      ),
    );
    $("dialog").hidden = false;
    (input === undefined ? $("dialog-actions").lastChild : field).focus();
  });
}

// ---- 设备与共享 ----
async function loadDevices() {
  const info = await anypath.ready;
  state.platform = info.platform || "web";
  const hint = $("no-devices");
  if (info.mesh === false) {
    hint.textContent = "此空间未启用设备组网，无法访问其他设备的文件。";
    hint.hidden = false;
    return;
  }
  let list;
  try {
    list = await anypath.devices();
  } catch (e) {
    hint.textContent = "无法读取设备：" + e.message;
    hint.hidden = false;
    return;
  }
  state.devices = list.filter((d) => d.services.includes("files"));
  hint.hidden = state.devices.length > 0;
  hint.textContent = "还没有设备提供文件服务。在共享文件的电脑或服务器上安装「文件服务」插件。";
  const ul = $("devices");
  ul.replaceChildren();
  for (const d of state.devices) {
    const li = el(
      "li",
      {},
      el(
        "div",
        { className: "device" },
        el("b", { textContent: d.name + (d.self ? "（本机）" : "") }),
        el("small", {
          className: d.online ? "" : "offline",
          textContent: d.online ? routeText(d.route) || "在线" : "离线",
        }),
      ),
    );
    ul.append(li);
    if (d.online) loadShares(d, li);
  }
  if (!state.devices.length) show();
}

async function loadShares(device, li) {
  try {
    const r = await anypath.call(device.id, "files", "v1/");
    if (r.status !== 200) throw Error(errorOf(r));
    device.shares = decodeJSON(r);
    device.route = r.headers["x-anypath-route"] || device.route;
    for (const s of device.shares)
      li.append(
        el("button", {
          type: "button",
          className: "share",
          textContent: s.name + (s.mode === "rw" ? " · 读写" : " · 只读"),
          on: { click: () => open(device, s, "") },
        }),
      );
    if (!device.shares.length) li.append(el("small", { className: "hint", textContent: "没有共享文件夹" }));
  } catch (e) {
    device.online = false;
    li.querySelector("small").textContent = "离线";
    li.querySelector("small").className = "offline";
  }
}

// ---- 目录 ----
function open(device, share, path) {
  state.device = device;
  state.share = share;
  state.path = path;
  load();
}

async function load() {
  const seq = ++state.seq;
  state.entries = [];
  show();
  if (!state.device) return;
  if (!state.device.online) return say("设备离线");
  say("读取中…");
  try {
    const r = await call(servicePath(state.share.name, state.path ? state.path + "/" : ""), { method: "GET" });
    if (seq !== state.seq) return;
    const route = r.headers["x-anypath-route"];
    if (route) state.device.route = route;
    if (r.status === 503 || r.status === 502) {
      state.device.online = false;
      return show(), say("设备离线");
    }
    if (r.status !== 200) return say(errorOf(r));
    state.entries = decodeJSON(r);
    say(state.entries.length ? "" : "文件夹为空");
    show();
  } catch (e) {
    if (seq !== state.seq) return;
    // 不显示过期内容。
    state.entries = [];
    show();
    say("设备离线或无法访问：" + e.message);
  }
}

function show() {
  const has = !!state.device && !!state.share;
  const nav = $("crumbs");
  nav.replaceChildren();
  if (has) {
    nav.append(
      el("span", { textContent: state.device.name + " / " }),
      el("button", { type: "button", textContent: state.share.name, on: { click: () => open(state.device, state.share, "") } }),
    );
    for (const c of crumbs(state.path))
      nav.append(
        el("span", { textContent: " / " }),
        el("button", { type: "button", textContent: c.name, on: { click: () => open(state.device, state.share, c.path) } }),
      );
  } else nav.append(el("span", { textContent: "选择左侧的共享文件夹" }));
  const route = $("route");
  const via = has && state.device.online ? state.device.route : "";
  route.hidden = !via;
  route.textContent = via === "server" ? "当前经服务器转发" : routeText(via);
  route.className = "badge" + (via === "server" ? " server" : "");
  $("mode").hidden = !has;
  $("mode").textContent = has ? (state.share.mode === "rw" ? "读写" : "只读") : "";
  $("tools").hidden = !has || readonly() || !state.device.online;
  $("table").hidden = !has || !state.device.online;
  for (const b of document.querySelectorAll("th button"))
    b.setAttribute("aria-pressed", String(b.dataset.sort === state.sort.key));
  const body = $("entries");
  body.replaceChildren();
  if (!has || !state.device.online) return;
  for (const e of sortEntries(state.entries, state.sort.key, state.sort.desc)) {
    const path = joinPath(state.path, e.name);
    const actions = el("td", { className: "actions" });
    if (!e.dir)
      actions.append(
        el("button", { type: "button", textContent: "下载", ariaLabel: "下载 " + e.name, on: { click: () => download(e) } }),
      );
    if (!readonly())
      actions.append(
        el("button", { type: "button", textContent: "改名", ariaLabel: "改名 " + e.name, on: { click: () => rename(e) } }),
        el("button", { type: "button", textContent: "删除", ariaLabel: "删除 " + e.name, on: { click: () => remove(e) } }),
      );
    body.append(
      el(
        "tr",
        {},
        el(
          "td",
          { className: "name" },
          el("button", {
            type: "button",
            textContent: (e.dir ? "📁 " : "") + e.name,
            on: { click: () => (e.dir ? open(state.device, state.share, path) : preview(e)) },
          }),
        ),
        el("td", { className: "meta", textContent: e.dir ? "" : formatSize(e.size) }),
        el("td", { className: "meta", textContent: formatTime(e.modified) }),
        actions,
      ),
    );
  }
}

for (const b of document.querySelectorAll("th button"))
  b.addEventListener("click", () => {
    const key = b.dataset.sort;
    state.sort = { key, desc: state.sort.key === key ? !state.sort.desc : false };
    show();
  });

// ---- 预览与下载 ----
async function preview(e) {
  const type = kind(e.name);
  if (!type || e.size > PREVIEW_LIMIT) return download(e);
  say("读取中…");
  try {
    const r = await call(servicePath(state.share.name, joinPath(state.path, e.name)), { method: "GET" });
    if (r.status !== 200) return say(errorOf(r));
    say("");
    const body = $("preview-body");
    if (type === "image") {
      const url = URL.createObjectURL(new Blob([r.body], { type: r.headers["content-type"] || "" }));
      body.replaceChildren(el("img", { src: url, alt: e.name }));
    } else body.replaceChildren(el("pre", { textContent: new TextDecoder().decode(r.body) }));
    $("preview-name").textContent = e.name;
    $("preview").hidden = false;
  } catch (err) {
    say("无法预览：" + err.message);
  }
}
$("preview-close").onclick = () => {
  const img = $("preview-body").querySelector("img");
  if (img) URL.revokeObjectURL(img.src);
  $("preview").hidden = true;
};

function job(label) {
  $("queue").hidden = false;
  const bar = el("progress", { max: 1, value: 0 });
  const text = el("small", { textContent: "等待" });
  const li = el("li", {}, el("span", { textContent: label }), bar, text);
  $("jobs").prepend(li);
  return {
    li,
    progress(done, total) {
      if (total) {
        bar.max = total;
        bar.value = done;
        text.textContent = formatSize(done) + " / " + formatSize(total);
      } else {
        bar.removeAttribute("value");
        text.textContent = formatSize(done);
      }
    },
    end(message) {
      bar.max = 1;
      bar.value = 1;
      text.textContent = message;
    },
    fail(message, retry) {
      text.textContent = message;
      if (retry) li.append(el("button", { type: "button", textContent: "续传", on: { click: () => (li.remove(), retry()) } }));
    },
  };
}

async function download(e) {
  const j = job("下载 " + e.name);
  try {
    const saved = await anypath.save(
      state.device.id,
      "files",
      servicePath(state.share.name, joinPath(state.path, e.name)),
      e.name,
      (p) => j.progress(p.received, p.total ?? e.size),
    );
    const where = state.platform === "android" ? "已保存到手机的「下载」文件夹：" : "已保存 ";
    j.end(saved ? where + saved.name : "已取消");
  } catch (err) {
    j.fail("下载失败：" + err.message);
  }
}

// ---- 写操作（读写共享，Android 除外） ----
async function upload(files) {
  if (readonly()) return;
  const where = { device: state.device, share: state.share, path: state.path };
  const taken = new Set(state.entries.map((x) => x.name));
  for (const file of files) await uploadOne(where, file, taken, false, false);
  if (state.device === where.device && state.share === where.share && state.path === where.path) load();
}

async function uploadOne(where, file, taken, overwrite, resume, name = file.name) {
  if (!validName(name)) {
    job("上传 " + name).fail("文件名无效：不能含有 \\ / : * ? \" < > | 等字符");
    return;
  }
  const j = job("上传 " + name);
  const send = (path, init) => anypath.call(where.device.id, "files", path, init);
  try {
    const result = await uploadFile(send, {
      share: where.share.name,
      path: joinPath(where.path, name),
      file,
      overwrite,
      resume,
      progress: (done, total) => j.progress(done, total),
    });
    if (result === "exists") {
      j.li.remove();
      const choice = await ask("「" + name + "」已存在", "覆盖时原文件进入共享设备的回收站。", [
        ["跳过", "skip"],
        ["保留两者", "both"],
        ["覆盖", "overwrite"],
      ]);
      if (choice === "overwrite") return uploadOne(where, file, taken, true, false, name);
      if (choice === "both") {
        const next = keepBoth(name, taken);
        taken.add(next);
        return uploadOne(where, file, taken, false, false, next);
      }
      return;
    }
    taken.add(name);
    j.end(where.device.route === "server" ? "已上传（经服务器转发）" : "已上传");
  } catch (err) {
    j.fail("上传中断：" + err.message, () => uploadOne(where, file, taken, overwrite, true, name));
  }
}

$("upload").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  upload(files);
});
const main = document.querySelector("main");
main.addEventListener("dragover", (e) => {
  if (readonly() || !state.device?.online) return;
  e.preventDefault();
  main.classList.add("drop");
});
main.addEventListener("dragleave", () => main.classList.remove("drop"));
main.addEventListener("drop", (e) => {
  main.classList.remove("drop");
  if (readonly() || !state.device?.online) return;
  e.preventDefault();
  // 只上传文件，文件夹整体上传不在首版内。
  upload([...e.dataTransfer.files].filter((f) => f.size > 0 || f.type));
});

$("mkdir").onclick = async () => {
  const name = await ask("新建文件夹", "", [["取消", ""], ["新建", "ok"]], "新建文件夹");
  if (!name) return;
  if (!validName(name)) return say("文件夹名称无效");
  const r = await call(servicePath(state.share.name, joinPath(state.path, name), "op=mkdir"), { method: "POST" });
  if (r.status === 412) return say("已有同名文件或文件夹");
  if (r.status >= 400) return say(errorOf(r));
  load();
};

async function rename(e) {
  const name = await ask("改名", "", [["取消", ""], ["确定", "ok"]], e.name);
  if (!name || name === e.name) return;
  if (!validName(name)) return say("名称无效：不能含有 \\ / : * ? \" < > | 等字符");
  const to = encodeURIComponent(joinPath(state.path, name));
  const r = await call(servicePath(state.share.name, joinPath(state.path, e.name), "op=move&to=" + to), { method: "POST" });
  if (r.status === 412) return say("已有同名文件或文件夹");
  if (r.status >= 400) return say(errorOf(r));
  load();
}

async function remove(e) {
  const ok = await ask(
    "删除「" + e.name + "」？",
    "删除后可在共享设备「" + state.device.name + "」本机的文件服务设置中，从回收站找回，保留 30 天。",
    [["取消", false], ["删除", true]],
  );
  if (!ok) return;
  const r = await call(servicePath(state.share.name, joinPath(state.path, e.name)), { method: "DELETE" });
  if (r.status >= 400) return say(errorOf(r));
  await load();
  say("已移入「" + state.device.name + "」的回收站");
}

anypath.ready.then(() => {
  show();
  loadDevices();
});
