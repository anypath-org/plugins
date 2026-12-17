# AnyPath 官方插件

| 清单 | 功能 |
|---|---|
| [汇率计算器](manifests/org.anypath.business.currency.json) | 多币种换算，网页视图，AnyPath 1.0.10 起 |
| [按键重映射](manifests/org.anypath.business.shortcuts.json) | Windows 全局快捷键和默认键位，1.0.3 起使用独立侧栏入口 |

## 文件（AnyPath 1.0.10-beta.26 起）

官方原生插件「文件」（`org.anypath.business.files` 2.0.0 起），由原「文件管理」（网页插件）和「文件服务」（原生插件 `org.anypath.business.fileservice`）合并而成，清单声明 `replaces` 接管文件服务的共享设置和回收站。

- [files](files/)：界面。浏览、预览、下载账号内设备共享的文件夹；电脑和浏览器还能上传（8 MiB 分块、断点续传、同名时覆盖/保留两者/跳过）、新建文件夹、改名和删除；Android 只读。本机运行插件程序时（`anypath.ready` 的 `local` 为真），左侧多出「本机共享」，设置共享文件夹（只读或读写）并还原回收站中的文件（`local.js`，只经本机通道）。清单声明全部 `platforms`，Android 和浏览器只安装界面。
- [files-service](files-service/)：程序，Go 只用标准库。把共享文件夹作为设备服务 `files` 提供给同账号的其他设备；远程删除和覆盖的文件进共享设备的回收站，保留 30 天，只能在本机还原。服务器用 `anypath-agent plugin exec org.anypath.business.files share add [--rw] 名称 路径`。首次运行时以只读方式导入旧版内置共享。

测试：`cd files-service && go test ./...`、`node files/test.mjs`；在主仓库根目录先 `npm --prefix web run build`，再运行 `node ../plugins/files/browser.test.mjs`（会构建并运行真实的程序）和 `node ../plugins/files/local.test.mjs`（本机共享，隔离框架内不能依赖表单提交）。

构建：在主仓库根目录运行 `node ../plugins/files/build.mjs programs <目录>` 交叉编译五个目标，签名程序后运行 `node --experimental-strip-types ../plugins/files/build.mjs manifest <目录>` 生成清单，再用官方密钥签名并上传，步骤见主仓库 docs/releasing.md。旧客户端不认识 `replaces`，会跳过 2.0.0 并继续使用 registry 中保留的文件管理 1.1.1 和文件服务 1.0.2。

汇率计算器的源码在 [currency](currency/)，是网页视图插件（AnyPath 1.0.10 起）。1.0.0 已签名上架，清单见 [manifests](manifests/org.anypath.business.currency.json)。汇率来自 `https://anypath.org/data/rates.json`（由 infrastructure 仓库的 rates 定时任务生成）。在主仓库根目录运行 `node ../plugins/currency/test.mjs` 和 `node ../plugins/currency/browser.test.mjs`（后者需先 `npm --prefix web run build`），用 `node --experimental-strip-types packages/sdk-js/build.mjs ../plugins/currency <输出>` 打包。

PikPak、本地文件、下载任务、数据看板、文件同步、设备概况和导入统计已下架，待逐个重新设计后再发布。新客户端升级后会把它们从已安装列表移除，并拒绝导入旧签名包。

运行 `node --experimental-strip-types check.mjs` 检查 API 1 清单格式和权限。签名打包参见 plugin-template，签名包和目录保存在 registry。运行视图由主应用提供。

发布单个包时递增清单版本，在 plugin-template 仓库用 sdk/sign.mjs pack 和业务发布者密钥签名，更新 registry 仓库的 history/<id>-<version>.json，运行两侧 check.mjs。网站构建会合并新旧目录。客户端离线快照仅在需要调整默认版本时更新，已安装空间保留用户选择。
