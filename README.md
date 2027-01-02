# AnyPath 官方插件

官方插件的源码与清单。在[插件市场](https://plugins.anypath.org/)或客户端的「插件中心」安装；签名包在 [registry](https://github.com/anypath-org/registry)。自己写插件请从[插件模板](https://github.com/anypath-org/plugin-template)开始。

| 插件 | 功能 | 类型 | AnyPath |
|---|---|---|---|
| [文件](manifests/org.anypath.business.files.json) | 文件夹共享、浏览、传输和同步 | 原生 | 1.0.12 起 |
| [网盘](manifests/org.anypath.business.drives.json) | PikPak、S3、SMB、WebDAV | 原生 | 1.0.12 起 |
| [代理启动](manifests/org.anypath.business.launcher.json) | 让应用经 HTTP 代理启动 | 原生 | 1.0.12 起 |
| [汇率计算器](manifests/org.anypath.business.currency.json) | 多币种换算 | 网页 | 1.0.12 起 |
| [按键重映射](manifests/org.anypath.business.shortcuts.json) | Windows 全局快捷键和按键替换 | 组合页面 | 1.0.12 起 |
| [终端](manifests/org.anypath.business.terminal.json) | 本机终端与 SSH | 原生 | 1.0.12 起 |
| [截图](manifests/org.anypath.business.screenshot.json) | 截图、长截图与标注 | 原生 | 1.0.13 起 |
| [启动器](manifests/org.anypath.business.quicklaunch.json) | 按快捷键或点独立图标查找并打开应用 | 原生 | 1.0.13 起 |
| [表情包](manifests/org.anypath.business.stickers.json) | 收藏、查找和复制常用图片 | 原生 | 1.0.13 起 |
| [菜单栏](manifests/org.anypath.business.menubar.json) | 收起和展开 Mac 菜单栏图标 | 原生 | 1.0.13 起 |
| [邮箱](manifests/org.anypath.business.mail.json) | IMAP 收发与提醒 | 原生 | 1.0.12 起 |
| [云资源](manifests/org.anypath.business.clouds.json) | 阿里云和谷歌云，只读 | 原生 | 1.0.13 起 |
| [域名](manifests/org.anypath.business.domains.json) | 查询与比价 | 原生 | 1.0.12 起 |
| [模型价格](manifests/org.anypath.business.models.json) | 大模型价格与费用估算 | 网页 | 1.0.12 起 |
| [RSS 阅读](manifests/org.anypath.business.rss.json) | 订阅网站更新，各设备同步已读 | 原生 | 1.0.12 起 |
| [两步验证器](manifests/org.anypath.business.authenticator.json) | 两步验证码，可加密同步 | 网页 | 1.0.13 起 |
| [端口转发](manifests/org.anypath.business.forward.json) | 使用其他设备开放的端口 | 原生 | 1.0.12 起 |
| [网络工具箱](manifests/org.anypath.business.nettools.json) | 代理与直连比较、IP 查询、延迟、DNS、测速 | 原生 | 1.0.12 起 |
| [开发工具箱](manifests/org.anypath.business.devtools.json) | JSON、时间、编码、正则、二维码 | 网页 | 1.0.12 起 |
| [番茄钟](manifests/org.anypath.business.pomodoro.json) | 多设备共用的专注计时 | 网页 | 1.0.12 起 |

从市场安装需要 1.0.12 或更高版本的客户端，标明 1.0.13 的需要 1.0.13。原生插件的 `<名称>` 目录是界面，`<名称>-service` 是本机程序。按键重映射由主程序实现，这里只有清单。

## 界面语言

插件跟随 AnyPath 的语言（`anypath.language`，1.0.12 起）。代码里的中文原文就是键，英文在每个插件的 `en.js`，共用的 [language.js](language.js) 提供 `tr()`、`said()`（翻译程序和宿主返回的中文）。加了或改了界面文字后运行 `node language.mjs <插件>`，列出缺少和多余的英文，并更新命令行程序用的 `en.json`；`node language.test.mjs` 检查全部插件。各插件的界面测试最后会用 [english.mjs](english.mjs) 在英文界面里逐个点开页面，检查漏译和横向溢出，`TEXTS=1` 列出仍含中文的文字。清单的英文名称、说明和更新日志写在 `locales.en`。

## 准备

将本仓库和 [anypath](https://github.com/anypath-org/anypath) 克隆到同一父目录，测试和打包都要用到主仓库的工具。在主仓库运行 `pnpm install --frozen-lockfile`、`pnpm --dir web install --frozen-lockfile` 和 `pnpm --dir web run build`。界面需要 Node.js 22.18+，程序需要 Go（版本见各目录 `go.mod`），截图插件需要 Rust。

`node --experimental-strip-types check.mjs` 检查全部清单的格式、权限和图标。下文「主仓库 openspec/…」的需求文档在 [anypath](https://github.com/anypath-org/anypath/tree/main/openspec)。

## 文件（AnyPath 1.0.10-beta.26 起）

官方原生插件「文件」（`org.anypath.business.files` 2.0.0 起），由原「文件管理」（网页插件）和「文件服务」（原生插件 `org.anypath.business.fileservice`）合并而成，清单声明 `replaces` 接管文件服务的共享设置。

- [files](files/)：界面。服务名和文案在 `product.js`，`main.js`、`logic.js`、`style.css` 与「网盘」共用，改动后两个插件的测试都要运行。浏览、预览、下载账号内设备共享的文件夹；电脑和浏览器还能上传（8 MiB 分块、断点续传、同名时覆盖/保留两者/跳过）、新建文件夹、改名和删除；Android 只读。本机运行插件程序时（`anypath.ready` 的 `local` 为真），左侧多出「本机」：「我共享的」设置共享文件夹（只读或读写，`local.js`，只经本机通道），「同步到本机」管理同步任务（`sync.js`）。本机设置可以有多页：左侧 `#local-nav .local-page[data-page]` 每个按钮一页，`#local [data-local]` 只在对应页显示，没有 `data-local` 的部分（如网盘的设置页）各页都显示。清单声明全部 `platforms`，Android 和浏览器只安装界面。
- [files-service](files-service/)：程序，Go 只用标准库。把共享文件夹作为设备服务 `files` 提供给同账号的其他设备；远程删除和覆盖直接生效，没有回收站（2.3.0 起；早期版本留下的 `.anypath-trash` 在启动时删除）。服务器用 `anypath-agent plugin exec org.anypath.business.files share add [--rw] 名称 路径`。首次运行时以只读方式导入旧版内置共享。

测试：`cd files-service && go test ./...`、`node files/test.mjs`；在主仓库根目录先 `pnpm --dir web run build`，再运行 `node ../plugins/files/browser.test.mjs`（会构建并运行真实的程序）和 `node ../plugins/files/local.test.mjs`（本机共享，隔离框架内不能依赖表单提交）。

构建：在主仓库根目录运行 `node ../plugins/files/build.mjs programs <目录>` 交叉编译五个目标，签名程序后运行 `node --experimental-strip-types ../plugins/files/build.mjs manifest <目录>` 生成清单，再用官方密钥签名并上传，步骤见主仓库 docs/releasing.md。需要 AnyPath 1.0.10-beta.26 及以上；上架 2.0.0 时从注册表移除文件服务。

## 网盘（AnyPath 1.0.10-beta.27 起）

官方原生插件「网盘」（`org.anypath.business.drives`），需求与取舍见主仓库 `openspec/changes/drives-plugin`。在电脑上添加 PikPak、S3、SMB、WebDAV，浏览和传输文件。1.2.0 起只在添加网盘的电脑上使用：服务请求须带本机界面才拿得到的钥匙（`view.key`），其他设备得到「不存在」。1.2.1 起不申请 `services` 权限，需要 1.0.10-beta.29 及以上的客户端。1.1.0 起可把网盘目录自动下载到本机文件夹，需求与取舍见 `openspec/changes/drives-download`。1.4.0 起「与网盘保持一致」没有本地回收站，替换和删除直接生效，早期留下的 `.anypath-trash` 在启动时删除。

- [drives](drives/)：界面。`assemble.mjs` 取 `files/` 的共用部分，换上自己的文案（`product.js`）和设置页（`local.html`、`local.js`、`local.css`）。
- [drives-service](drives-service/)：程序，内置 rclone 库，只编入四种类型。账号加密保存，密钥在 Windows、macOS 的系统凭据库，Linux 为数据目录中的 `key` 文件；不读写用户自己的 rclone 配置。服务器用 `anypath-agent plugin exec org.anypath.business.drives add [--rw] [--direct] 名称 类型 [选项=值…]`，不带参数运行 `add` 会列出各类型的选项。`sddl/` 是空实现，用来替换 LGPL 许可的同名依赖。

测试：`cd drives-service && go test ./...`（SMB 需真实服务器：`DRIVES_SMB=主机:端口,用户,密码,共享`，共享应为空）；在主仓库根目录运行 `node ../plugins/drives/local.test.mjs`、`node ../plugins/drives/downloads.test.mjs` 和 `node ../plugins/drives/browser.test.mjs`（后者需先构建 `web/dist`）。PikPak 没有自动测试，要用真实账号手动验证。

升级 rclone 或其他依赖后运行 `node drives-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖。构建步骤与「文件」相同，命令换成 `../plugins/drives/build.mjs`。

## 代理启动

官方原生插件「代理启动」（`org.anypath.business.launcher`），需求与取舍见主仓库 `openspec/changes/proxy-launcher`。让 Codex、Discord 等应用经 HTTP 代理启动，并在桌面创建走代理的快捷方式。1.0.3 已签名上架（1.0.2 起图标为 `rocket`，需要 AnyPath 1.0.10-beta.33 及以上），清单见 [manifests](manifests/org.anypath.business.launcher.json)。只带 Windows x64 和 macOS 两种架构的程序，其他平台显示「不支持本机」。不发布设备服务，不申请权限。

- [launcher](launcher/)：界面。代理地址、应用列表（启动、桌面快捷方式、修改、移除）、添加应用或终端的表单，全部经本机通道 `anypath.local`。1.0.1 起应用名称前显示图标：程序取出 PNG（macOS 用 `sips` 转换应用的 `.icns`，没有时取访达显示的图标；Windows 从程序文件提取），缓存在数据目录的 `icons/`，以 data 地址交给界面。
- [launcher-service](launcher-service/)：程序，Go 只用标准库。应用和地址存在数据目录的 `launcher.json`。启动时给 Electron、Chromium 内核的应用加 `--proxy-server`（1.0.3 起按内核必带的文件判断：`app.asar`、Info.plist 的 Electron 键、渲染辅助进程、`icudtl.dat`、`.pak`，框架改名也能识别；已添加但没开启动参数的这类应用在列表中提示），并设置 `HTTP_PROXY` 等环境变量；Squirrel 安装的应用（Windows 上的 Discord）经 `Update.exe --process-start-args` 传参；macOS 用 `open --env … --args …`。程序每次启动把自己复制到数据目录的 `bin/`，桌面快捷方式运行这份副本的 `run 应用编号`，所以升级后仍可用，AnyPath 不必在运行。插件里没填地址时沿用宿主交给程序的 `HTTPS_PROXY`，没有地址就不启动。命令行和脚本的生成是纯函数（`win.go`、`mac.go`），系统调用在 `system_windows.go`、`system_darwin.go`。

测试：`cd launcher-service && go test ./...`，另用 `GOOS=windows go vet ./...`、`GOOS=darwin go vet ./...` 检查两个平台的代码；在主仓库根目录运行 `node ../plugins/launcher/local.test.mjs`（以 `-tags fake` 构建程序，不启动任何应用，把要做的事写进 `fake.log`）。真实的启动、退出重开、快捷方式和图标只能在 Windows、macOS 真机上验证。

构建步骤与「文件」相同，命令换成 `../plugins/launcher/build.mjs`；只构建三个目标，Windows 程序不带控制台窗口（`native.mjs` 的 `only`、`gui`）。

## 截图（AnyPath 1.0.11 起）

官方原生插件「截图」（`org.anypath.business.screenshot`），需求与取舍见主仓库 `openspec/changes/screenshot-plugin`。在 Windows x64 和 macOS 上用快捷键截取区域、窗口、全屏和长页面，直接标注后复制或保存。只申请 `hotkeys` 权限，需要 1.0.11-beta.5 及以上的客户端。macOS arm64 从 1.0.1 起以临时签名试用，更新后可能要重新允许录屏；Developer ID 证书下来后换正式签名。

- [screenshot](screenshot/)：界面。截图按钮、快捷键（显示当前按键，经宿主窗口修改）、保存目录和格式、最近保存的截图、录屏权限说明，全部经本机通道 `anypath.local`。
- [screenshot-service](screenshot-service/)：程序，用 Rust 写。选区、标注和长截图都在它自己的窗口里。`stitch.rs`（长截图拼接）、`annotate.rs`（标注）、`editor.rs`（选区与编辑的状态）不依赖系统，系统调用在 `sys/`。Linux 部分只供自测，不发行。长截图由用户自己滚动，对不上时提示往回滚，不猜。

测试：`cd screenshot-service && cargo test`，另用 `cargo clippy --target x86_64-pc-windows-gnu` 检查 Windows 代码；在主仓库根目录运行 `xvfb-run -a node ../plugins/screenshot/local.test.mjs`（界面和真实的程序）。`screenshot/system.test.mjs` 在真实桌面上截取浏览器里的条码页面并逐行核对，由 [Screenshot 工作流](.github/workflows/screenshot.yml)在 Windows 和 macOS 虚拟机上运行；要用 `drive` 功能构建程序，发行的程序不带它。多显示器、缩放比例、中文输入法和 macOS 首次授权只能在真机上验证。

改动依赖后运行 `node screenshot-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖；`screenshot licenses` 显示全文。构建步骤与「文件」相同，命令换成 `../plugins/screenshot/build.mjs`：Linux 上得到 Windows 程序，macOS 的两个从 Screenshot 工作流的工件 `macos-programs` 取；只发部分平台时设 `TARGETS=windows-x64`。

## 表情包（AnyPath 1.0.13 起）

官方原生插件「表情包」（`org.anypath.business.stickers`），需求与取舍见主仓库 `openspec/changes/stickers-plugin`。在 Windows x64 和 macOS 上收藏图片，按快捷键打开小窗口，按名称、标签或图上的文字查找，复制后到聊天窗口粘贴。图片只存在本机。

- [stickers](stickers/)：插件页。导入、批量标签、改名、删除和快捷键，经本机通道 `anypath.local`。
- [stickers-service](stickers-service/)：程序，用 Rust 写，窗口的做法与「启动器」相同。`library.rs`（保管）、`pictures.rs`（格式、缩略图、动图）、`search.rs`（查找）、`view.rs`（画面与输入）不依赖系统，系统调用在 `sys/`：动图复制为文件，识别文字用 Windows OCR 和 macOS Vision。Linux 部分只供自测。

测试：`cd stickers-service && cargo test`，另用 `cargo clippy --target x86_64-pc-windows-gnu` 检查 Windows 代码；在主仓库根目录运行 `xvfb-run -a node ../plugins/stickers/local.test.mjs`。`stickers/system.test.mjs` 由 [Stickers 工作流](.github/workflows/stickers.yml)在 Windows 和 macOS 虚拟机上用真实按键收藏、复制，并粘贴到另一个应用。各聊天软件粘贴动图的效果只能在真机上确认。构建与许可清单的做法和「截图」相同。

## 邮箱（AnyPath 1.0.11 起）

官方原生插件「邮箱」（`org.anypath.business.mail`），需求与取舍见主仓库 `openspec/changes/mail-plugin`。在电脑上用 IMAP 和 SMTP 收发多个邮箱，新邮件时显示系统通知。邮件留在邮箱服务器，程序只保存账号，密码加密，密钥在 Windows、macOS 的系统凭据库，Linux 为数据目录中的 `key` 文件。只申请 `notifications` 权限，需要 1.0.11-beta.6 及以上的客户端。

- [mail](mail/)：界面。`main.js` 是文件夹、列表、看信、账号和设置，`compose.js` 是写信和草稿。邮件的 HTML 先由程序按白名单清理，再放进影子树显示。
- [mail-service](mail-service/)：程序，Go。`box.go` 是界面操作用的连接，`watch.go` 是每个收件箱等新邮件的连接，`html.go` 清理 HTML，`compose.go` 写信和发送，`oauth.go` 是 Outlook 登录。`microsoft.txt` 填微软应用的编号（公共客户端，不是秘密）；为空时界面说明 Outlook 暂不可用。

测试：`cd mail-service && go test ./...`，另用 `GOOS=windows go vet ./...`、`GOOS=darwin go vet ./...` 检查两个平台的代码；在主仓库根目录运行 `node ../plugins/mail/local.test.mjs`（以 `-tags fake` 构建程序，邮箱和微软登录是本机的模拟服务 `fakemail`，网址写进文件而不打开）。各家邮箱的差异、系统通知和钥匙串只能用真实账号在真机上验证。

改动依赖后运行 `node mail-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖。构建步骤与「文件」相同，命令换成 `../plugins/mail/build.mjs`。

## 终端（AnyPath 1.0.11 起）

官方原生插件「终端」（`org.anypath.business.terminal`），需求与取舍见主仓库 `openspec/changes/terminal-plugin`。在 Windows、macOS（和 Linux）电脑上使用本机的 shell：标签、分屏、搜索、常用命令、启动目录、走代理、命令跑完提醒，1.1.0 起可保存服务器并用系统的 `ssh` 连接（需求见 `openspec/changes/terminal-remote`）。打开后先是首页，可搜索、选择或直接输入地址连接。会话在程序里，切到别的页面后继续运行，退出 AnyPath 时结束。只申请 `notifications` 权限，需要 1.0.11-beta.7 及以上的客户端。

- [terminal](terminal/)：界面。`main.js` 是标签、分屏、输入输出、菜单和搜索，`settings.js` 是设置和常用命令，`themes.js` 是配色，`files.js` 是和服务器传文件。`vendor.js`、`vendor.css` 是 xterm.js 和附加组件，由 `vendor.mjs` 按 `package-lock.json` 的版本打包：先 `npm --prefix terminal ci`，再在主仓库根目录运行 `node ../plugins/terminal/vendor.mjs`（`--check` 只核对）。
- [terminal-service](terminal-service/)：程序，Go。`pty_unix.go` 和 `pty_windows.go`（ConPTY）是两种系统的伪终端，`output.go` 保留最近的输出供界面回来时重放，`session.go` 是会话，`shells.go` 是环境和代理，`remote.go` 是远程连接：校验地址、读取 `~/.ssh/config`、找出文件夹里的私钥（只给界面文件名）、拼 ssh 参数和分配 tmux 会话名；`files.go` 传文件：另开一条 ssh 走 SFTP（`github.com/pkg/sftp`），改动依赖后运行 `node terminal-service/licenses.mjs`。

测试：`cd terminal-service && go test ./...`，Windows、macOS、Linux 由 Native programs 工作流运行；在主仓库根目录运行 `node ../plugins/terminal/local.test.mjs`（真实的程序和 bash，ssh 是假的）。远程连接的程序测试在 Linux 上启动真实的 sshd 和 tmux，没有安装时跳过；可把两者的软件包解到一个目录，用 `ANYPATH_TEST_ROOT=<目录>` 指定。打字手感、中文输入法、系统快捷键和 WSL 只能在真机上验证。

改动依赖后运行 `node terminal-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖。构建步骤与「文件」相同，命令换成 `../plugins/terminal/build.mjs`。

## 模型价格（AnyPath 1.0.11 起）

官方网页插件「模型价格」（`org.anypath.business.models`），需求与取舍见主仓库 `openspec/changes/models-plugin`。主要厂商的官方价、同一模型在各平台的报价、按用量估算每月费用，收藏经 `sync` 同步。自带图标，需要 1.0.11-beta.16 及以上。

- [models](models/)：`logic.js` 是纯函数（整理 models.dev 的数据、官方价、分档、估算和缓存），主要厂商与它们的平台列在开头的 `VENDORS`，新增厂商改这里；`main.js` 是界面；`sample.mjs` 是两个测试共用的数据。

测试：`node models/test.mjs [api.json]`（给出 models.dev 的 `api.json` 时另外列出真实数据整理的结果）；在主仓库根目录运行 `node ../plugins/models/browser.test.mjs`（`SHOTS=<目录>` 保存截图）。

## 番茄钟（AnyPath 1.0.11 起）

官方网页插件「番茄钟」（`org.anypath.business.pomodoro`），需求与取舍见主仓库 `openspec/changes/pomodoro-plugin`。专注与休息交替计时（默认 25/5/15 分钟、每 4 个专注一次长休，可设自动开始），账号内所有设备共用一个计时，按服务器时间各自显示。权限为 `sync`、`background`、`notifications`、`hotkeys`；电脑上的后台实例处理全局快捷键（「开始/暂停」`Ctrl+Alt+P`、「跳过」`Ctrl+Alt+O`，macOS 为 ⌃⌥P、⌃⌥O）并在本机是最后操作的设备时预约到点提醒。手机和浏览器能查看和操作，不提醒。

- [pomodoro](pomodoro/)：`logic.js` 是纯函数（状态解析、`derive` 推进、各项操作、提醒和统计），`main.js` 按 `anypath.ready` 的 `background` 分为页面和后台两种运行方式。同步数据格式见设计文档「番茄钟的状态模型」。

测试：`node pomodoro/test.mjs`；在主仓库根目录运行 `node ../plugins/pomodoro/browser.test.mjs`（模拟宿主：几台设备共享一份同步数据、后台实例、时钟偏差、同时操作、离线；`SHOTS=<目录>` 保存浅色、深色和 360 宽截图）。在真实宿主里的后台实例、快捷键和通知接口由主仓库 `web/plugin-background.test.mjs` 覆盖；真机上的快捷键与系统通知需在 Windows、macOS 上验证。打包与汇率计算器相同：`node --experimental-strip-types ../plugins/web.mjs pomodoro <输出>`。

## 汇率计算器（AnyPath 1.0.10 起）

源码在 [currency](currency/)，是网页视图插件。汇率来自 `https://anypath.org/data/rates.json`（由 infrastructure 仓库的 rates 定时任务生成）。在主仓库根目录运行 `node ../plugins/currency/test.mjs` 和 `node ../plugins/currency/browser.test.mjs`（后者需先 `pnpm --dir web run build`），用 `node --experimental-strip-types ../plugins/web.mjs currency <输出>` 打包。

## 云资源（AnyPath 1.0.11 起）

官方原生插件「云资源」（`org.anypath.business.clouds`），需求与取舍见主仓库 `openspec/changes/clouds-plugin`。在电脑上查看阿里云和谷歌云的服务器、费用和余额，只调用查询接口；密钥加密保存在本机，加密密钥在 Windows、macOS 的系统凭据库，Linux 为数据目录中的 `key` 文件。配置同步默认关闭，开启后端到端加密，用 AnyPath 保管的同步密钥。申请 `notifications`、`sync` 和 `secret` 权限，1.7.0 起需要 1.0.13 及以上的客户端。

- [clouds](clouds/)：界面。`main.js` 是总览、服务器和费用，`settings.js` 是账号、提醒和同步。同步时页面请 AnyPath 加密解密（`anypath.secret`），经 `anypath.sync` 搬运，合并在程序里。
- [clouds-service](clouds-service/)：程序，Go 只用标准库、go-keyring 和代理解析。`aliyun.go`、`google.go` 列出了会调用的全部接口，新增接口必须是只读的；`data.go` 定时读取并缓存结果，`load.go` 在打开某台服务器时读取正在看的那一组监控（不在后台读取，一分钟内不重复读），`alert.go` 判断提醒，`sync.go` 是同步的格式与合并。

测试：`cd clouds-service && go test ./...`（含阿里云签名的官方示例），另用 `GOOS=windows go vet ./...`、`GOOS=darwin go vet ./...` 检查两个平台的代码；在主仓库根目录运行 `node ../plugins/clouds/local.test.mjs`（以 `-tags fake` 构建程序，两家云是本机的模拟服务 `fakecloud`）。真实账号的权限、账单口径、系统通知和钥匙串只能在真机上验证。

改动依赖后运行 `node clouds-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖。构建步骤与「文件」相同，命令换成 `../plugins/clouds/build.mjs`。

## 域名（AnyPath 1.0.11 起）

官方原生插件「域名」（`org.anypath.business.domains`），需求与取舍见主仓库 `openspec/changes/domains-plugin`。在电脑上查域名能不能注册、比较各注册商的价格、收藏域名。不申请权限；图标是清单自带的图形，需要 1.0.11-beta.16 及以上的客户端。

- [domains](domains/)：界面，查询、详情和收藏都在 `main.js`。
- [domains-service](domains-service/)：程序，Go。`name.go` 识别输入和后缀，`lookup.go` 向注册局查询（RDAP，没有时用 WHOIS）并排队，`whois.go` 认 WHOIS 的回答，`price.go` 读哪煮米的价格。认不出的回答一律算没查到，不能猜成可注册；.cn 的注册局会断开并发的连接，要逐个查。`rdap.json` 是 IANA 的服务器名单，发版前运行 `node domains-service/rdap.mjs` 更新。

测试：`cd domains-service && go test ./...`，`testdata/whois` 是各注册局的真实回答；`REAL=1 go test -run TestReal -v .` 查询真实的注册局和价格服务，不要连续运行。在主仓库根目录运行 `node ../plugins/domains/local.test.mjs`（以 `-tags fake` 构建程序，网络是模拟的 `fakenet`）。

改动依赖后运行 `node domains-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖。构建步骤与「文件」相同，命令换成 `../plugins/domains/build.mjs`。

## RSS 阅读（AnyPath 1.0.11 起）

官方原生插件「RSS 阅读」（`org.anypath.business.rss`），需求与取舍见主仓库 `openspec/changes/rss-plugin`。文章由电脑或服务器上的程序抓取，手机和浏览器经设备服务 `rss` 向在线的电脑读取；订阅、已读和收藏经 `sync` 同步。

- [rss](rss/)：界面。`logic.js` 合并和压缩同步数据、读写 OPML，`article.js` 过滤正文，`main.js` 是页面。
- [rss-service](rss-service/)：程序，Go。`parse.go` 读 RSS、Atom、JSON Feed 和各种编码，`fetch.go` 抓取并查找订阅源，`cache.go` 缓存，`service.go` 是接口和对其他设备的限制（不替它们访问内网地址），`discover.go` 预览订阅源和查 Feedly。
- 「发现」的目录写在 `rss/catalog.txt`，改动后和每次发版前在 `rss-service` 运行 `CATALOG=1 go test -run TestCatalog -v .`：逐个抓取，去掉抓不到和一年没更新的，生成 `rss/catalog.js`。

测试：`cd rss-service && go test ./...`；`node rss/test.mjs`；在主仓库根目录运行 `node ../plugins/rss/browser.test.mjs`（以 `-tags fake` 构建程序，网站是模拟的）。

## 端口转发（AnyPath 1.0.11 起）

官方原生插件「端口转发」（`org.anypath.business.forward`），需求、协议与取舍见主仓库 `openspec/changes/forward-plugin`。每台设备自己指定向同账号的其他设备开放哪些端口，默认都不开放；使用的一方在 `127.0.0.1` 上监听。服务器上用命令行：

```
anypath-agent plugin exec org.anypath.business.forward open --http 8080 后台
anypath-agent plugin exec org.anypath.business.forward list
anypath-agent plugin exec org.anypath.business.forward close <编号>
```

- [forward](forward/)：界面。
- [forward-service](forward-service/)：程序，Go。`serve.go` 是开放端口的一方，`use.go` 是使用的一方，`frame.go` 是下行的分段格式，`store.go` 保存设置。

测试：`cd forward-service && go test -race ./...`；在主仓库根目录运行 `node ../plugins/forward/local.test.mjs`（两个真实程序，设备通道是模拟的）；主仓库的 `scripts/files-smoke.mjs` 经真实的空间服务端转发。

## 网络工具箱（AnyPath 1.0.11 起）

官方原生插件「网络工具箱」（`org.anypath.business.nettools`），需求与取舍见主仓库 `openspec/changes/nettools-plugin`。比较代理和直连的出口 IP 与网站耗时，查 IP 的位置和服务商，测延迟、丢包、DNS 和网速。

- [nettools](nettools/)：界面。
- [nettools-service](nettools-service/)：程序，Go。`web.go` 查出口 IP 和网站，`ping*.go` 用不需要管理员权限的 ICMP，不行时改用 TCP，`dns.go` 直接向各解析服务器查询，`speed.go` 测速：国内用苹果的 `mensura.cdn-apple.com`（macOS 的 networkQuality 用的那个），国外和代理用 Cloudflare，它会限制过大的请求，所以每次只取 1 MB。

测试：`cd nettools-service && go test ./...`，`REAL=1 go test -run TestReal -v .` 用真实的测速点；在主仓库根目录运行 `node ../plugins/nettools/local.test.mjs`（以 `-tags fake` 构建程序，网络是模拟的）。

这三个原生插件改动依赖后，运行各自 `<名称>-service/licenses.mjs` 更新许可清单，它会拒绝 GPL/LGPL 依赖。构建步骤与「文件」相同。

## 两步验证器（AnyPath 1.0.13 起）

官方网页插件「两步验证器」（`org.anypath.business.authenticator`），需求与取舍见主仓库 `openspec/changes/authenticator-plugin`。账号由 AnyPath 加密保存在本机，可选用账号的同步密钥加密后同步，插件拿不到密钥（主仓库 `openspec/changes/sync-key`）。电脑和 Android 可用，浏览器不行。可从其他验证器导入每行一个链接的文本和 Chrome 扩展 Authenticator 不加密的 JSON。

- [authenticator](authenticator/)：`logic.js` 是验证码、链接和导出二维码的解析、合并，都是纯函数；`main.js` 是界面和同步。

测试：在主仓库根目录运行 `node ../plugins/authenticator/test.mjs`（RFC 4226、6238 的测试向量）和 `node --experimental-strip-types ../plugins/authenticator/browser.test.mjs`。

## 开发工具箱（AnyPath 1.0.11 起）

官方网页插件「开发工具箱」（`org.anypath.business.devtools`），需求与取舍见主仓库 `openspec/changes/devtools-plugin`。内容只在本机处理，不联网，也不保存输入的内容。

- [devtools](devtools/)：`json.js`、`time.js`、`codec.js`、`regex.js` 和 `qr.js` 是纯函数，`main.js` 是界面。正则用自己的引擎并限制步数，因为浏览器的正则一旦卡住，页面里没有办法停下它；二维码也是自己生成的。

测试：在主仓库根目录运行 `node ../plugins/devtools/test.mjs`（与浏览器引擎、Node 和独立的识别库对照）和 `node ../plugins/devtools/browser.test.mjs`。

## 发布

由维护者进行：递增清单版本，用官方密钥签名，把签名包加入 registry 仓库的 `history/<标识>-<版本>.json`，运行两侧的 `check.mjs`。完整步骤见主仓库 [docs/releasing.md](https://github.com/anypath-org/anypath/blob/main/docs/releasing.md)。已发布的版本不再修改。
