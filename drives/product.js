// 「网盘」的服务名与文案，供与「文件」共用的 main.js 使用。
const trashes = (share) => share.type === "pikpak";
const product = {
  name: "网盘",
  service: "drives",
  icon: "cloud",
  local: "本机网盘",
  choose: "选择左侧的网盘",
  noShares: "还没有添加网盘",
  noDevices: (hasLocal) =>
    hasLocal
      ? "还没有网盘。在下方「本机网盘」添加，或在其他电脑上安装「网盘」。"
      : "还没有网盘。在一台电脑上安装「网盘」，在「本机网盘」中添加，之后就能在这里使用。",
  gone: (name) => "「" + name + "」已移除或改名",
  overwrite: (share) => (trashes(share) ? "覆盖会替换网盘中的原文件。" : "覆盖会替换网盘中的原文件，无法找回。"),
  remove: (e, share) =>
    trashes(share)
      ? "删除后进入 PikPak 的回收站，可在 PikPak 中找回。"
      : (e.dir ? "文件夹及其中所有文件会从网盘直接删除，" : "文件会从网盘直接删除，") + "无法找回。",
  removed: (share) => (trashes(share) ? "已移入 PikPak 回收站" : "已从网盘删除"),
};
