// 番茄钟界面与后台实例。同一份文档：页面实例显示计时，后台实例（电脑上，
// ready 的 background 为真）处理快捷键并在本机是最后操作的设备时预约提醒。
const $ = (id) => document.getElementById(id);
let info = {};
let doc = null; // 最近读到的 { value, revision }
let state = initial();
let offset = 0; // 服务器时间 - 本机时间
let offline = false;
let unsupported = "";
let busy = false;
const serverNow = () => Date.now() + offset;

function take(d) {
  if (Number.isFinite(d.time) && !d.offline) offset = d.time - Date.now();
  offline = !!d.offline;
  doc = { value: d.value, revision: d.revision };
  state = load(d.value);
}

async function read() {
  try {
    take(await anypath.sync.get());
    unsupported = "";
  } catch (e) {
    unsupported = said(e) || tr("无法读取计时");
  }
}

// 读取最新状态 → 推进 → 执行 → 按读到的版本写入；冲突时用返回的新状态重来。
// 操作已经不成立（比如对方已暂停）就不写入。
async function act(action, settings) {
  let d = await anypath.sync.get();
  if (d.offline) {
    take(d);
    throw Error(tr("无法连接空间，计时未改变"));
  }
  let concrete;
  for (let i = 0; i < 4; i++) {
    take(d);
    const now = serverNow();
    concrete ??= resolve(state, action, now);
    const next = apply(state, concrete, now, who(), settings);
    if (!next) return { action: concrete, applied: false };
    const value = JSON.stringify(next);
    const r = await anypath.sync.set(value, doc.revision);
    if (r.ok) {
      take({ value, revision: r.revision, time: r.time });
      return { action: concrete, applied: true };
    }
    d = r;
  }
  throw Error(tr("多台设备同时操作，请重试"));
}
const who = () => ({ device: info.device || "", platform: info.platform || "web" });

// ---- 后台实例：快捷键与提醒 ----
let booked = [];
async function schedule() {
  const list = reminders(state, serverNow(), info.device);
  const keep = new Set(list.map((r) => r.id));
  for (const id of booked) if (!keep.has(id)) await anypath.notify.cancel(id).catch(() => {});
  booked = [];
  for (const r of list)
    try {
      await anypath.notify({ id: r.id, at: r.at - offset, title: r.title, body: r.body });
      booked.push(r.id);
    } catch {
      /* 系统不允许通知时没有提醒，界面照常。 */
    }
}
function runBackground() {
  anypath.sync.onChange((d) => {
    take(d);
    void schedule();
  });
  anypath.onHotkey(async (action) => {
    try {
      const r = await act(action);
      const shown = view(state, serverNow());
      const n = r.applied ? outcome(r.action, shown, serverNow()) : { title: tr("番茄钟"), body: tr("计时没有变化") };
      await anypath.notify({ title: n.title, body: n.body });
      await schedule();
    } catch (e) {
      await anypath.notify({ title: tr("番茄钟"), body: said(e) || tr("操作失败") }).catch(() => {});
    }
  });
  void read().then(schedule);
}

// ---- 页面实例 ----
const CIRCLE = 2 * Math.PI * 54;
function paint(theme) {
  document.documentElement.dataset.theme = theme;
}
function render() {
  const now = serverNow();
  const v = view(state, now);
  const t = v.timer;
  const s = v.settings;
  const left = t.status === "idle" ? s[t.phase] * MINUTE : remaining(t, now);
  $("phase").textContent = PHASES[t.phase];
  $("time").textContent = clock(left);
  $("state").textContent =
    t.status === "running"
      ? tr("计时中")
      : t.status === "paused"
        ? tr("已暂停")
        : t.phase === "focus"
          ? tr("等待开始")
          : tr("专注已完成");
  document.body.dataset.phase = t.phase;
  document.body.dataset.status = t.status;
  const total = s[t.phase] * MINUTE;
  $("arc").style.strokeDasharray = CIRCLE;
  $("arc").style.strokeDashoffset = CIRCLE * (1 - Math.min(1, left / total));
  $("round").textContent =
    t.phase === "focus"
      ? tr("第 {0} / {1} 个专注", (t.round + 1), s.every)
      : t.phase === "long"
        ? tr("长休 · 已完成 {0} 个专注", s.every)
        : tr("短休 · 已完成 {0} / {1} 个专注", t.round, s.every);
  $("main").textContent =
    t.status === "running" ? tr("暂停") : t.status === "paused" ? tr("继续") : STARTS[t.phase];
  $("where").textContent = t.status === "running" ? reminderPlace(t) : "";
  const blocked = busy || offline || !!unsupported;
  for (const id of ["main", "skip", "reset", "save"]) $(id).disabled = blocked;
  const banner = $("banner");
  banner.hidden = !(offline || unsupported);
  banner.textContent = unsupported
    ? unsupported
    : offline
      ? tr("离线 · 显示上次同步的计时，无法连接空间，暂时不能操作")
      : "";
  $("today").textContent = v.done[day(Date.now())] || 0;
  const week = recent(v.done, Date.now());
  const most = Math.max(1, ...week.map((d) => d.count));
  const bars = $("week");
  if (bars.childElementCount !== week.length) {
    bars.replaceChildren(
      ...week.map(() => {
        const col = document.createElement("div");
        col.className = "bar";
        col.innerHTML = '<span class="n"></span><i></i><span class="d"></span>';
        return col;
      }),
    );
  }
  week.forEach((d, i) => {
    const col = bars.children[i];
    col.querySelector(".n").textContent = d.count || "";
    col.querySelector("i").style.height = (d.count / most) * 100 + "%";
    col.querySelector(".d").textContent = i === week.length - 1 ? tr("今天") : d.day.slice(8).replace(/^0/, "") + (LANG === "zh" ? "日" : "") /* 原文 */;
    col.title = tr("{0}：{1} 个", d.day, d.count);
  });
}
function fillSettings() {
  const s = state.settings;
  for (const k of ["focus", "short", "long", "every"]) $(k).value = s[k];
  $("auto").checked = s.auto;
}
async function run(action, settings) {
  if (busy) return;
  busy = true;
  $("hint").textContent = "";
  render();
  try {
    const r = await act(action, settings);
    if (!r.applied && action !== "settings") $("hint").textContent = tr("计时已被其他设备改变");
    return r;
  } catch (e) {
    $("hint").textContent = said(e) || tr("操作失败");
  } finally {
    busy = false;
    render();
  }
}
function runPage() {
  paint(anypath.theme);
  anypath.onTheme(paint);
  // 按钮做它显示的那件事：对方已经改变状态时不反转成相反的操作。
  $("main").onclick = () => run(resolve(state, "toggle", serverNow()));
  $("skip").onclick = () => run("skip");
  $("reset").onclick = () => run("reset");
  $("save").onclick = async () => {
    const num = (id) => Number($(id).value);
    const r = await run("settings", {
      focus: num("focus"),
      short: num("short"),
      long: num("long"),
      every: num("every"),
      auto: $("auto").checked,
    });
    if (r) {
      fillSettings();
      $("saved").textContent = r.applied ? tr("已保存") : tr("没有变化");
    }
  };
  anypath.sync.onChange((d) => {
    take(d);
    // 正在编辑的设置不被其他设备的修改打断。
    if (!document.querySelector(".settings").open) fillSettings();
    render();
  });
  void read().then(() => {
    fillSettings();
    render();
  });
  setInterval(render, 250);
  render();
}

anypath.ready.then((i) => {
  info = i || {};
  if (info.background) runBackground();
  else runPage();
});
