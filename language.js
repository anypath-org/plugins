// 官方插件共用：界面文字的中英文。中文原文就是键，英文在各插件的 en.js 里，由
// language.test.mjs 检查有没有漏译。在页面其他脚本之前载入；宿主在页面载入时给出语言
// （anypath.language，客户端 1.0.12 起），切换语言会重新载入，所以常量也能直接翻译。
(() => {
  // 各插件都有的说法，和宿主、设备程序转来的错误。
  const COMMON = {
    "，": ", ",
    "；": "; ",
    "：": ": ",
    "、": ", ",
    "{0}（{1}）": "{0} ({1})",
    操作失败: "Something went wrong",
    已复制: "Copied",
    "没能复制，请手动选中": "Could not copy. Select the text yourself.",
    取消: "Cancel",
    保存: "Save",
    关闭: "Close",
    刷新: "Refresh",
    返回: "Back",
    停止: "Stop",
    没有这个操作: "No such operation",
    请求无效: "Invalid request",
    "请通过 AnyPath 运行": "Run this through AnyPath",
    "插件程序还没有就绪，请稍后重新打开；一直不行时在插件详情里重新启用。": "The plugin program is not ready yet. Reopen this page in a moment; if it stays this way, turn the plugin off and on in its details.",
    "保存的设置已损坏：{0}": "The saved settings are damaged: {0}",
    "无法保存：{0}": "Could not save: {0}",
    设备未连接: "The device is not connected",
    设备无法访问: "The device cannot be reached",
    服务不存在: "The device does not provide this service",
    插件未运行: "The plugin is not running there",
    插件服务不可用: "The plugin service is unavailable",
    请登录: "Please sign in",
    "本月经服务器转发的流量已用完，可在设备间直连时继续使用": "This month's server traffic is used up. Devices that connect directly keep working.",
  };
  const LANG = globalThis.anypath?.language === "en" ? "en" : "zh";
  let texts = COMMON;
  const fill = (text, values) =>
    text.replace(/\{\{|\}\}|\{(\d)\}/g, (all, i) => (i === undefined ? all[0] : String(values[i] || (values[i] === 0 ? 0 : ""))));
  // tr("还有 {0} 篇", n)。英文可以按数量选词："{0} item|{0} items"。
  const tr = (text, ...values) => {
    if (LANG === "zh") return fill(text, values);
    const forms = (texts[text] ?? text).split("|");
    const n = values.find((v) => typeof v === "number");
    return fill(forms.length === 2 && n !== 1 ? forms[1] : forms[0], values);
  };
  // 程序和宿主返回的是填好内容的中文句子，按 en.js 里带 {0} 的句式对照；没有对照就照原文显示。
  let patterns;
  const compile = () =>
    Object.entries(texts)
      .filter(([k]) => /\{\d\}/.test(k))
      .sort((a, b) => b[0].length - a[0].length)
      .map(([k, v]) => {
        const order = [...k.matchAll(/\{(\d)\}/g)].map((m) => m[1]);
        const fixed = k.split(/\{\d\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        return [new RegExp("^" + fixed.join("([\\s\\S]*?)") + "$"), v.split("|").map((form) => form.replace(/\{(\d)\}/g, (_, i) => `{${order.indexOf(i)}}`))];
      });
  const said = (message, depth = 0) => {
    // 宿主的错误自带译文；message 始终是中文原文，可以用来判断原因。
    if (message instanceof Error) return (LANG !== "zh" && message.text) || said(message.message);
    if (LANG === "zh" || typeof message !== "string" || !/[\u4e00-\u9fff]/.test(message)) return message;
    if (texts[message]) return texts[message].split("|")[0];
    for (const [pattern, forms] of (patterns ??= compile())) {
      const m = depth < 3 && message.match(pattern);
      if (m) return fill(forms[1] && m[1] !== "1" ? forms[1] : forms[0], m.slice(1).map((v) => said(v, depth + 1)));
    }
    return message;
  };
  // en.js 用它交出对照表（「网盘」先用「文件」的，再加自己的），随即翻译 index.html 里写好的文字。
  const speak = (table) => {
    texts = { ...texts, ...table };
    patterns = undefined;
    if (LANG === "zh" || typeof document === "undefined") return;
    document.documentElement.lang = LANG;
    const swap = (raw) => {
      const key = raw.trim().replace(/\s+/g, " ");
      return texts[key] ? raw.replace(raw.trim(), () => texts[key]) : raw;
    };
    const walk = (node) => {
      if (node.nodeType === 3) {
        if (node.data.trim()) node.data = swap(node.data);
        return;
      }
      if (node.nodeName === "SCRIPT" || node.nodeName === "STYLE") return;
      for (const name of ["title", "aria-label", "placeholder", "alt", "label"]) if (node.getAttribute?.(name)) node.setAttribute(name, swap(node.getAttribute(name)));
      node.childNodes.forEach(walk);
      if (node.nodeName === "TEMPLATE") walk(node.content);
    };
    walk(document.documentElement);
  };
  Object.assign(globalThis, { LANG, LOCALE: LANG === "zh" ? "zh-CN" : "en", tr, said, speak });
})();
