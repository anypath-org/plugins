// 带步数上限的正则匹配。浏览器的正则停不下来，回溯过多会卡死整个窗口；这里先由
// 浏览器检查语法，再编译成指令，用显式的回溯栈执行。单个字符是否匹配仍问浏览器。
class RegexStop extends Error {}
class RegexUnsupported extends Error {}

function compileRegex(source, flags) {
  new RegExp(source, flags); // 语法错误在这里抛出
  const u = flags.includes("u"),
    ignore = flags.includes("i"),
    multi = flags.includes("m");
  const single = (ignore ? "i" : "") + (u ? "u" : "") + (flags.includes("s") ? "s" : "");
  // 先数分组：\1 是引用还是八进制取决于总数。
  let groups = 0,
    named = false;
  for (let i = 0, inClass = false; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") i++;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(" && (source[i + 1] !== "?" || /^\?<[^=!]/.test(source.slice(i + 1, i + 4)))) {
      groups++;
      if (source[i + 1] === "?") named = true;
    }
  }
  const names = {};
  let i = 0,
    count = 0,
    loops = 0;
  const tester = (piece) => {
    const re = new RegExp("^(?:" + piece + ")$", single);
    const known = new Map();
    return (ch) => {
      let r = known.get(ch);
      if (r === undefined) known.set(ch, (r = re.test(ch)));
      return r;
    };
  };
  const charNode = (piece) => ({ t: "char", test: tester(piece) });

  function alternatives() {
    const list = [sequence()];
    while (source[i] === "|") (i++, list.push(sequence()));
    return list.length > 1 ? { t: "alt", list } : list[0];
  }
  function sequence() {
    const list = [];
    while (i < source.length && source[i] !== "|" && source[i] !== ")") {
      const first = count;
      const node = atom();
      const q = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})(\?)?/.exec(source.slice(i, i + 60));
      if (!q) {
        list.push(node);
        continue;
      }
      i += q[0].length;
      const min = q[1] ? (q[1] === "+" ? 1 : 0) : Number(q[2]);
      const max = q[1] ? (q[1] === "?" ? 1 : Infinity) : !q[3] ? min : q[4] ? Number(q[4]) : Infinity;
      list.push({ t: "loop", node, min, max, lazy: !!q[5], id: loops++, from: first + 1, to: count });
    }
    return { t: "seq", list };
  }
  function atom() {
    const c = source[i];
    if (c === "^" || c === "$") return (i++, { t: c });
    if (c === "(") {
      let m = /^\(\?(?:<([=!])|([=!]))/.exec(source.slice(i, i + 4));
      if (m) {
        i += m[0].length;
        const node = alternatives();
        i++;
        return { t: "look", node, behind: !!m[1], not: (m[1] || m[2]) === "!" };
      }
      if (source.startsWith("(?:", i)) {
        i += 3;
        const node = alternatives();
        i++;
        return node.t === "seq" ? node : { t: "seq", list: [node] };
      }
      m = /^\(\?<([^>]+)>/.exec(source.slice(i));
      if (m) i += m[0].length;
      else if (source[i + 1] === "?") throw new RegexUnsupported(tr("暂不支持在分组里切换选项"));
      else i++;
      const id = ++count;
      if (m) (names[m[1].replace(/\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})/gi, (_, a, b) => String.fromCodePoint(parseInt(a || b, 16)))] ??= []).push(id);
      const node = alternatives();
      i++;
      return { t: "group", id, node };
    }
    if (c === "[") {
      const start = i++;
      while (source[i] !== "]") i += source[i] === "\\" ? 2 : 1;
      i++;
      return charNode(source.slice(start, i));
    }
    if (c === "\\") {
      const rest = source.slice(i);
      if (/^\\[bB]/.test(rest)) return ((i += 2), { t: "edge", not: rest[1] === "B" });
      let m = /^\\([1-9]\d*)/.exec(rest);
      if (m && Number(m[1]) <= groups) return ((i += m[0].length), { t: "ref", ids: [Number(m[1])] });
      m = (u || named) && /^\\k<([^>]+)>/.exec(rest);
      if (m) return ((i += m[0].length), { t: "ref", name: m[1] });
      m = (u ? /^\\(?:u\{[0-9a-f]+\}|u[d][89ab][0-9a-f]{2}\\u[d][c-f][0-9a-f]{2}|u[0-9a-f]{4}|x[0-9a-f]{2}|p\{[^}]*\}|P\{[^}]*\}|c[a-z]|[^])/i : /^\\(?:u[0-9a-f]{4}|x[0-9a-f]{2}|c[a-z]|[0-3][0-7]{0,2}|[4-7][0-7]?|[^])/i).exec(rest);
      if (!u && m[0] === "\\c") return (i++, charNode("\\\\")); // 单独的 \c 是反斜杠本身
      i += m[0].length;
      return charNode(m[0]);
    }
    const ch = u ? String.fromCodePoint(source.codePointAt(i)) : c;
    i += ch.length;
    return charNode(ch === "." ? "." : u || !/[\ud800-\udfff]/.test(ch) ? ch.replace(/[\\^$*+?()[\]{}|/]/, "\\$&") : "\\u" + ch.charCodeAt(0).toString(16));
  }
  const tree = alternatives();

  // 编译。back 为真时从右往左匹配（后行断言）。
  const build = (root, back) => {
    const code = [];
    const emit = (op) => (code.push(op), op);
    const gen = (n) => {
      if (n.t === "seq") for (const x of back ? n.list.toReversed() : n.list) gen(x);
      else if (n.t === "alt") {
        const ends = [];
        n.list.forEach((x, k) => {
          if (k === n.list.length - 1) return gen(x);
          const split = emit({ op: "split" });
          gen(x);
          ends.push(emit({ op: "jump" }));
          split.to = code.length;
        });
        for (const e of ends) e.to = code.length;
      } else if (n.t === "group") {
        emit({ op: "save", at: n.id * 2 + (back ? 1 : 0) });
        gen(n.node);
        emit({ op: "save", at: n.id * 2 + (back ? 0 : 1) });
      } else if (n.t === "loop") {
        if (n.node.t === "char" && !n.lazy && !back) return emit({ op: "run", test: n.node.test, min: n.min, max: n.max });
        emit({ op: "init", id: n.id });
        const test = emit({ op: "loop", id: n.id, min: n.min, max: n.max, lazy: n.lazy, from: n.from, to: n.to });
        const at = code.length - 1;
        gen(n.node);
        emit({ op: "again", id: n.id, min: n.min, back: at });
        test.exit = code.length;
      } else if (n.t === "look") emit({ op: "look", code: build(n.node, n.behind), not: n.not });
      else if (n.t === "ref") emit({ op: "ref", ids: n.ids || names[n.name], back });
      else if (n.t === "char") emit({ op: "char", test: n.test, back });
      else emit({ op: n.t, not: n.not });
    };
    gen(root);
    emit({ op: "match" });
    return code;
  };
  return { code: build(tree, false), groups, names, loops, u, multi, ignore, single, word: tester("\\w") };
}

