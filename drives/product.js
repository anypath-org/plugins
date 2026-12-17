// 「网盘」的服务名与文案，供与「文件」共用的 main.js 使用。
// 网盘只在添加它的电脑上使用：own 从设备中只留下本机，并取得本机程序的钥匙，
// 没有钥匙的请求（来自其他设备）程序一律回答不存在。
const trashes = (share) => share.type === "pikpak";
const product = {
  name: "网盘",
  service: "drives",
  icon: "cloud",
  local: "本机网盘",
  async own(list) {
    const r = await anypath.local("drives", { method: "GET" });
    const body = JSON.parse(r.body);
    if (r.status !== 200) throw Error(body.error);
    serviceRoot = "v1/" + body.key + "/";
    // 与空间服务器断开时本机仍可用。
    return list.filter((d) => d.self).map((d) => ({ ...d, online: true, services: ["drives"] }));
  },
  choose: "选择左侧的网盘",
  offline: "本机网盘程序没有响应",
  noShares: "还没有添加网盘，在下方「本机网盘」添加。",
  noDevices: (hasLocal) => (hasLocal ? "本机设备尚未就绪，请稍候。" : "网盘只能在 Windows、macOS 或 Linux 电脑上使用。请确认本插件在这台电脑上已启用并正在运行。"),
  noMesh: "此空间未启用设备组网，暂时不能浏览网盘里的文件。「本机网盘」中的自动下载不受影响。",
  gone: (name) => "「" + name + "」已移除或改名",
  overwrite: (share) => (trashes(share) ? "覆盖会替换网盘中的原文件。" : "覆盖会替换网盘中的原文件，无法找回。"),
  remove: (e, share) =>
    trashes(share)
      ? "删除后进入 PikPak 的回收站，可在 PikPak 中找回。"
      : (e.dir ? "文件夹及其中所有文件会从网盘直接删除，" : "文件会从网盘直接删除，") + "无法找回。",
  removed: (share) => (trashes(share) ? "已移入 PikPak 回收站" : "已从网盘删除"),
};
