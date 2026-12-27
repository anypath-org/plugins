// 正文：按白名单重建，不带脚本、样式、表单和内嵌页面。
const KEEP = new Set("a abbr b blockquote br caption cite code dd del details dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small strong sub summary sup table tbody td tfoot th thead tr u ul var video audio".split(" "));
const DROP = new Set("script style noscript template form input button select textarea object embed applet link meta base title head svg math canvas dialog".split(" "));

function articleBody(html, base) {
  const link = (text) => {
    try {
      const u = new URL(text.trim(), base);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : "";
    } catch {
      return "";
    }
  };
  // 页面只允许 HTTPS 图片；多数网站两种都有。
  const media = (text) => link(text).replace(/^http:/, "https:");
  const out = document.createDocumentFragment();
  let left = 20000;
  const walk = (from, to, depth) => {
    for (const n of from.childNodes) {
      if (left-- < 0) return;
      if (n.nodeType === 3) to.append(n.data);
      if (n.nodeType !== 1) continue;
      const tag = n.localName;
      if (DROP.has(tag) || depth > 60) continue;
      if (tag === "iframe") {
        const at = link(n.getAttribute("src") || "");
        if (at) to.append(Object.assign(document.createElement("a"), { href: at, textContent: tr("内嵌内容：{0}", new URL(at).host) }));
        continue;
      }
      if (!KEEP.has(tag)) {
        // 不认识的容器去掉外壳；块级的至少换行。
        const box = /^(div|section|article|header|footer|main|aside|center|address)$/.test(tag) ? document.createElement("div") : to;
        walk(n, box, depth + 1);
        if (box !== to && box.childNodes.length) to.append(box);
        continue;
      }
      // 正文里的标题降级，页面的标题只有一个。
      const e = document.createElement(/^h[12]$/.test(tag) ? "h3" : tag);
      if (tag === "img") {
        const at = media(n.getAttribute("data-src") || n.getAttribute("data-original") || n.getAttribute("src") || "") || media(n.getAttribute("src") || "");
        const [w, h] = ["width", "height"].map((k) => parseInt(n.getAttribute(k), 10));
        if (!at || w <= 2 || h <= 2) continue;
        e.loading = "lazy";
        e.referrerPolicy = "no-referrer";
        e.alt = n.getAttribute("alt") || "";
        e.src = at;
      } else if (tag === "video" || tag === "audio") {
        const at = media(n.getAttribute("src") || n.querySelector("source")?.getAttribute("src") || "");
        if (!at) continue;
        e.controls = true;
        e.preload = "none";
        e.src = at;
        to.append(e);
        continue;
      } else if (tag === "a") {
        const at = link(n.getAttribute("href") || "");
        if (at) e.href = at;
      } else if (tag === "td" || tag === "th") {
        for (const k of ["colspan", "rowspan"]) if (/^\d{1,2}$/.test(n.getAttribute(k) || "")) e.setAttribute(k, n.getAttribute(k));
      } else if (tag === "ol" && /^\d{1,5}$/.test(n.getAttribute("start") || "")) e.setAttribute("start", n.getAttribute("start"));
      walk(n, e, depth + 1);
      if (tag === "table") {
        const box = document.createElement("div");
        box.className = "wide";
        box.append(e);
        to.append(box);
      } else to.append(e);
    }
  };
  walk(new DOMParser().parseFromString(html, "text/html").body, out, 0);
  return out;
}
