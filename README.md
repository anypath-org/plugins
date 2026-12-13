# AnyPath 官方插件

- [随手记](manifests/org.anypath.notes.json)　随手记录灵感，内容仅保存在当前设备。
- [计数器](manifests/org.anypath.counter.json)　用加减按钮记录今天的完成次数。
- [乘法计算器](manifests/org.anypath.multiply.json)　离线运行的 32 位整数计算工具。
- [设备概况](manifests/org.anypath.device.json)　查看下载设备状态和任务数量。
- [导入统计](manifests/org.anypath.digest.json)　统计数据看板最近的记录数量。

运行 `node --experimental-strip-types check.mjs` 检查 SDK v1、v2 清单格式和权限。签名打包参见 plugin-template，签名包和目录保存在 registry。运行视图由主应用提供。

## 独立业务包

从 AnyPath 1.0.2 开始，以下六个 SDK v2 包默认安装，可单独升级、回滚或卸载。

| 清单 | 功能 |
|---|---|
| [PikPak](manifests/org.anypath.business.cloud.json) | 刷新网盘，发起下载 |
| [本地文件](manifests/org.anypath.business.local.json) | 搜索、预览和另存 |
| [下载任务](manifests/org.anypath.business.tasks.json) | 进度、重试和最近任务 |
| [数据看板](manifests/org.anypath.business.records.json) | 导入记录和首页摘要 |
| [文件同步](manifests/org.anypath.business.sync.json) | Syncthing 配置说明 |
| [按键重映射](manifests/org.anypath.business.shortcuts.json) | Windows 全局快捷键和默认键位，1.0.3 起使用独立侧栏入口 |

发布单个包时递增清单版本，在 plugin-template 仓库用 sdk/sign.mjs pack 和业务发布者密钥签名，更新 registry 仓库的 v2/packages 和 v2/registry.json，运行两侧 check.mjs。网站构建会合并新旧目录。客户端离线快照仅在需要调整默认版本时更新，已安装空间保留用户选择。
