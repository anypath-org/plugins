// 路径、排序、上传分块等，不碰界面，供浏览器和 Node 测试共用。
const CHUNK = 8 * 1024 * 1024;
const PREVIEW_LIMIT = 32 * 1024 * 1024;

function formatSize(n) {
  if (!(n >= 0)) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (i ? n.toFixed(n < 10 ? 1 : 0) : String(n)) + " " + units[i];
}

function formatTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 文件夹在前，再按所选列排序；名称按自然顺序比较。
function sortEntries(list, key = "name", desc = false) {
  const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  const by = {
    name: (a, b) => collator.compare(a.name, b.name),
    size: (a, b) => (a.size || 0) - (b.size || 0) || collator.compare(a.name, b.name),
    modified: (a, b) => (a.modified || 0) - (b.modified || 0) || collator.compare(a.name, b.name),
  }[key];
  return list.slice().sort((a, b) => {
    if (!!a.dir !== !!b.dir) return a.dir ? -1 : 1;
    const n = by(a, b);
    return desc ? -n : n;
  });
}

const joinPath = (dir, name) => (dir ? dir + "/" + name : name);

// 面包屑：[{name, path}]，path 为共享内路径。
function crumbs(path) {
  const parts = path ? path.split("/") : [];
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }));
}

// 服务路径，如 v1/文档/a/b.txt?upload。
function servicePath(share, path, query) {
  return "v1/" + share + "/" + (path || "") + (query ? "?" + query : "");
}

// 「保留两者」的新名称：a.txt → a (1).txt，避开已有名称。
function keepBoth(name, taken) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; ; i++) {
    const next = `${stem} (${i})${ext}`;
    if (!taken.has(next)) return next;
  }
}

// 三个系统都能用的文件名，与文件服务的规则一致。
function validName(name) {
  if (!name || name === "." || name === ".." || new TextEncoder().encode(name).length > 255) return false;
  if (/[\x00-\x1f\x7f\\/:*?"<>|]/.test(name) || /[. ]$/.test(name)) return false;
  const base = name.split(".")[0].replace(/ +$/, "").toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) return false;
  return name !== ".anypath-trash" && !name.endsWith(".anypath-part");
}

function kind(name) {
  if (/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name)) return "image";
  if (/\.(txt|md|markdown|json|log|csv|tsv|ini|conf|ya?ml|toml|xml|html?|css|js|ts|py|go|rs|sh|srt)$/i.test(name)) return "text";
  return null;
}

const routes = {
  local: "本机",
  direct: "直连",
  relay: "组网中继",
  mesh: "组网",
  server: "经服务器转发",
};
const routeText = (r) => routes[r] || "";

const decode = (r) => JSON.parse(new TextDecoder().decode(r.body || new ArrayBuffer(0)));

// 分块上传一个文件。call(path, init) 即 anypath.call 绑定设备与服务。
// 已有同名文件且未选择覆盖时返回 "exists"；成功返回 "done"。
async function uploadFile(call, { share, path, file, overwrite = false, resume = false, progress = () => {}, retries = 3 }) {
  const size = file.size;
  let offset = 0;
  if (resume) {
    const r = await call(servicePath(share, path, "upload"), { method: "GET" });
    if (r.status === 200) offset = decode(r).offset || 0;
    if (offset > size) offset = 0;
  }
  progress(offset, size);
  let failures = 0;
  for (;;) {
    const end = Math.min(size, offset + CHUNK);
    const headers = overwrite ? {} : { "If-None-Match": "*" };
    let r;
    try {
      r = await call(servicePath(share, path, `offset=${offset}&size=${size}`), {
        method: "PUT",
        headers,
        body: file.slice(offset, end),
      });
    } catch (e) {
      if (++failures > retries) throw e;
      continue;
    }
    if (r.status === 412) return "exists";
    if (r.status === 409) {
      const at = decode(r).offset;
      if (typeof at !== "number" || ++failures > retries) throw Error("上传位置不一致");
      offset = at;
      continue;
    }
    if (r.status >= 400) {
      const msg = (() => {
        try {
          return decode(r).error;
        } catch {
          return "";
        }
      })();
      if (r.status >= 500 && ++failures <= retries) continue;
      throw Error(msg || "上传失败（" + r.status + "）");
    }
    const body = decode(r);
    offset = body.offset;
    failures = 0;
    progress(offset, size);
    if (body.done) return "done";
  }
}

if (typeof module !== "undefined")
  module.exports = {
    CHUNK,
    PREVIEW_LIMIT,
    formatSize,
    formatTime,
    sortEntries,
    joinPath,
    crumbs,
    servicePath,
    keepBoth,
    validName,
    kind,
    routeText,
    uploadFile,
  };
