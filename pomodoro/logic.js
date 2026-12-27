// 番茄钟的状态与操作，纯函数，便于在 Node 中测试。需求见主仓库
// openspec/changes/pomodoro-plugin（pomodoro-plugin 规范与设计）。
//
// 同步数据是一份 JSON。计时中只记结束时间 endsAt（服务器时间），暂停只记剩余
// 毫秒 remaining；各端按服务器时间各自计算，计时期间不写数据。阶段到点后的推进
// 由 derive 算出，下一次写入时一并保存，所以完成数只记一次。

const MINUTE = 60000;
const DAY_KEEP = 365;
const SETTINGS = { focus: 25, short: 5, long: 15, every: 4, auto: false };
const STARTS = { focus: tr("开始专注"), short: tr("开始短休"), long: tr("开始长休") };
const PHASES = { focus: tr("专注"), short: tr("短休"), long: tr("长休") };
const MAX_REMINDERS = 16;
const HORIZON = 24 * 60 * MINUTE;

const int = (v, min, max, fallback) =>
  Number.isInteger(v) && v >= min && v <= max ? v : fallback;

function cleanSettings(s) {
  const o = s && typeof s === "object" ? s : {};
  return {
    focus: int(o.focus, 1, 120, SETTINGS.focus),
    short: int(o.short, 1, 120, SETTINGS.short),
    long: int(o.long, 1, 120, SETTINGS.long),
    every: int(o.every, 2, 8, SETTINGS.every),
    auto: o.auto === true,
  };
}

function initial() {
  return {
    v: 1,
    settings: { ...SETTINGS },
    timer: idle("focus", 0),
    done: {},
  };
}
function idle(phase, round, by = "", byPlatform = "") {
  return { status: "idle", phase, round, endsAt: 0, remaining: 0, by, byPlatform };
}

// 读取同步数据；内容缺失或不合法时回到默认状态，不抛错。
function load(text) {
  let raw;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object" || raw.v !== 1) return initial();
  const settings = cleanSettings(raw.settings);
  const t = raw.timer && typeof raw.timer === "object" ? raw.timer : {};
  const phase = PHASES[t.phase] ? t.phase : "focus";
  const status = ["idle", "running", "paused"].includes(t.status) ? t.status : "idle";
  const timer = {
    status,
    phase,
    round: int(t.round, 0, 7, 0),
    endsAt: Number.isFinite(t.endsAt) ? t.endsAt : 0,
    remaining: Number.isFinite(t.remaining) && t.remaining > 0 ? t.remaining : 0,
    by: typeof t.by === "string" ? t.by.slice(0, 64) : "",
    byPlatform: typeof t.byPlatform === "string" ? t.byPlatform.slice(0, 16) : "",
  };
  if (status === "running" && !timer.endsAt) timer.status = "idle";
  if (status === "paused" && !timer.remaining) timer.status = "idle";
  const done = {};
  if (raw.done && typeof raw.done === "object")
    for (const [k, n] of Object.entries(raw.done))
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && Number.isInteger(n) && n > 0) done[k] = n;
  return { v: 1, settings, timer, done };
}

const duration = (settings, phase) => settings[phase] * MINUTE;

// 当前阶段结束后的下一阶段。完成的专注推进轮次；跳过的专注不算。
function after(settings, phase, round, completed) {
  if (phase === "focus") {
    const r = completed ? round + 1 : round;
    return r >= settings.every ? { phase: "long", round: r } : { phase: "short", round: r };
  }
  return { phase: "focus", round: phase === "long" ? 0 : round };
}

// 按服务器时间 now 推进计时：到点的阶段依次结束。自动开始关闭时停在等待下一
// 阶段；开启时接着计时，长休结束后停下，免得无人时一直循环。返回推进后的计时
// 和其间完成的专注（结束时间）。
function derive(state, now) {
  let t = state.timer;
  const completed = [];
  const s = state.settings;
  while (t.status === "running" && t.endsAt <= now) {
    if (t.phase === "focus") completed.push(t.endsAt);
    const next = after(s, t.phase, t.round, true);
    if (s.auto && t.phase !== "long")
      t = { ...t, ...next, endsAt: t.endsAt + duration(s, next.phase) };
    else t = idle(next.phase, next.round, t.by, t.byPlatform);
  }
  return { timer: t, completed };
}

// 设备本地日期。
function day(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}
function prune(done, now) {
  const oldest = day(now - (DAY_KEEP - 1) * 24 * 60 * MINUTE);
  const out = {};
  for (const [k, n] of Object.entries(done)) if (k >= oldest) out[k] = n;
  return out;
}

// 当前显示用的状态：推进后的计时，完成数含尚未写入的部分。
function view(state, now) {
  const { timer, completed } = derive(state, now);
  const done = { ...state.done };
  for (const at of completed) done[day(at)] = (done[day(at)] || 0) + 1;
  return { ...state, timer, done };
}

