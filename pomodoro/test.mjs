// 番茄钟状态逻辑：node pomodoro/test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import "../language.js";
const require = createRequire(import.meta.url);
const L = require("./logic.js");
const { MINUTE } = L;
const T0 = new Date(2026, 11, 20, 9, 0, 0).getTime();
const A = { device: "devA", platform: "macos" };
const B = { device: "devB", platform: "windows" };
const P = { device: "devP", platform: "android" };
const today = L.day(T0);
const write = (s) => L.load(JSON.stringify(s));

// 默认状态与容错
const s0 = L.load("");
assert.deepEqual(s0.settings, L.SETTINGS);
assert.equal(s0.timer.status, "idle");
assert.deepEqual(L.load("{坏的"), s0);
assert.deepEqual(L.load(JSON.stringify({ v: 2 })), s0);
assert.equal(L.load(JSON.stringify({ v: 1, settings: { focus: 500 } })).settings.focus, 25);

// 开始专注，25 分钟后结束；自动开始关闭时停在等待短休
let s = write(L.apply(s0, "start", T0, A));
assert.equal(s.timer.status, "running");
assert.equal(s.timer.endsAt, T0 + 25 * MINUTE);
assert.equal(s.timer.by, "devA");
assert.equal(s.timer.byPlatform, "macos");
let v = L.view(s, T0 + 25 * MINUTE);
assert.equal(v.timer.status, "idle");
assert.equal(v.timer.phase, "short");
assert.equal(v.timer.round, 1);
assert.equal(v.done[today], 1, "显示时已计入");
assert.deepEqual(s.done, {}, "但尚未写入");

// 未写入的完成数在下一次写入时只记入一次
s = write(L.apply(s, "start", T0 + 30 * MINUTE, B));
assert.equal(s.done[today], 1);
assert.equal(s.timer.phase, "short");
assert.equal(s.timer.endsAt, T0 + 35 * MINUTE);
s = write(L.apply(s, "pause", T0 + 31 * MINUTE, A));
assert.equal(s.done[today], 1, "再次写入不重复计");

// 第 4 个专注之后是长休，长休后轮次归零
let c = s0;
let now = T0;
for (let i = 0; i < 4; i++) {
  c = write(L.apply(c, "start", now, A));
  now += 25 * MINUTE;
  c = write(L.apply(c, "start", now, A));
  assert.equal(c.timer.phase, i === 3 ? "long" : "short", "第 " + (i + 1) + " 个专注之后");
  now += (i === 3 ? 15 : 5) * MINUTE;
}
assert.equal(c.done[today], 4);
assert.equal(L.view(c, now).timer.phase, "focus");
assert.equal(L.view(c, now).timer.round, 0);

// 自动开始：按设置向后推算多个阶段，长休结束后停下
let auto = write({ ...s0, settings: { ...L.SETTINGS, auto: true } });
auto = write(L.apply(auto, "start", T0, A));
v = L.view(auto, T0 + 25 * MINUTE + 1000);
assert.equal(v.timer.status, "running");
assert.equal(v.timer.phase, "short");
assert.equal(v.timer.endsAt, T0 + 30 * MINUTE);
// 4 个专注、3 个短休、1 个长休 = 100+15+15 = 130 分钟
v = L.view(auto, T0 + 129 * MINUTE);
assert.equal(v.timer.phase, "long");
assert.equal(v.done[today], 4);
v = L.view(auto, T0 + 600 * MINUTE);
assert.equal(v.timer.status, "idle");
assert.equal(v.timer.phase, "focus");
assert.equal(v.done[today], 4, "无人时不一直循环");

// 暂停和继续保留剩余时间
s = write(L.apply(s0, "start", T0, A));
s = write(L.apply(s, "pause", T0 + 12.5 * MINUTE, A));
assert.equal(s.timer.status, "paused");
assert.equal(L.remaining(s.timer, T0 + 99 * MINUTE), 12.5 * MINUTE);
s = write(L.apply(s, "resume", T0 + 17.5 * MINUTE, B));
assert.equal(s.timer.endsAt, T0 + 30 * MINUTE);
assert.equal(L.remaining(s.timer, T0 + 17.5 * MINUTE), 12.5 * MINUTE);

// 跳过的专注不计数，进入短休等待；自动开始时直接开始
s = write(L.apply(s0, "start", T0, A));
s = write(L.apply(s, "skip", T0 + 3 * MINUTE, A));
assert.equal(s.timer.phase, "short");
assert.equal(s.timer.status, "idle");
assert.equal(s.timer.round, 0);
assert.deepEqual(s.done, {});
let sk = write(L.apply(auto, "skip", T0 + MINUTE, A));
assert.equal(sk.timer.status, "running");
assert.equal(sk.timer.endsAt, T0 + 6 * MINUTE);

// 重置回到第一个专注之前，不影响完成数
s = write(L.apply(c, "start", now, A));
s = write(L.apply(s, "reset", now + MINUTE, A));
assert.equal(s.timer.phase, "focus");
assert.equal(s.timer.round, 0);
assert.equal(s.timer.status, "idle");
assert.equal(s.done[today], 4);
assert.equal(L.apply(s, "reset", now + 2 * MINUTE, A), null);

