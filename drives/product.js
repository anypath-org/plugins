// 「网盘」的服务名与文案，供与「文件」共用的 main.js 使用。
// 网盘只在添加它的电脑上使用：own 从设备中只留下本机，并取得本机程序的钥匙，
// 没有钥匙的请求（来自其他设备）程序一律回答不存在。
const trashes = (share) => share.type === "pikpak";
const product = {
  name: tr("网盘"),
  service: "drives",
  icon: "cloud",
  local: tr("本机网盘"),
  async own(list) {
    const r = await anypath.local("drives", { method: "GET" });
    const body = JSON.parse(r.body);
    if (r.status !== 200) throw Error(said(body.error));
    serviceRoot = "v1/" + body.key + "/";
    // 与空间服务器断开时本机仍可用。
    return list.filter((d) => d.self).map((d) => ({ ...d, online: true, services: ["drives"] }));
  },
  choose: tr("选择左侧的网盘"),
  offline: tr("本机网盘程序没有响应"),
  noShares: tr("还没有添加网盘，在下方「本机网盘」添加。"),
  noDevices: (hasLocal) => (hasLocal ? tr("本机设备尚未就绪，请稍候。") : tr("网盘只能在 Windows、macOS 或 Linux 电脑上使用。请确认本插件在这台电脑上已启用并正在运行。")),
  noMesh: tr("此空间未启用设备组网，暂时不能浏览网盘里的文件。「本机网盘」中的自动下载不受影响。"),
  gone: (name) => tr("「{0}」已移除或改名", name),
  overwrite: (share) => (trashes(share) ? tr("覆盖会替换网盘中的原文件。") : tr("覆盖会替换网盘中的原文件，无法找回。")),
  remove: (e, share) =>
    trashes(share)
      ? tr("删除后进入 PikPak 的回收站，可在 PikPak 中找回。")
      : e.dir ? tr("文件夹及其中所有文件会从网盘直接删除，无法找回。") : tr("文件会从网盘直接删除，无法找回。"),
  removed: (share) => (trashes(share) ? tr("已移入 PikPak 回收站") : tr("已从网盘删除")),
};
