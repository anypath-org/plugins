import assert from "node:assert/strict";
import { createRequire } from "node:module";
import "../language.js";
const require = createRequire(import.meta.url);
const L = require("./logic.js");

assert.equal(L.formatSize(0), "0 B");
assert.equal(L.formatSize(1536), "1.5 KB");
assert.equal(L.formatSize(20 * 1024 * 1024), "20 MB");
assert.deepEqual(
  L.sortEntries(
    [
      { name: "b10.txt", size: 5 },
      { name: "照片", dir: true },
      { name: "b2.txt", size: 9 },
      { name: "a", dir: true },
    ],
    "name",
  ).map((e) => e.name),
  ["照片", "a", "b2.txt", "b10.txt"],
);
assert.deepEqual(
  L.sortEntries([{ name: "x", size: 1 }, { name: "y", size: 3 }, { name: "d", dir: true }], "size", true).map((e) => e.name),
  ["d", "y", "x"],
);
assert.deepEqual(L.crumbs("a/b"), [
  { name: "a", path: "a" },
  { name: "b", path: "a/b" },
]);
assert.equal(L.servicePath("文档", "a/b.txt", "upload"), "v1/文档/a/b.txt?upload");
assert.equal(L.keepBoth("a.txt", new Set(["a (1).txt"])), "a (2).txt");
assert.equal(L.keepBoth("README", new Set()), "README (1)");
for (const bad of ["CON", "con.txt", "a:b", "x?", "尾.", "尾 ", "", "..", ".anypath-trash", "x.anypath-part", "a".repeat(256)])
  assert.equal(L.validName(bad), false, bad);
for (const good of ["a.txt", "照片 2025.jpg", ".hidden", "CONSOLE.txt"]) assert.equal(L.validName(good), true, good);
assert.equal(L.kind("a.JPG"), "image");
assert.equal(L.kind("a.md"), "text");
assert.equal(L.kind("a.mp4"), null);
// Audio and video go to the host player.
for (const name of ["a.MP4", "b.mkv", "c.mov", "d.webm", "e.mp3", "f.flac", "g.wav", "h.m4a"]) assert.equal(L.playable(name), true, name);
for (const name of ["a.txt", "b.jpg", "c.zip", "mp4", "d.mp4.part"]) assert.equal(L.playable(name), false, name);
assert.equal(L.routeText("server"), "经服务器转发");

// Short times relative to now; the full time stays available as a title.
const at = (y, m, d, h, min) => new Date(y, m - 1, d, h, min).getTime();
const now = at(2026, 12, 16, 22, 0);
assert.equal(L.shortTime(at(2026, 12, 16, 9, 5), now), "今天 09:05");
assert.equal(L.shortTime(at(2026, 12, 15, 18, 22), now), "昨天 18:22");
assert.equal(L.shortTime(at(2026, 12, 13, 16, 58), now), "12-13 16:58");
assert.equal(L.shortTime(at(2025, 4, 9, 23, 16), now), "2025-04-09");
assert.equal(L.shortTime(0, now), "");
// Filter by name, ignoring case and surrounding spaces.
const names = [{ name: "Report.PDF" }, { name: "照片", dir: true }, { name: "notes.txt" }];
assert.deepEqual(L.filterEntries(names, " report ").map((e) => e.name), ["Report.PDF"]);
assert.deepEqual(L.filterEntries(names, "照").map((e) => e.name), ["照片"]);
assert.equal(L.filterEntries(names, "").length, 3);
// 隐藏文件：以「.」开头的，以及 Windows 自动生成的 Thumbs.db、desktop.ini。
for (const n of [".DS_Store", ".env", ".git", "Thumbs.db", "thumbs.db", "desktop.ini", "Desktop.ini"]) assert.equal(L.hiddenName(n), true, n);
for (const n of ["说明.txt", "a.DS_Store", "Thumbs.db.bak", "desktop"]) assert.equal(L.hiddenName(n), false, n);
// A quiet refresh redraws only when something a row shows has changed.
assert.equal(L.sameEntries([{ name: "a", size: 1, modified: 5 }], [{ name: "a", size: 1, modified: 5 }]), true);
assert.equal(L.sameEntries([{ name: "a", size: 1, modified: 5 }], [{ name: "a", size: 2, modified: 5 }]), false);
assert.equal(L.sameEntries([{ name: "a" }], [{ name: "a" }, { name: "b" }]), false);
assert.equal(L.sameEntries([{ name: "a" }, { name: "b" }], [{ name: "b" }, { name: "a" }]), true);
assert.equal(L.iconOf({ name: "x", dir: true }), "dir");
assert.equal(L.iconOf({ name: "a.PNG" }), "image");
assert.equal(L.iconOf({ name: "a.mp4" }), "video");
assert.equal(L.iconOf({ name: "a.zip" }), "archive");
assert.equal(L.iconOf({ name: "setup.exe" }), "app");
assert.equal(L.iconOf({ name: "a.md" }), "text");
assert.equal(L.iconOf({ name: "unknown" }), "file");
// Up one folder; the share root has no parent.
assert.equal(L.parentPath("a/b/c"), "a/b");
assert.equal(L.parentPath("a"), "");

