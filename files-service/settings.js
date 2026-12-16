// Settings view of the file service. It runs in the AnyPath host and talks
// only to this machine's plugin program through anypath.local.
const $ = (id) => document.getElementById(id);
// The message floats at the bottom of the window and leaves by itself.
let fading;
function say(text) {
  $("status").textContent = text;
  clearTimeout(fading);
  if (text && !text.startsWith("文件服务未运行")) fading = setTimeout(() => ($("status").textContent = ""), 6000);
}
let shares = [];

async function local(path, init) {
  const r = await anypath.local(path, init);
  const body = r.body ? JSON.parse(r.body) : null;
  if (r.status >= 400) throw Error((body && body.error) || "操作失败");
  return body;
}
const json = (method, value) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

function button(text, label, onclick) {
  const b = document.createElement("button");
  b.textContent = text;
  b.setAttribute("aria-label", label);
  b.onclick = onclick;
  return b;
}

async function save(next, done) {
  try {
    shares = await local("shares", json("PUT", next));
    render();
    say(done);
  } catch (e) {
    say(e.message);
  }
}

function render() {
  const list = $("shares");
  list.replaceChildren();
  $("empty").hidden = shares.length > 0;
  for (const s of shares) {
    const li = document.createElement("li");
    const name = document.createElement("b");
    name.textContent = s.name;
    const path = document.createElement("span");
    path.textContent = s.path;
    const mode = document.createElement("select");
    mode.setAttribute("aria-label", "共享方式 · " + s.name);
    for (const [v, t] of [["ro", "只读"], ["rw", "读写"]]) {
      const o = new Option(t, v, false, s.mode === v);
      mode.append(o);
    }
    mode.onchange = () =>
      save(
        shares.map((x) => (x === s ? { ...s, mode: mode.value } : x)),
        mode.value === "rw" ? "已改为读写" : "已改为只读",
      );
    li.append(
      name,
      path,
      mode,
      button("停止共享", "停止共享 · " + s.name, () =>
        save(shares.filter((x) => x !== s), "已停止共享，文件夹中的文件不受影响"),
      ),
    );
    list.append(li);
  }
}

async function trash() {
  const items = await local("trash", { method: "GET" });
  const list = $("trash");
  list.replaceChildren();
  $("clean").hidden = items.length > 0;
  for (const it of items) {
    const li = document.createElement("li");
    const name = document.createElement("b");
    name.textContent = it.share + "/" + it.path;
    const when = document.createElement("small");
    when.textContent = "删除于 " + new Date(it.deleted).toLocaleString();
    li.append(
      name,
      when,
      button("还原", "还原 · " + it.path, async () => {
        try {
          await local("trash/restore", json("POST", { id: it.id }));
          say("已还原 " + it.path);
          await trash();
        } catch (e) {
          say(e.message);
        }
      }),
    );
    list.append(li);
  }
}

$("pick").onclick = async () => {
  try {
    const dir = await anypath.pickDirectory();
    if (!dir) return;
    $("path").value = dir;
    if (!$("name").value)
      $("name").value = dir.split(/[\\/]/).filter(Boolean).pop() || "";
  } catch (e) {
    say(e.message);
  }
};
// The host frame is sandboxed without allow-forms: Chromium (WebView2 on
// Windows) never submits the form there, so adding must not wait for submit.
function add() {
  const name = $("name").value.trim(),
    path = $("path").value.trim();
  if (!path) return say("请先选择或填写文件夹");
  if (!name) return say("请填写共享名称");
  const next = [...shares, { name, path, mode: $("mode").value }];
  save(next, "已共享").then(() => {
    if (shares.length === next.length) $("add").reset();
  });
}
$("save").onclick = add;
$("add").onsubmit = (e) => e.preventDefault();
for (const id of ["path", "name"])
  $(id).onkeydown = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    add();
  };

anypath.ready.then(async () => {
  try {
    shares = await local("shares", { method: "GET" });
    render();
    await trash();
  } catch (e) {
    say("文件服务未运行：" + e.message);
  }
});
