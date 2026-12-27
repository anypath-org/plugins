// 同步数据的合并和压缩。运行：node rss/test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import "../language.js";
const { load, save, write, apply, isRead, keyOf, dayOf, writeOpml, LIMIT } = createRequire(import.meta.url)("./logic.js");

const url = (n) => `https://site${n}.example/feed.xml`;
const id = (n) => n.toString(36).padStart(7, "0");
const T = Date.UTC(2026, 11, 1);
const again = (doc) => load(save(doc));

let doc = load("");
apply(doc, ["add", url(1), "一", "组", T]);
apply(doc, ["add", url(1), "重复", "", 0]);
apply(doc, ["add", url(2), "", "", T]);
assert.equal(doc.feeds.length, 2);
const [a] = doc.feeds;
assert.match(a.key, /^[0-9a-z]{7}$/);
assert.equal(new Set(Array.from({ length: 5000 }, (_, i) => keyOf(url(i)))).size, 5000);

// 已读、未读、全部已读
const item = (n, time) => ({ id: id(n), time });
const old = item(1, T - 1000),
  fresh = item(2, T + 1000),
  later = item(3, T + 5 * 86400000);
const read = (d, i) => isRead(d, a.key, i);
assert.deepEqual([old, fresh, later].map((i) => read(doc, i)), [true, false, false]);
apply(doc, ["read", a.key, [[fresh.id, fresh.time], [old.id, old.time]]]);
apply(doc, ["unread", a.key, old.id, old.time]);
doc = again(doc);
assert.deepEqual([old, fresh, later].map((i) => read(doc, i)), [false, true, false]);
assert.equal(doc.read.get(a.key).ids.size, 1);
apply(doc, ["read", a.key, [[old.id, old.time]]]);
apply(doc, ["unread", a.key, fresh.id, fresh.time]);
assert.deepEqual([old, fresh].map((i) => read(doc, i)), [true, false]);
apply(doc, ["all", a.key, later.time, [id(9)]]);
doc = again(doc);
assert.deepEqual([old, fresh, later].map((i) => read(doc, i)), [true, true, true]);
assert.equal(read(doc, item(9, later.time + 86400000)), true); // 没有日期的，在另一台电脑上时间较晚
assert.equal(read(doc, item(10, later.time + 1)), false);
assert.deepEqual([doc.feeds[0].title, doc.feeds[0].group, doc.feeds[1].title], ["一", "组", ""]);

// 两台设备各改各的，重做后都在
const start = save(doc);
const mine = [["read", a.key, [[id(20), T + 9e8]]], ["star", { key: a.key, id: id(20), title: "收", link: "https://x.example/1", feed: "一", url: url(1), time: T }]];
const theirs = [["read", a.key, [[id(21), T + 9e8]]], ["add", url(3), "三", "", T], ["remove", url(2)]];
const server = load(start);
for (const op of theirs) apply(server, op);
const merged = load(save(server));
for (const op of mine) apply(merged, op);
const both = again(merged);
assert.ok(read(both, item(20, T + 9e8)) && read(both, item(21, T + 9e8)));
assert.deepEqual(both.feeds.map((f) => f.url), [url(1), url(3)]);
assert.deepEqual(both.stars[0], { key: a.key, id: id(20), title: "收", link: "https://x.example/1", feed: "一", url: url(1), time: T });
apply(both, ["star", both.stars[0]]);
assert.equal(both.stars.length, 1);
apply(both, ["unstar", a.key, id(20)]);
assert.equal(both.stars.length, 0);
apply(both, ["nope"]);
apply(both, ["read", "zzzzzzz", [[id(1), 1]]]); // 已经取消的订阅

// 放不下时舍去最早的：新读过的还记得，没读过的旧文章算已读
const big = load("");
for (let f = 0; f < 200; f++) apply(big, ["add", url(f), "名称".repeat(10), "分组", T]);
for (let day = 0; day < 60; day++) for (let f = 0; f < 200; f++) apply(big, ["read", big.feeds[f].key, [[id(day * 1000 + f), T + day * 86400000 + 1]]]);
for (let i = 0; i < 100; i++) apply(big, ["star", { key: big.feeds[i].key, id: id(i), title: "标题".repeat(30), link: "https://x.example/" + i, feed: "f", url: url(i), time: T }]);
const text = save(big);
assert.ok(text.length <= LIMIT, String(text.length));
const small = load(text);
assert.equal(small.feeds.length, 200);
assert.equal(small.stars.length, 100);
const key = small.feeds[5].key;
for (let day = 0; day < 60; day++) assert.ok(isRead(small, key, item(day * 1000 + 5, T + day * 86400000 + 1)), "忘了第 " + day + " 天读过的");
assert.ok(small.floor > dayOf(T) && small.floor < dayOf(T + 59 * 86400000));
assert.equal(isRead(small, key, item(7, T + 59 * 86400000 + 5)), false);
assert.equal(save(load(text)), text);
assert.throws(() => apply(big, ["add", url(999), "", "", T]), /最多 200 个/);
assert.throws(() => apply(big, ["star", { key, id: id(999), title: "", feed: "" }]), /最多收藏 100 篇/);
const huge = load("");
for (let f = 0; f < 200; f++) apply(huge, ["add", "https://x.example/" + "a".repeat(400) + f, "", "", T]);
assert.throws(() => save(huge), /放不下/);

// 坏内容不影响打开
for (const bad of ["", "null", "[]", "{", '{"f":[{"u":"javascript:1"},null,{"u":5}],"r":[],"s":[{"i":"x"},null]}', '{"f":{},"r":{"a":1},"s":3,"o":"x"}']) assert.deepEqual(write(load(bad)), '{"v":1,"f":[],"r":{},"s":[]}');
assert.match(writeOpml(doc.feeds, (f) => f.title || "<&\">"), /<outline text="组" title="组">\n      <outline type="rss" text="一"/);
console.log("通过");