// Upload in parts, resume where the service says, retry failures.
const enc = (v) => new TextEncoder().encode(JSON.stringify(v)).buffer;
function fakeService({ exists = false, breakAt = -1 } = {}) {
  const s = { stored: 0, calls: [], exists };
  s.call = async (path, init) => {
    s.calls.push([init.method, path, init.headers]);
    const q = new URLSearchParams(path.split("?")[1]);
    if (q.has("upload")) return { status: 200, body: enc({ offset: s.stored }) };
    if (s.exists && init.headers["If-None-Match"] === "*") return { status: 412, body: enc({ error: "目标已存在" }) };
    const offset = Number(q.get("offset")),
      size = Number(q.get("size"));
    if (offset !== s.stored) return { status: 409, body: enc({ offset: s.stored }) };
    if (s.calls.length - 1 === breakAt) throw Error("network");
    s.stored = offset + init.body.size;
    return { status: s.stored === size ? 201 : 200, body: enc({ offset: s.stored, done: s.stored === size }) };
  };
  return s;
}
const file = new Blob([new Uint8Array(L.CHUNK * 2 + 10)]);
let s = fakeService();
const seen = [];
assert.equal(await L.uploadFile(s.call, { share: "文档", path: "a.bin", file, progress: (d) => seen.push(d) }), "done");
assert.deepEqual(seen, [0, L.CHUNK, L.CHUNK * 2, L.CHUNK * 2 + 10]);
assert.equal(s.calls.length, 3);
assert.equal(s.calls[0][2]["If-None-Match"], "*");
s = fakeService({ exists: true });
assert.equal(await L.uploadFile(s.call, { share: "文档", path: "a.bin", file }), "exists");
assert.equal(await L.uploadFile(s.call, { share: "文档", path: "a.bin", file, overwrite: true }), "done");
s = fakeService({ breakAt: 1 });
assert.equal(await L.uploadFile(s.call, { share: "文档", path: "a.bin", file }), "done");
// Resuming asks the service first.
s = fakeService();
s.stored = L.CHUNK;
assert.equal(await L.uploadFile(s.call, { share: "文档", path: "a.bin", file, resume: true }), "done");
assert.deepEqual(s.calls[0].slice(0, 2), ["GET", "v1/文档/a.bin?upload"]);
assert.equal(s.calls.length, 3);
// A drive writes the collected file in the background: ask until it is there.
{
  const answers = [
    { status: 200, offset: L.CHUNK },
    { status: 200, offset: L.CHUNK * 2 },
    { status: 202, offset: file.size, pending: true, written: 0 },
    { status: 202, offset: file.size, pending: true, written: 100 },
    { status: 201, done: true },
  ];
  const calls = [],
    shown = [];
  const call = async (path, init) => {
    calls.push(init.method);
    const { status, ...body } = answers.shift();
    return { status, body: enc(body) };
  };
  assert.equal(await L.uploadFile(call, { share: "盘", path: "a.bin", file, poll: 1, progress: (...a) => shown.push(a) }), "done");
  assert.deepEqual(calls, ["PUT", "PUT", "PUT", "GET", "GET"]);
  assert.deepEqual(shown.slice(-3), [[file.size, file.size, 0], [file.size, file.size, 100], [file.size, file.size]]);
  // The drive refuses: the reason is shown; resuming sends no data again.
  const refuse = async () => ({ status: 424, body: enc({ offset: file.size, error: "空间不足" }) });
  await assert.rejects(L.uploadFile(refuse, { share: "盘", path: "a.bin", file }), /空间不足/);
  const sent = [];
  const retry = async (path, init) => {
    if (init.method === "GET") return refuse();
    sent.push(init.body.size);
    return { status: 201, body: enc({ done: true }) };
  };
  assert.equal(await L.uploadFile(retry, { share: "盘", path: "a.bin", file, resume: true }), "done");
  assert.deepEqual(sent, [0]);
}
console.log("files logic ok");
