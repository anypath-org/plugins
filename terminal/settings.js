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
  $("s-font").value = s.font;
  $("s-proxy").value = s.proxy.replace(/^http:\/\//, "");
  $("s-proxy-hint").textContent =
    (state.hostProxy ? `不填时用 AnyPath 的代理 ${state.hostProxy.replace(/^http:\/\//, "")}。` : "") +
    "只对「走代理」打开的终端生效，设置 HTTP_PROXY 等变量。" +
    (state.shells.some((x) => x.id.startsWith("wsl:")) ? "WSL 默认访问不到 Windows 上的 127.0.0.1，要开启镜像网络模式或填写局域网地址。" : "");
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

const modes = { run: "在当前终端运行", type: "只填入", tab: "在新标签运行" };
function drawCommands() {
  show("no-commands", !commands.length);
  $("command-list").replaceChildren(
    ...commands.map((c, i) => {
      const name = c.name || c.command;
      const up = button("↑", () => (commands.splice(i - 1, 0, ...commands.splice(i, 1)), drawCommands()), "quiet", "上移 · " + name);
      up.disabled = !i;
      return el(
        "li",
        {},
        el(
          "div",
          { className: "name" },
          el("strong", { textContent: name }),
          c.name ? el("code", { textContent: c.command }) : null,
          el("small", { textContent: [modes[c.mode], c.dir, c.proxy ? "走代理" : ""].filter(Boolean).join(" · ") }),
        ),
        up,
        button("修改", () => editCommand(i), "", "修改 · " + name),
        button("删除", () => (commands.splice(i, 1), drawCommands()), "", "删除 · " + name),
      );
    }),
  );
}

let editing = -1;
function editCommand(i) {
  editing = i;
  const c = commands[i] || { name: "", command: "", mode: "run" };
  $("command-title").textContent = i < 0 ? "添加命令" : "修改命令";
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
      const up = button("↑", () => (hosts.splice(i - 1, 0, ...hosts.splice(i, 1)), drawHosts()), "quiet", "上移 · " + name);
      up.disabled = !i;
      return el(
        "li",
        {},
        el(
          "div",
          { className: "name" },
          el("strong", { textContent: name }),
          h.name ? el("code", { textContent: h.address }) : null,
          el("small", { textContent: [h.port && "端口 " + h.port, h.key, h.keep && "保持会话"].filter(Boolean).join(" · ") }),
        ),
        up,
        button("修改", () => editHost("确定", (n) => ((hosts[i] = n), drawHosts()), h), "", "修改 · " + name),
        button("删除", () => (hosts.splice(i, 1), drawHosts()), "", "删除 · " + name),
      );
    }),
  );
}

// done 可以抛出错误，显示在对话框里。
function editHost(yes, done, h = {}) {
  $("host-title").textContent = h.address ? "修改服务器" : "添加服务器";
  for (const k of ["address", "name", "port", "key"]) $("h-" + k).value = h[k] || "";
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
      await done({ id: h.id || "", name: $("h-name").value.trim(), address, port: Number($("h-port").value) || 0, key: $("h-key").value.trim(), keep: $("h-keep").checked });
      $("host").close();
    } catch (e) {
      $("host-error").textContent = e.message;
      show("host-error", true);
    }
    $("h-save").disabled = false;
  };
  $("host").showModal();
}
$("h-cancel").onclick = () => $("host").close();
$("host").onkeydown = (e) => e.key === "Enter" && !e.isComposing && e.target.tagName === "INPUT" && $("h-save").click();
$("host-add").onclick = () => editHost("确定", (h) => (hosts.push(h), drawHosts()));

// 从菜单添加：立即保存并连接。
const addHost = () =>
  editHost("保存并连接", async (h) => {
    state.settings = await call("settings", { settings: { ...state.settings, hosts: [...state.settings.hosts, h] } });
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
  font: Number($("s-font").value),
  notify: $("s-notify").checked,
  after: Number($("s-after").value),
  commands,
  hosts,
});

function closeSettings() {
  show("settings", false);
  active()?.x.focus();
}

$("settings-open").onclick = () => openSettings();
$("settings-close").onclick = async () => {
  const shape = (s) => JSON.stringify([s.shell, s.dir, s.proxy.replace(/^http:\/\//, ""), s.font, s.notify, s.after, s.commands.map((c) => [c.name, c.command, c.mode, c.dir || "", !!c.proxy]), s.hosts.map((h) => [h.name, h.address, h.port || 0, h.key || "", !!h.keep])]);
  if (shape(edited()) !== shape(state.settings) && (await ask("放弃没有保存的改动？", "", "放弃", { danger: true })) === null) return;
  closeSettings();
};
$("settings-save").onclick = async () => {
  show("settings-error", false);
  try {
    state.settings = await call("settings", { settings: edited() });
    for (const t of terms.values()) {
      t.x.options.fontSize = state.settings.font;
      t.fit();
    }
    closeSettings();
    toast("已保存");
  } catch (e) {
    $("settings-error").textContent = e.message;
    show("settings-error", true);
    $("settings").scrollTop = 0;
  }
};