function remaining(timer, now) {
  if (timer.status === "running") return Math.max(0, timer.endsAt - now);
  if (timer.status === "paused") return timer.remaining;
  return 0;
}

// 「开始/暂停」按当前状态落到具体操作。
function resolve(state, action, now) {
  if (action !== "toggle") return action;
  const t = derive(state, now).timer;
  return t.status === "idle" ? "start" : t.status === "running" ? "pause" : "resume";
}

// 在 now 时对状态执行操作，返回要写入的新状态；操作不成立时返回 null。
// who: { device, platform }。写入时一并记入到点完成的专注并清理过期记录。
function apply(state, action, now, who, settings) {
  const base = view(state, now);
  const t = base.timer;
  const s = base.settings;
  const mark = (timer) => ({ ...timer, by: who.device, byPlatform: who.platform });
  let timer;
  let nextSettings = s;
  switch (action) {
    case "start":
      if (t.status !== "idle") return null;
      timer = { ...t, status: "running", endsAt: now + duration(s, t.phase), remaining: 0 };
      break;
    case "pause":
      if (t.status !== "running") return null;
      timer = { ...t, status: "paused", remaining: Math.max(1000, t.endsAt - now), endsAt: 0 };
      break;
    case "resume":
      if (t.status !== "paused") return null;
      timer = { ...t, status: "running", endsAt: now + t.remaining, remaining: 0 };
      break;
    case "skip": {
      const next = after(s, t.phase, t.round, false);
      timer = s.auto
        ? { ...t, ...next, status: "running", endsAt: now + duration(s, next.phase), remaining: 0 }
        : idle(next.phase, next.round);
      break;
    }
    case "reset":
      if (t.status === "idle" && t.phase === "focus" && t.round === 0) return null;
      timer = idle("focus", 0);
      break;
    case "settings":
      nextSettings = cleanSettings(settings);
      if (JSON.stringify(nextSettings) === JSON.stringify(s)) return null;
      timer = t;
      if (t.round >= nextSettings.every) timer = { ...t, round: nextSettings.every - 1 };
      break;
    default:
      return null;
  }
  return { v: 1, settings: nextSettings, timer: mark(timer), done: prune(base.done, now) };
}

// 本机要预约的提醒：只有最后操作的设备、计时中时预约。自动开始时连同之后的
// 阶段，最多 16 个且都在 24 小时内。at 为服务器时间。
function reminders(state, now, device) {
  const t = state.timer;
  if (t.status !== "running" || !device || t.by !== device) return [];
  const s = state.settings;
  const out = [];
  let cur = t;
  while (out.length < MAX_REMINDERS && cur.endsAt <= now + HORIZON) {
    const next = after(s, cur.phase, cur.round, true);
    const auto = s.auto && cur.phase !== "long";
    if (cur.endsAt > now)
      out.push({
        id: "end-" + out.length,
        at: cur.endsAt,
        title: tr("{0}结束", PHASES[cur.phase]),
        body: (cur.phase === "focus" ? tr("休息 {0} 分钟", s[next.phase]) : tr("专注 {0} 分钟", s[next.phase])) + (auto ? tr("，已自动开始") : ""),
      });
    if (!auto) break;
    cur = { ...cur, ...next, endsAt: cur.endsAt + duration(s, next.phase) };
  }
  return out;
}

function clock(ms) {
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
}

// 快捷键操作后的结果通知。
function outcome(action, state, now) {
  const t = state.timer;
  const s = state.settings;
  const name = PHASES[t.phase];
  switch (action) {
    case "start":
      return { title: tr("开始{0}", name), body: tr("{0} 分钟", s[t.phase]) };
    case "pause":
      return { title: tr("已暂停{0}", name), body: tr("剩余 {0}", clock(remaining(t, now))) };
    case "resume":
      return { title: tr("继续{0}", name), body: tr("剩余 {0}", clock(remaining(t, now))) };
    case "skip":
      return {
        title: tr("已跳过"),
        body: t.status === "running" ? tr("开始{0} {1} 分钟", name, s[t.phase]) : tr("接下来{0} {1} 分钟", name, s[t.phase]),
      };
    default:
      return { title: tr("番茄钟"), body: "" };
  }
}

// 最近 n 天的完成数，最早的在前。
function recent(done, now, n = 7) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const k = day(now - i * 24 * 60 * MINUTE);
    out.push({ day: k, count: done[k] || 0 });
  }
  return out;
}

const PLATFORMS = { windows: "Windows", macos: "macOS", linux: "Linux" };
// 计时中提醒出现在哪里。
function reminderPlace(timer) {
  const name = PLATFORMS[timer.byPlatform];
  return name ? tr("将在 {0} 上提醒", name) : tr("不会提醒");
}

if (typeof module !== "undefined")
  module.exports = {
    SETTINGS,
    PHASES,
    MINUTE,
    initial,
    load,
    derive,
    view,
    apply,
    resolve,
    remaining,
    reminders,
    outcome,
    recent,
    reminderPlace,
    clock,
    day,
    cleanSettings,
  };