// 找出全部匹配（global 为假时只找第一个）。每个匹配是 { index, text, groups: [{ text, index } | null] }。
function runRegex(re, text, { global = true, steps = 4e6, time = 1200, most = 5000 } = {}) {
  let left = steps;
  const deadline = Date.now() + time;
  const width = (p) => (re.u && p + 1 < text.length && (text.charCodeAt(p) & 0xfc00) === 0xd800 && (text.charCodeAt(p + 1) & 0xfc00) === 0xdc00 ? 2 : 1);
  const widthBack = (p) => (re.u && p > 1 && (text.charCodeAt(p - 1) & 0xfc00) === 0xdc00 && (text.charCodeAt(p - 2) & 0xfc00) === 0xd800 ? 2 : 1);
  const line = (c) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
  const word = (p) => p >= 0 && p < text.length && re.word(text[p]);
  const same = new Map();
  const equal = (a, b) => {
    if (a === b) return true;
    if (!re.ignore) return false;
    const key = a + "\0" + b;
    if (!same.has(key)) same.set(key, new RegExp("^" + [...a].map((c) => "\\u" + (re.u ? "{" + c.codePointAt(0).toString(16) + "}" : c.charCodeAt(0).toString(16).padStart(4, "0"))).join("") + "$", re.single).test(b));
    return same.get(key);
  };

  // 状态放在两个数组里，改动前的值进回溯栈，失败时倒着还原。
  const caps = new Array((re.groups + 1) * 2).fill(-1);
  const counts = new Array(re.loops * 2).fill(0);
  function run(code, start) {
    const stack = []; // [类型, 甲, 乙, 丙] 平铺；类型 0 岔路 1 还原分组 2 还原计数 3 贪婪单字符
    let pc = 0,
      p = start;
    const setCap = (k, v) => {
      if (caps[k] !== v) (stack.push(1, k, caps[k], 0), (caps[k] = v));
    };
    const setCount = (k, v) => {
      stack.push(2, k, counts[k], 0);
      counts[k] = v;
    };
    const undo = (kind, a, b) => {
      if (kind === 1) caps[a] = b;
      else if (kind === 2) counts[a] = b;
    };
    const fail = () => {
      while (stack.length) {
        const c = stack.pop(),
          b = stack.pop(),
          a = stack.pop(),
          kind = stack.pop();
        if (kind === 0) return ((pc = a), (p = b), true);
        if (kind === 3) {
          p = b - widthBack(b);
          pc = a;
          if (p > c) stack.push(3, a, p, c);
          return true;
        }
        undo(kind, a, b);
      }
      return false;
    };
    for (;;) {
      if (--left < 0 || (!(left & 8191) && Date.now() > deadline)) throw new RegexStop();
      const o = code[pc];
      let ok = true;
      switch (o.op) {
        case "char": {
          if (o.back) {
            ok = p > 0;
            if (!ok) break;
            const w = widthBack(p);
            ok = o.test(text.slice(p - w, p));
            if (ok) p -= w;
          } else {
            ok = p < text.length;
            if (!ok) break;
            const w = width(p);
            ok = o.test(w === 1 ? text[p] : text.slice(p, p + 2));
            if (ok) p += w;
          }
          pc++;
          break;
        }
        case "run": {
          let n = 0,
            low = o.min ? -1 : p;
          while (n < o.max && p < text.length) {
            const w = width(p);
            if (!o.test(w === 1 ? text[p] : text.slice(p, p + 2))) break;
            p += w;
            if (++n === o.min) low = p;
            left--;
          }
          pc++;
          if (n < o.min) ok = false;
          else if (p > low) stack.push(3, pc, p, low);
          break;
        }
        case "split":
          stack.push(0, o.to, p, 0);
          pc++;
          break;
        case "jump":
          pc = o.to;
          break;
        case "save":
          setCap(o.at, p);
          pc++;
          break;
        case "init":
          setCount(o.id * 2, 0);
          pc++;
          break;
        case "loop": {
          const n = counts[o.id * 2];
          if (n >= o.max) {
            pc = o.exit;
            break;
          }
          if (n >= o.min) {
            if (o.lazy) {
              // 先出去；回来时从 enter 开始进入循环体
              stack.push(0, -1 - pc, p, 0);
              pc = o.exit;
              break;
            }
            stack.push(0, o.exit, p, 0);
          }
          enter(o);
          pc++;
          break;
        }
        case "again": {
          const k = o.id * 2;
          if (counts[k] >= o.min && counts[k + 1] === p) {
            ok = false;
            break;
          }
          setCount(k, counts[k] + 1);
          pc = o.back;
          break;
        }
        case "^":
          ok = p === 0 || (re.multi && line(text[p - 1]));
          pc++;
          break;
        case "$":
          ok = p === text.length || (re.multi && line(text[p]));
          pc++;
          break;
        case "edge":
          ok = (word(p - 1) !== word(p)) !== o.not;
          pc++;
          break;
        case "look": {
          const before = caps.slice();
          const end = run(o.code, p);
          if (o.not || end < 0) for (let k = 0; k < caps.length; k++) caps[k] = before[k];
          else
            for (let k = 0; k < caps.length; k++)
              if (caps[k] !== before[k]) stack.push(1, k, before[k], 0);
          ok = end >= 0 !== o.not;
          pc++;
          break;
        }
        case "ref": {
          const id = o.ids.find((x) => caps[x * 2] >= 0 && caps[x * 2 + 1] >= 0);
          pc++;
          if (id === undefined) break;
          const piece = text.slice(caps[id * 2], caps[id * 2 + 1]);
          left -= piece.length >> 3;
          const other = o.back ? text.slice(Math.max(0, p - piece.length), p) : text.slice(p, p + piece.length);
          ok = other.length === piece.length && equal(piece, other);
          if (ok) p += o.back ? -piece.length : piece.length;
          break;
        }
        case "match":
          return p;
      }
      if (!ok) {
        if (!fail()) return -1;
        if (pc < 0) {
          pc = -1 - pc;
          enter(code[pc]);
          pc++;
        }
      }
    }
    function enter(o) {
      setCount(o.id * 2 + 1, p);
      for (let g = o.from; g <= o.to; g++) (setCap(g * 2, -1), setCap(g * 2 + 1, -1));
    }
  }
  const found = [];
  try {
    for (let at = 0; at <= text.length && found.length < most;) {
      caps.fill(-1);
      const end = run(re.code, at);
      if (end < 0) {
        at += width(at);
        continue;
      }
      const groups = [];
      for (let g = 1; g <= re.groups; g++) groups.push(caps[g * 2] >= 0 && caps[g * 2 + 1] >= 0 ? { index: caps[g * 2], text: text.slice(caps[g * 2], caps[g * 2 + 1]) } : null);
      found.push({ index: at, text: text.slice(at, end), groups });
      if (!global) break;
      at = end > at ? end : at + width(at);
    }
  } catch (e) {
    if (!(e instanceof RegexStop)) throw e;
    return { found, stopped: true };
  }
  return { found, stopped: false };
}

// 与 String.prototype.replace 相同的 $ 写法。
function replaceAll(re, text, found, pattern) {
  let out = "",
    from = 0;
  const hasNames = Object.keys(re.names).length > 0;
  for (const m of found) {
    out += text.slice(from, m.index);
    out += pattern.replace(/\$(?:([$&`'])|(\d\d?)|<([^>]*)>)/g, (all, sign, digits, name) => {
      if (sign) return { $: "$", "&": m.text, "`": text.slice(0, m.index), "'": text.slice(m.index + m.text.length) }[sign];
      if (digits) {
        for (const d of [digits, digits[0]]) if (+d > 0 && +d <= re.groups) return (m.groups[d - 1]?.text ?? "") + digits.slice(d.length);
        return all;
      }
      if (!hasNames) return all;
      return (re.names[name] || []).map((id) => m.groups[id - 1]?.text ?? "").join("");
    });
    from = m.index + m.text.length;
  }
  return out + text.slice(from);
}
if (typeof module !== "undefined") module.exports = { compileRegex, runRegex, replaceAll, RegexUnsupported };
