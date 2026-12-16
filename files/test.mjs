import assert from "node:assert/strict";
import { createRequire } from "node:module";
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
assert.equal(L.routeText("server"), "经服务器转发");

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
console.log("files logic ok");