// 本机时钟偏差 2 分钟：按服务器时间换算后显示一致
s = write(L.apply(s0, "start", T0, A));
const server = T0 + 10 * MINUTE;
const fast = { offset: -2 * MINUTE, local: server + 2 * MINUTE };
const right = { offset: 0, local: server };
assert.equal(
  L.remaining(s.timer, fast.local + fast.offset),
  L.remaining(s.timer, right.local + right.offset),
);

// 冲突重试：动作已经不成立就不写入；开始/暂停先落到具体操作
s = write(L.apply(s0, "start", T0, A));
assert.equal(L.resolve(s, "toggle", T0 + MINUTE), "pause");
const paused = write(L.apply(s, "pause", T0 + MINUTE, B));
assert.equal(L.apply(paused, "pause", T0 + MINUTE + 50, A), null, "对方已暂停");
assert.equal(L.apply(s, "start", T0 + MINUTE, A), null);
assert.equal(L.resolve(paused, "toggle", T0 + 2 * MINUTE), "resume");
assert.equal(L.resolve(s0, "toggle", T0), "start");
assert.equal(L.resolve(s, "toggle", T0 + 26 * MINUTE), "start", "到点后等待下一阶段");

// done 只保留 365 天
const old = write({
  ...s0,
  done: { "2025-01-01": 3, [L.day(T0 - 364 * 24 * 60 * MINUTE)]: 2, [today]: 1 },
});
const pruned = write(L.apply(old, "start", T0, A));
assert.equal(pruned.done["2025-01-01"], undefined);
assert.equal(pruned.done[L.day(T0 - 364 * 24 * 60 * MINUTE)], 2);
assert.equal(pruned.done[today], 1);

// 提醒只在最后操作的设备预约
s = write(L.apply(s0, "start", T0, A));
assert.deepEqual(L.reminders(s, T0, "devB"), []);
assert.deepEqual(L.reminders(s, T0, "devA"), [
  { id: "end-0", at: T0 + 25 * MINUTE, title: "专注结束", body: "休息 5 分钟" },
]);
assert.deepEqual(L.reminders(paused, T0 + 2 * MINUTE, "devB"), [], "暂停时不预约");
// 换设备操作后提醒归新设备
const moved = write(L.apply(paused, "resume", T0 + 3 * MINUTE, A));
assert.equal(L.reminders(moved, T0 + 3 * MINUTE, "devA").length, 1);
assert.deepEqual(L.reminders(moved, T0 + 3 * MINUTE, "devB"), []);
// 自动开始：之后的阶段一起预约，最多 16 个且都在 24 小时内
const r = L.reminders(auto, T0, "devA");
assert.equal(r.length, 8, "一个循环：4 专注 + 3 短休 + 1 长休");
assert.equal(r[0].body, "休息 5 分钟，已自动开始");
assert.equal(r.at(-1).title, "长休结束");
assert.equal(r.at(-1).body, "专注 25 分钟");
let longAuto = write({
  ...s0,
  settings: { focus: 120, short: 120, long: 120, every: 8, auto: true },
});
longAuto = write(L.apply(longAuto, "start", T0, A));
const lr = L.reminders(longAuto, T0, "devA");
assert.ok(lr.length <= 16);
assert.ok(lr.every((x) => x.at <= T0 + 24 * 60 * MINUTE));
assert.equal(lr.length, 12);
// Android 上的操作：显示不会提醒
const fromPhone = write(L.apply(s0, "start", T0, P));
assert.equal(L.reminderPlace(fromPhone.timer), "不会提醒");
assert.equal(L.reminderPlace(s.timer), "将在 macOS 上提醒");

// 设置：范围校验，轮次不超过新的长休间隔
let st = write(L.apply(c, "settings", now, A, { focus: 50, short: 10, long: 20, every: 2, auto: true }));
assert.deepEqual(st.settings, { focus: 50, short: 10, long: 20, every: 2, auto: true });
st = write(L.apply(st, "settings", now, A, { focus: 0, short: 121, long: 20, every: 9, auto: "yes" }));
assert.deepEqual(st.settings, { ...L.SETTINGS, long: 20 }, "不合法的项回到默认");

// 结果通知与统计
s = write(L.apply(s0, "start", T0, A));
assert.deepEqual(L.outcome("start", s, T0), { title: "开始专注", body: "25 分钟" });
s = write(L.apply(s, "pause", T0 + 12.5 * MINUTE, A));
assert.deepEqual(L.outcome("pause", s, T0), { title: "已暂停专注", body: "剩余 12:30" });
const week = L.recent({ [today]: 5, [L.day(T0 - 2 * 24 * 60 * MINUTE)]: 2 }, T0);
assert.equal(week.length, 7);
assert.deepEqual(week.at(-1), { day: today, count: 5 });
assert.equal(week[4].count, 2);
assert.equal(L.clock(61000), "01:01");
assert.equal(L.clock(500), "00:01");

console.log("pomodoro logic ok");
