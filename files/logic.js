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

// 列表里的短时间：今天 09:05、昨天 18:22、12-13 16:58，往年只到日期。
function shortTime(ms, now = Date.now()) {
  if (!ms) return "";
  const d = new Date(ms),
    n = new Date(now);
  const pad = (x) => String(x).padStart(2, "0");
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(n) - day(d)) / 86400000);
  if (days === 0) return tr("今天 {0}", clock);
  if (days === 1) return tr("昨天 {0}", clock);
  if (d.getFullYear() === n.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function filterEntries(list, text) {
  const q = (text || "").trim().toLowerCase();
  return q ? list.filter((e) => e.name.toLowerCase().includes(q)) : list;
}

// 隐藏文件：以「.」开头的（macOS、Linux 的习惯，如 .DS_Store），以及 Windows 自动生成的 Thumbs.db、desktop.ini。
function hiddenName(name) {
  return name.startsWith(".") || /^(thumbs\.db|desktop\.ini)$/i.test(name);
}

// 两次读取的目录内容是否一样（与顺序无关），用于静默刷新时决定要不要重绘。
function sameEntries(a, b) {
  if (a.length !== b.length) return false;
  const key = (e) => [e.name, e.dir ? 1 : 0, e.size || 0, e.modified || 0].join("\u0000");
  const seen = new Set(a.map(key));
  return b.every((e) => seen.has(key(e)));
}

function iconOf(e) {
  if (e.dir) return "dir";
  const ext = (e.name.match(/\.([^.]+)$/) || [])[1]?.toLowerCase() || "";
  if (/^(png|jpe?g|gif|webp|bmp|avif|heic|svg)$/.test(ext)) return "image";
  if (/^(mp4|mkv|mov|avi|webm|m4v|flv|wmv)$/.test(ext)) return "video";
  if (/^(mp3|flac|wav|m4a|aac|ogg|opus)$/.test(ext)) return "audio";
  if (/^(zip|rar|7z|tar|gz|bz2|xz|zst|iso)$/.test(ext)) return "archive";
  if (/^(exe|msi|dmg|pkg|apk|appimage|deb|rpm)$/.test(ext)) return "app";
  if (kind(e.name) === "text" || /^(pdf|docx?|xlsx?|pptx?)$/.test(ext)) return "text";
  return "file";
}

const parentPath = (path) => path.split("/").slice(0, -1).join("/");

// 文件夹在前，再按所选列排序；名称按自然顺序比较。
function sortEntries(list, key = "name", desc = false) {
  const collator = new Intl.Collator(LOCALE, { numeric: true, sensitivity: "base" });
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
// 服务根路径；「网盘」在取得本机钥匙后改写。
let serviceRoot = "v1/";
function servicePath(share, path, query) {
  return serviceRoot + share + "/" + (path || "") + (query ? "?" + query : "");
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

// Audio and video the host player opens.
function playable(name) {
  const type = iconOf({ name });
  return type === "video" || type === "audio";
}

const routes = {
  local: tr("本机"),
  direct: tr("直连"),
  relay: tr("组网中继"),
  mesh: tr("组网"),
  server: tr("经服务器转发"),
};
const routeText = (r) => routes[r] || "";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const decode = (r) => JSON.parse(new TextDecoder().decode(r.body || new ArrayBuffer(0)));

// 分块上传一个文件。call(path, init) 即 anypath.call 绑定设备与服务。
// 已有同名文件且未选择覆盖时返回 "exists"；成功返回 "done"。
// 服务回答 pending 表示内容已收齐、正在写入最终位置（网盘），每隔 poll 毫秒查询一次，
// 进度的第三个参数是已写入的字节数。
async function uploadFile(call, { share, path, file, overwrite = false, resume = false, progress = () => {}, retries = 3, poll = 1000 }) {
  const size = file.size;
  let offset = 0;
  if (resume) {
    const r = await call(servicePath(share, path, "upload"), { method: "GET" });
    // 201：上次其实已经写完；424：内容已收齐但没写进网盘，从收齐处重试。
    if (r.status === 201) return "done";
    if ([200, 202, 424].includes(r.status)) offset = decode(r).offset || 0;
    if (offset > size) offset = 0;
  }
  progress(offset, size);
  let failures = 0,
    pending = false;
  for (;;) {
    if (pending) await wait(poll);
    const end = Math.min(size, offset + CHUNK);
    const headers = overwrite ? {} : { "If-None-Match": "*" };
    let r;
    try {
      r = pending
        ? await call(servicePath(share, path, "upload"), { method: "GET" })
        : await call(servicePath(share, path, `offset=${offset}&size=${size}`), {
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
      const { offset: at, error } = decode(r);
      if (typeof at !== "number" && error) throw Error(said(error));
      if (typeof at !== "number" || ++failures > retries) throw Error(tr("上传位置不一致"));
      offset = at;
      continue;
    }
    if (r.status >= 400) {
      const msg = (() => {
        try {
          return said(decode(r).error);
        } catch {
          return "";
        }
      })();
      if (r.status >= 500 && ++failures <= retries) continue;
      throw Error(msg || tr("上传失败（{0}）", r.status));
    }
    const body = decode(r);
    failures = 0;
    if (body.done) {
      progress(size, size);
      return "done";
    }
    // 查询时只收到位置：电脑上的程序重启过，从该位置继续。
    pending = !!body.pending;
    offset = body.offset;
    if (pending) progress(size, size, body.written || 0);
    else progress(offset, size);
  }
}

if (typeof module !== "undefined")
  module.exports = {
    CHUNK,
    PREVIEW_LIMIT,
    formatSize,
    formatTime,
    shortTime,
    filterEntries,
    hiddenName,
    sameEntries,
    iconOf,
    parentPath,
    sortEntries,
    joinPath,
    crumbs,
    servicePath,
    keepBoth,
    validName,
    kind,
    playable,
    routeText,
    uploadFile,
  };
