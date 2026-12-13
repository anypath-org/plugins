# AnyPath 官方插件

- [随手记](manifests/org.anypath.notes.json)　随手记录灵感，内容仅保存在当前设备。
- [计数器](manifests/org.anypath.counter.json)　用加减按钮记录今天的完成次数。
- [乘法计算器](manifests/org.anypath.multiply.json)　离线运行的 32 位整数计算工具。
- [设备概况](manifests/org.anypath.device.json)　查看下载设备状态和任务数量。
- [导入统计](manifests/org.anypath.digest.json)　统计数据看板最近的记录数量。

运行 `node --experimental-strip-types check.mjs` 检查 SDK v1 清单格式和权限。签名打包参见 plugin-template，签名包和目录保存在 registry。运行视图由主应用提供。
