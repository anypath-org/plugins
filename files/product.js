// 「文件」的服务名与文案。main.js 与「网盘」共用，两者的差异都在这里和 local.js。
const product = {
  name: tr("文件"),
  service: "files",
  icon: "dir",
  local: tr("我共享的"),
  choose: tr("选择左侧的共享文件夹"),
  noShares: tr("没有共享文件夹"),
  noDevices: (hasLocal) =>
    hasLocal
      ? tr("其他设备还没有共享文件。在其他电脑上安装「文件」并添加共享文件夹；本机的共享在下方「我共享的」设置。")
      : tr("还没有设备共享文件。在要共享文件的电脑上安装「文件」，在「我共享的」中添加文件夹。"),
  gone: (name) => tr("「{0}」已停止共享", name),
  overwrite: () => tr("覆盖会替换原文件，无法找回。"),
  remove: (e, share, device) =>
    e.dir ? tr("文件夹及其中所有文件会从「{0}」上直接删除，无法找回。", device.name) : tr("文件会从「{0}」上直接删除，无法找回。", device.name),
  removed: (share, device) => tr("已从「{0}」删除", device.name),
};
