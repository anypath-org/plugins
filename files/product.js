// 「文件」的服务名与文案。main.js 与「网盘」共用，两者的差异都在这里和 local.js。
const product = {
  name: "文件",
  service: "files",
  icon: "dir",
  local: "本机共享",
  choose: "选择左侧的共享文件夹",
  noShares: "没有共享文件夹",
  noDevices: (hasLocal) =>
    hasLocal
      ? "其他设备还没有共享文件。在其他电脑上安装「文件」并添加共享文件夹；本机的共享在下方「本机共享」设置。"
      : "还没有设备共享文件。在要共享文件的电脑上安装「文件」，在「本机共享」中添加文件夹。",
  gone: (name) => "「" + name + "」已停止共享",
  overwrite: () => "覆盖时原文件进入共享设备的回收站。",
  remove: (e, share, device) =>
    "删除后可在共享设备「" + device.name + "」上打开「文件」→「本机共享」，从回收站找回，保留 30 天。",
  removed: (share, device) => "已移入「" + device.name + "」的回收站",
};
