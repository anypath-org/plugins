// 终端设置和常用命令的管理。
let commands = [];
let hosts = [];

function openSettings(to) {
  closeFind(true);
  const s = state.settings;
  $("s-shell").replaceChildren(...state.shells.map((x) => new Option(x.name, x.id)));
  $("s-shell").value = state.shells.some((x) => x.id === s.shell) ? s.shell : state.shells[0]?.id || "";
  $("s-dir").value = s.dir;
  $("s-dir").placeholder = state.home;
  drawSchemes(s.theme);
  $("s-font").value = s.font;
  $("s-proxy").value = s.proxy.replace(/^http:\/\//, "");
  $("s-proxy-hint").textContent =
    tr("{0}只对「走代理」打开的终端生效，设置 HTTP_PROXY 等变量。{1}", (state.hostProxy ? tr("不填时用 AnyPath 的代理 {0}。", state.hostProxy.replace(/^http:\/\//, "")) : ""), (state.shells.some((x) => x.id.startsWith("wsl:")) ? tr("WSL 默认访问不到 Windows 上的 127.0.0.1，要开启镜像网络模式或填写局域网地址。") : ""));
  $("s-notify").checked = s.notify;
  $("s-after").value = s.after;
  show("l-after", s.notify);
  commands = s.commands.map((c) => ({ ...c }));
  drawCommands();
  hosts = s.hosts.map((h) => ({ ...h }));
  drawHosts();
  show("settings-error", false);
  show("settings", true);
  if (to) $(to).scrollIntoView();
  else $("settings").scrollTop = 0;
}

function drawSchemes(chosen) {
  const known = Object.hasOwn(schemes, chosen) ? chosen : "";
  for (const old of document.querySelectorAll(".scheme")) old.remove();
  for (const id of ["", ...Object.keys(schemes)]) {
    const t = theme(id);
    const pick = el("input", { type: "radio", name: "theme", value: id, checked: id === known });
    const colors = el("span", { className: "colors" }, ...["red", "green", "yellow", "blue", "magenta", "cyan"].map((c) => Object.assign(el("i"), { style: "background:" + t[c] })));
    colors.setAttribute("aria-hidden", "true");
    const box = el("label", { className: "scheme" }, pick, id ? schemes[id][0] : tr("跟随 AnyPath"), colors);
    box.style.background = t.background;
    box.style.color = t.foreground;
    $("s-theme").append(box);
  }
}

const modes = { run: tr("在当前终端运行"), type: tr("只填入"), tab: tr("在新标签运行") };
function drawCommands() {
  show("no-commands", !commands.length);
  $("command-list").replaceChildren(
    ...commands.map((c, i) => {
      const name = c.name || c.command;
      const up = button("↑", () => (commands.splice(i - 1, 0, ...commands.splice(i, 1)), drawCommands()), "quiet", tr("上移 · {0}", name));
      up.disabled = !i;
      return el(
        "li",
        {},
        el(
          "div",
          { className: "name" },
          el("strong", { textContent: name }),
          c.name ? el("code", { textContent: c.command }) : null,
          el("small", { textContent: [modes[c.mode], c.dir, c.proxy ? tr("走代理") : ""].filter(Boolean).join(" · ") }),
        ),
        up,
        button(tr("修改"), () => editCommand(i), "", tr("修改 · {0}", name)),
        button(tr("删除"), () => (commands.splice(i, 1), drawCommands()), "", tr("删除 · {0}", name)),
      );
    }),
  );
}

let editing = -1;
function editCommand(i) {
  editing = i;
  const c = commands[i] || { name: "", command: "", mode: "run" };
  $("command-title").textContent = i < 0 ? tr("添加命令") : tr("修改命令");
  $("c-name").value = c.name;
  $("c-command").value = c.command;
  $("c-mode").value = c.mode;
  $("c-dir").value = c.dir || "";
  $("c-proxy").checked = !!c.proxy;
  modeChanged();
  $("command").showModal();
}
function modeChanged() {
  for (const id of ["l-c-dir", "l-c-proxy"]) show(id, $("c-mode").value === "tab");
}
$("c-mode").onchange = modeChanged;
$("c-cancel").onclick = () => $("command").close();
$("c-save").onclick = () => {
  const command = $("c-command").value.trim();
  if (!command) return $("c-command").focus();
  const tab = $("c-mode").value === "tab";
  const c = { name: $("c-name").value.trim(), command, mode: $("c-mode").value, dir: tab ? $("c-dir").value.trim() : "", proxy: tab && $("c-proxy").checked };
  if (editing < 0) commands.push(c);
  else commands[editing] = c;
  $("command").close();
  drawCommands();
};
$("command-add").onclick = () => editCommand(-1);

// ---- 服务器 ----

function drawHosts() {
  show("no-hosts", !hosts.length);
  $("host-list").replaceChildren(
    ...hosts.map((h, i) => {
      const name = h.name || h.address;
      const up = button("↑", () => (hosts.splice(i - 1, 0, ...hosts.splice(i, 1)), drawHosts()), "quiet", tr("上移 · {0}", name));
      up.disabled = !i;
      return el(
        "li",
        {},
        el(
          "div",
          { className: "name" },
          el("strong", { textContent: name }),
          h.name ? el("code", { textContent: h.address }) : null,
          el("small", { textContent: [h.port && tr("端口 {0}", h.port), h.key, h.keep && tr("保持会话")].filter(Boolean).join(" · ") }),
        ),
        up,
        button(tr("修改"), () => editHost(tr("确定"), (n) => ((hosts[i] = n), drawHosts()), h), "", tr("修改 · {0}", name)),
        button(tr("删除"), () => (hosts.splice(i, 1), drawHosts()), "", tr("删除 · {0}", name)),
      );
    }),
  );
}

// 密钥：列出 ~/.ssh 里的，别处的先选文件夹。只取得文件名，不读内容到页面。
let keyPath = "";
let keyChoices = 0;
const joined = (dir, name) => dir + (dir.includes("\\") ? "\\" : "/") + name;
async function chooseKey(path) {
  const now = ++keyChoices;
  const box = $("h-key");
  keyPath = path;
  const draw = (groups, hint) => {
    const paths = groups.flatMap((g) => g.keys.map((name) => joined(g.dir, name)));
    const same = (p) => p === keyPath || p.replaceAll("\\", "/") === keyPath.replace(/^~(?=[\\/])/, state.home).replaceAll("\\", "/");
    const found = paths.find(same);
    box.replaceChildren(
      new Option(tr("自动（使用默认密钥，没有就输密码）"), ""),
      ...groups.flatMap((g) => g.keys.map((name) => new Option(g.other ? joined(g.dir, name) : name, joined(g.dir, name)))),
      ...(keyPath && !found ? [new Option(keyPath, keyPath)] : []),
      new Option(tr("从其他文件夹选择…"), "more"),
    );
    box.value = found || keyPath;
    $("h-key-hint").textContent = hint;
  };
  const putty = (l) => (l.putty.length ? tr("{0} 是 PuTTY 格式，先用 PuTTYgen 的「Conversions → Export OpenSSH key」导出。", l.putty.join(tr("、"))) : "");
  draw([], "");
  const none = { dir: "", keys: [], putty: [] };
  const home = await call("keys").catch(() => none);
  if (now !== keyChoices) return; // 已经打开了另一台服务器
  draw([home], putty(home));
  box.onchange = async () => {
    if (box.value !== "more") return void (keyPath = box.value);
    box.value = keyPath; // 取消时保持原样
    draw([home], "");
    try {
      const dir = await anypath.pickDirectory();
      if (!dir || now !== keyChoices) return;
      const l = await call("keys", { dir });
      if (now !== keyChoices) return;
      if (l.keys.length) keyPath = joined(l.dir, l.keys[0]);
      draw([home, ...(l.dir === home.dir ? [] : [{ ...l, other: true }])], putty(l) || (l.keys.length ? (l.keys.length > 1 ? tr("找到 {0} 个密钥，可在列表里换。", l.keys.length) : "") : tr("这个文件夹里没有找到私钥。")));
    } catch (e) {
      if (now === keyChoices) $("h-key-hint").textContent = said(e) || tr("无法读取这个文件夹");
    }
  };
}

// done 可以抛出错误，显示在对话框里。
function editHost(yes, done, h = {}) {
  $("host-title").textContent = h.id ? tr("修改服务器") : tr("添加服务器");
  for (const k of ["address", "name", "port"]) $("h-" + k).value = h[k] || "";
  chooseKey(h.key || "");
  $("h-keep").checked = !!h.keep;
  $("h-save").textContent = yes;
  $("h-save").disabled = false;
  show("host-error", false);
  $("h-save").onclick = async () => {
    // 从别处复制来的整条命令也认得开头的 ssh。
    const address = $("h-address").value.trim().replace(/^ssh\s+/, "");
    if (!address) return $("h-address").focus();
    $("h-save").disabled = true;
    try {
      await done({ id: h.id || "", name: $("h-name").value.trim(), address, port: Number($("h-port").value) || 0, key: keyPath, keep: $("h-keep").checked });
      $("host").close();
    } catch (e) {
      $("host-error").textContent = said(e);
      show("host-error", true);
    }
    $("h-save").disabled = false;
  };
  $("host").showModal();
}
$("h-cancel").onclick = () => $("host").close();
// 不能返回 false：那会取消这次按键。
$("host").onkeydown = (e) => {
  if (e.key === "Enter" && !e.isComposing && e.target.tagName === "INPUT") $("h-save").click();
};
$("host-add").onclick = () => editHost(tr("确定"), (h) => (hosts.push(h), drawHosts()));

// 从菜单添加：立即保存并连接。
const addHost = () =>
  editHost(tr("保存并连接"), async (h) => {
    await saveHosts([...state.settings.hosts, h]);
    openTab({ shell: "host:" + state.settings.hosts.at(-1).id });
  });

for (const id of ["s-dir", "c-dir"])
  $(id + "-pick").onclick = async (e) => {
    e.preventDefault();
    const dir = await anypath.pickDirectory().catch(failed);
    if (dir) $(id).value = dir;
  };
$("s-notify").onchange = () => show("l-after", $("s-notify").checked);

const edited = () => ({
  shell: $("s-shell").value === (state.shells[0]?.id || "") && !state.settings.shell ? "" : $("s-shell").value,
  dir: $("s-dir").value.trim(),
  proxy: $("s-proxy").value.trim(),
  theme: document.querySelector(".scheme input:checked").value,
  font: Number($("s-font").value),
  notify: $("s-notify").checked,
  after: Number($("s-after").value),
  save: state.settings.save,
  commands,
  hosts,
});

function closeSettings() {
  show("settings", false);
  if (current) return active().x.focus();
  drawHome();
  focusHome();
}

$("settings-open").onclick = () => openSettings();
$("settings-close").onclick = async () => {
  const shape = (s) => JSON.stringify([s.shell, s.dir, s.proxy.replace(/^http:\/\//, ""), s.theme, s.font, s.notify, s.after, s.commands.map((c) => [c.name, c.command, c.mode, c.dir || "", !!c.proxy]), s.hosts.map((h) => [h.name, h.address, h.port || 0, h.key || "", !!h.keep])]);
  if (shape(edited()) !== shape(state.settings) && (await ask(tr("放弃没有保存的改动？"), "", tr("放弃"), { danger: true })) === null) return;
  closeSettings();
};
$("settings-save").onclick = async () => {
  show("settings-error", false);
  try {
    state.settings = await call("settings", { settings: edited() });
    paint();
    for (const t of terms.values()) {
      t.x.options.fontSize = state.settings.font;
      t.fit();
    }
    closeSettings();
    toast(tr("已保存"));
  } catch (e) {
    $("settings-error").textContent = said(e);
    show("settings-error", true);
    $("settings").scrollTop = 0;
  }
};
