// The view of 网盘: the one of 文件 with its own wording and settings page.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const own = (name) => readFileSync(join(here, name), "utf8");
const shared = (name) => readFileSync(join(here, "../files", name), "utf8");

const cloud =
  '      <symbol id="i-cloud" viewBox="0 0 24 24"><path d="M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 11.5a3.3 3.3 0 0 1-.5 6.5z" /></symbol>\n';

function index() {
  let html = shared("index.html");
  const replace = (from, to) => {
    if (!html.includes(from)) throw Error("files/index.html 中找不到：" + from);
    html = html.replaceAll(from, to);
  };
  const start = "          <!-- 本机设置页开始 -->\n",
    end = "          <!-- 本机设置页结束 -->\n";
  replace(html.slice(html.indexOf(start), html.indexOf(end) + end.length), own("local.html"));
  replace("<title>文件</title>", "<title>网盘</title>");
  replace('aria-label="设备与共享"', 'aria-label="网盘"');
  replace("<h2>设备</h2>", "<h2>网盘</h2>");
  replace("<h2>本机</h2>", "<h2>设置</h2>");
  replace("我共享的", "本机网盘");
  replace('      <symbol id="i-dir"', cloud + '      <symbol id="i-dir"');
  replace('<use href="#i-share" />', '<use href="#i-cloud" />');
  // 同步到本机只属于「文件」。
  replace('    <script src="sync.js"></script>\n', "");
  replace('    <script src="local.js"></script>\n', '    <script src="local.js"></script>\n    <script src="downloads.js"></script>\n');
  return html;
}

export const manifest = () => JSON.parse(own("manifest.json"));
export const files = () => ({
  "index.html": index(),
  "language.js": shared("../language.js"),
  "en.js": shared("en.js") + own("en.js"),
  "logic.js": shared("logic.js"),
  "product.js": own("product.js"),
  "main.js": shared("main.js"),
  "local.js": own("local.js"),
  "downloads.js": own("downloads.js"),
  "style.css": shared("style.css") + own("local.css"),
});
