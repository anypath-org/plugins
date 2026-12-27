// JSON 逐个记号重排：数字和字符串保持原文，不经过 JSON.parse（会改掉大整数、丢掉重复的键）。
class JsonError extends Error {
  constructor(message, at, text) {
    const before = text.slice(0, at).split("\n");
    super(tr("第 {0} 行第 {1} 列：{2}", before.length, before.at(-1).length + 1, message));
    this.at = at;
  }
}

// 返回嵌套的节点：{ raw } | { items: [...] } | { pairs: [[键的原文, 节点], ...] }
function parseJson(text) {
  let i = 0;
  const fail = (message, at = i) => {
    throw new JsonError(message, at, text);
  };
  const space = () => {
    while (/[ \t\r\n\ufeff]/.test(text[i] || "")) i++;
  };
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const string = () => {
    const start = i++;
    for (;;) {
      const c = text[i];
      if (c === undefined) fail(tr("字符串没有结束"), start);
      if (c === '"') return text.slice(start, ++i);
      if (c < " ") fail(c === "\n" ? tr("字符串里不能直接换行") : tr("字符串里有控制字符"));
      if (c === "\\") {
        if (!/^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/.test(text.slice(i + 1, i + 6))) fail(tr("无效的转义"));
        i++;
      }
      i++;
    }
  };
  const value = (depth) => {
    if (depth > 500) fail(tr("嵌套太深"));
    space();
    const c = text[i];
    if (c === undefined) fail(tr("内容不完整"));
    if (c === '"') return { raw: string() };
    if (c === "{" || c === "[") {
      const object = c === "{",
        end = object ? "}" : "]";
      i++;
      const out = [];
      space();
      if (text[i] === end) return (i++, object ? { pairs: out } : { items: out });
      for (;;) {
        space();
        if (object) {
          if (text[i] !== '"') fail(text[i] === end ? tr("末尾多了一个逗号") : text[i] === undefined ? tr("内容不完整") : tr("键要用双引号括起来"));
          const key = string();
          space();
          if (text[i] !== ":") fail(text[i] === undefined ? tr("内容不完整") : tr("键后面缺少冒号"));
          i++;
          out.push([key, value(depth + 1)]);
        } else {
          if (text[i] === end) fail(tr("末尾多了一个逗号"));
          out.push(value(depth + 1));
        }
        space();
        if (text[i] === end) return (i++, object ? { pairs: out } : { items: out });
        if (text[i] !== ",") fail(text[i] === undefined ? tr("缺少 {0}", end) : tr("这里应该是逗号或 {0}", end));
        i++;
      }
    }
    for (const word of ["true", "false", "null"]) if (text.startsWith(word, i) && !/\w/.test(text[i + word.length] || "")) return ((i += word.length), { raw: word });
    number.lastIndex = i;
    const n = number.exec(text);
    if (n) {
      i += n[0].length;
      if (/[\w.]/.test(text[i] || "")) fail(tr("数字写法有误"));
      return { raw: n[0] };
    }
    fail(c === "'" ? tr("字符串要用双引号") : text.startsWith("//", i) || text.startsWith("/*", i) ? tr("JSON 不能有注释") : tr("不认识的内容 {0}", [...text.slice(i, i + 2)][0]));
  };
  const root = value(0);
  space();
  if (i < text.length) fail(tr("后面有多余的内容"));
  return root;
}

function writeJson(node, { indent = "  ", sort = false } = {}) {
  const line = indent ? "\n" : "";
  const write = (n, pad) => {
    if (n.raw !== undefined) return n.raw;
    const list = n.items || n.pairs;
    if (!list.length) return n.items ? "[]" : "{}";
    const inner = pad + indent;
    const rows = n.items
      ? n.items.map((v) => write(v, inner))
      : (sort ? n.pairs.map((p) => [JSON.parse(p[0]), p]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, p]) => p) : n.pairs).map(([k, v]) => k + (indent ? ": " : ":") + write(v, inner));
    return (n.items ? "[" : "{") + line + rows.map((r) => (indent ? inner : "") + r).join("," + line) + line + (indent ? pad : "") + (n.items ? "]" : "}");
  };
  return write(node, "");
}
// 日志里常见整段 JSON 又被当作字符串转义了一次。
function unwrapJson(node) {
  if (node.raw?.[0] !== '"') return null;
  try {
    const inner = parseJson(JSON.parse(node.raw));
    return inner.raw === undefined ? inner : null;
  } catch {
    return null;
  }
}
if (typeof module !== "undefined") module.exports = { parseJson, writeJson, unwrapJson };
