# AnyPath 官方插件

| 清单 | 功能 |
|---|---|
| [汇率计算器](manifests/org.anypath.business.currency.json) | 多币种换算，网页视图，AnyPath 1.0.10 起 |
| [按键重映射](manifests/org.anypath.business.shortcuts.json) | Windows 全局快捷键和默认键位，1.0.3 起使用独立侧栏入口 |

汇率计算器的源码在 [currency](currency/)，是网页视图插件（AnyPath 1.0.10 起）。1.0.0 已签名上架，清单见 [manifests](manifests/org.anypath.business.currency.json)。汇率来自 `https://anypath.org/data/rates.json`（由 infrastructure 仓库的 rates 定时任务生成）。在主仓库根目录运行 `node ../plugins/currency/test.mjs` 和 `node ../plugins/currency/browser.test.mjs`（后者需先 `npm --prefix web run build`），用 `node --experimental-strip-types packages/sdk-js/build.mjs ../plugins/currency <输出>` 打包。

PikPak、本地文件、下载任务、数据看板、文件同步、设备概况和导入统计已下架，待逐个重新设计后再发布。新客户端升级后会把它们从已安装列表移除，并拒绝导入旧签名包。

运行 `node --experimental-strip-types check.mjs` 检查 API 1 清单格式和权限。签名打包参见 plugin-template，签名包和目录保存在 registry。运行视图由主应用提供。

发布单个包时递增清单版本，在 plugin-template 仓库用 sdk/sign.mjs pack 和业务发布者密钥签名，更新 registry 仓库的 history/<id>-<version>.json，运行两侧 check.mjs。网站构建会合并新旧目录。客户端离线快照仅在需要调整默认版本时更新，已安装空间保留用户选择。
