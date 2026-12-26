// 云资源：账号、提醒、同步。
const policy = JSON.stringify(
  { Version: "1", Statement: [{ Effect: "Allow", Action: ["ecs:DescribeRegions", "ecs:DescribeInstances", "swas-open:ListInstances", "bss:DescribeAcccount", "bss:QueryAccountBill"], Resource: "*" }] },
  null,
  2,
);

function field(label, props) {
  const input = el("input", { type: "text", autocomplete: "off", spellcheck: false, ...props });
  return { input, node: el("label", { className: "field" }, label, input) };
}

const guides = {
  aliyun: () => [
    el(
      "ol",
      {},
      el("li", { textContent: "在阿里云控制台打开「RAM 访问控制 → 权限策略 → 创建权限策略 → 脚本编辑」，粘贴下面的内容。它只允许查看，不能改动任何东西。" }),
      el("li", { textContent: "在「用户」里创建一个用户，访问方式选「使用永久 AccessKey 访问」，把 AccessKey ID 和 Secret 填到这里。" }),
      el("li", { textContent: "给这个用户授予刚才的策略。不要使用主账号的 AccessKey。" }),
    ),
    el("pre", { textContent: policy }),
    button("复制策略", () => copy(policy)),
  ],
  google: () => [
    el(
      "ol",
      {},
      el("li", { textContent: "在谷歌云控制台打开「IAM 和管理 → 服务账号」，创建一个服务账号。" }),
      el("li", { textContent: "授予它「Compute Viewer」。要看费用再加「BigQuery Job User」和「BigQuery Data Viewer」，并开启账单导出。" }),
      el("li", { textContent: "在服务账号的「密钥」页添加 JSON 密钥，下载后在这里选择。选好后可以删掉下载的文件。" }),
    ),
  ],
};

function editAccount(kind, a) {
  return dialog((a ? "修改" : "添加") + (kind === "aliyun" ? "阿里云" : "谷歌云"), (close) => {
    const name = field("名称", { value: a?.name || "", maxLength: 40, placeholder: kind === "aliyun" ? "阿里云" : "谷歌云" });
    const error = el("p", { className: "error", hidden: true });
    error.setAttribute("role", "alert");
    const direct = el("input", { type: "checkbox", checked: !!a?.direct });
    const parts = [];
    let values;
    if (kind === "aliyun") {
      const site = el("select", {}, el("option", { value: "cn", textContent: "国内站（aliyun.com）" }), el("option", { value: "intl", textContent: "国际站（alibabacloud.com）" }));
      site.value = a?.site || "cn";
      const key = field("AccessKey ID", { value: a?.key || "" });
      const secret = field("AccessKey Secret", { type: "password", autocomplete: "new-password", placeholder: a ? "不修改就留空" : "" });
      const low = field("余额低于多少时提醒（留空则不提醒）", { value: a?.low ? String(a.low / 1e6) : "", inputMode: "decimal" });
      parts.push(el("label", { className: "field" }, "站点", site), key.node, secret.node, low.node);
      values = () => ({ site: site.value, key: key.input.value, secret: secret.input.value, low: low.input.value });
    } else {
      let secret = "";
      const chosen = el("small", { textContent: a ? a.key + "（不修改就不用选）" : "还没有选择" });
      const projects = field("项目 ID（多个用逗号分开）", { value: (a?.projects || []).join(", "), placeholder: "默认为密钥所在的项目" });
      const table = field("账单数据表（一般留空，自动查找）", { value: a?.table || "", placeholder: "项目.数据集.gcp_billing_export_v1_…" });
      const file = el("input", {
        type: "file",
        accept: ".json,application/json",
        onchange: async () => {
          const f = file.files[0];
          if (!f) return;
          try {
            if (f.size > 65536) throw 0;
            secret = await f.text();
            chosen.textContent = JSON.parse(secret).client_email || "";
          } catch {
            secret = "";
            chosen.textContent = "这不是服务账号的 JSON 密钥文件";
          }
        },
      });
      parts.push(el("label", { className: "field" }, "服务账号的 JSON 密钥", file, chosen), projects.node, table.node);
      values = () => ({ secret, projects: projects.input.value, table: table.input.value });
    }
    const save = button(
      a ? "保存" : "添加",
      async () => {
        save.disabled = true;
        save.textContent = "正在验证…";
        error.hidden = true;
        try {
          await call("account/save", { kind, id: a?.id || "", name: name.input.value, direct: direct.checked, ...values() });
          close(true);
          await load();
          syncNow();
        } catch (e) {
          error.textContent = e.message;
          error.hidden = false;
          save.disabled = false;
          save.textContent = a ? "保存" : "添加";
        }
      },
      "primary",
    );
    const body = el(
      "div",
      { className: "body" },
      el("details", { open: !a }, el("summary", { textContent: "怎样得到只读密钥" }), ...guides[kind]()),
      name.node,
      ...parts,
      state.proxied || a?.direct ? el("label", { className: "tick" }, direct, "这个账号不走代理（只对本机有效）") : null,
      error,
      el("div", { className: "row end" }, button("取消", () => close(false)), save),
    );
    body.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && e.target.matches("input:not([type=file])") && !save.disabled) save.click();
    });
    return body;
  });
}

async function removeAccount(a) {
  const more = state.sync.on ? "开启了同步的其他电脑也会移除它。" : "";
  if (!(await ask("移除「" + a.name + "」？", "本机保存的密钥、备注和费用记录会删除，云上的资源不受影响。" + more, "移除", "danger"))) return;
  try {
    await call("account/remove", { id: a.id });
    await load();
    syncNow();
  } catch (e) {
    failed(e);
  }
}

// ---- 同步 ----
// 加密解密都在本机程序里，页面只在程序和空间服务器之间搬运密文。

const sync = { running: false, again: false, state: "", error: "", time: 0 };
const troubles = {
  old: "空间服务器上的同步数据比本机见过的旧，没有采用。可能是服务器从备份恢复过。",
  empty: "空间服务器上的同步数据已被清空，本机的配置没有变。",
  locked: "同步数据换过密钥，这台电脑打不开。请输入新的同步密钥，或关闭同步。",
};

async function syncNow(force = false) {
  if (!state.sync.on) return;
  if (sync.running) {
    sync.again = true;
    return;
  }
  sync.running = true;
  try {
    let doc = await anypath.sync.get();
    if (doc.offline) throw Error("连不上空间服务器，下次打开时再同步");
    for (let i = 0; ; i++) {
      const p = await call("sync/pull", { value: doc.value, revision: doc.revision, force });
      sync.state = p.state;
      if (p.state !== "ok" || !p.write) break;
      const r = await anypath.sync.set(p.write, p.revision);
      if (r.ok) {
        await call("sync/written", { seq: p.seq });
        break;
      }
      if (i === 5) throw Error("另一台电脑也在修改，稍后再同步");
      doc = r;
    }
    sync.error = "";
    sync.time = Date.now();
  } catch (e) {
    sync.error = e.message || "同步失败";
  }
  sync.running = false;
  await load().catch(() => {});
  if (sync.again) {
    sync.again = false;
    syncNow();
  }
}
anypath.sync?.onChange(() => syncNow());

const showKey = (key) =>
  dialog("同步密钥", (close) =>
    el(
      "div",
      { className: "body" },
      el("p", { textContent: "把它抄下来或存进密码管理器。在另一台电脑登录同一个 AnyPath 账号，安装「云资源」后输入一次即可。" }),
      el("div", { className: "secret", id: "sync-key", textContent: key }),
      hint("AnyPath 不保存这个密钥，也无法找回；忘记时可以在已开启同步的电脑上再看。拿到它并能登录你账号的人，可以读到这些云账号的密钥。"),
      el("div", { className: "row end" }, button("复制", () => copy(key)), button("我记好了", () => close(true), "primary")),
    ),
  );

async function startSync() {
  try {
    const doc = await anypath.sync.get();
    if (doc.offline) throw Error("连不上空间服务器，请稍后再试");
    if (doc.value) return joinSync(doc);
    if (!state.accounts.length) throw Error("账号里还没有同步数据，请先在另一台电脑上开启同步");
    const ok = await ask("开启配置同步？", "会把云账号（包括只读密钥）、备注和提醒设置加密后存到空间服务器。加密在本机完成，服务器只有密文，没有同步密钥就打不开。", "开启");
    if (!ok) return;
    await beginSync(false);
  } catch (e) {
    failed(e);
  }
}
async function beginSync(force) {
  const { key } = await call("sync/start");
  await load();
  await syncNow(force);
  await showKey(key);
}

function joinSync() {
  return dialog("输入同步密钥", (close) => {
    const key = field("在已开启同步的电脑上，从「设置 → 配置同步」查看", { placeholder: "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" });
    const error = el("p", { className: "error", hidden: true });
    error.setAttribute("role", "alert");
    const go = async () => {
      try {
        const doc = await anypath.sync.get();
        if (doc.offline) throw Error("连不上空间服务器，请稍后再试");
        await call("sync/join", { text: key.input.value, value: doc.value });
        close(true);
        await load();
        await syncNow();
        toast("已开启同步");
      } catch (e) {
        error.textContent = e.message;
        error.hidden = false;
      }
    };
    key.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) go();
    });
    const renew = async () => {
      close(false);
      if (await ask("放弃原来的同步数据？", "服务器上的旧数据会被本机的配置覆盖，并换用新的同步密钥。其他电脑要重新输入新密钥。", "覆盖", "danger")) beginSync(true).catch(failed);
    };
    return el(
      "div",
      { className: "body" },
      hint("你的账号里已有「云资源」的同步数据。输入密钥后，两边的配置会合并。"),
      key.node,
      error,
      el("div", { className: "row end" }, button("密钥丢了，重新开始", renew, "link"), button("取消", () => close(false)), button("开启同步", go, "primary")),
    );
  });
}

function stopSync() {
  return dialog("关闭同步？", (close) => {
    const wipe = el("input", { type: "checkbox" });
    const stop = async () => {
      try {
        if (wipe.checked) {
          const doc = await anypath.sync.get();
          const r = doc.offline ? { ok: false } : doc.value ? await anypath.sync.set("", doc.revision) : { ok: true };
          if (!r.ok) throw Error("没能删除服务器上的数据，同步没有关闭，请稍后再试");
        }
        await call("sync/stop");
        sync.state = sync.error = "";
        close(true);
        await load();
      } catch (e) {
        failed(e);
      }
    };
    return el(
      "div",
      { className: "body" },
      el("p", { textContent: "本机的云账号和备注会保留，以后的修改不再同步。" }),
      el("label", { className: "tick" }, wipe, "同时删除空间服务器上的密文（其他电脑也会停止同步）"),
      el("div", { className: "row end" }, button("取消", () => close(false)), button("关闭同步", stop, "primary")),
    );
  });
}

function syncCard() {
  const card = el("div", { className: "card stack" }, el("h3", { textContent: "配置同步" }));
  if (!state.sync.on) {
    card.append(hint("默认关闭。开启后，云账号、备注和提醒设置会在你的几台电脑间同步，端到端加密，空间服务器只保存密文。"), button("开启同步", startSync));
    return card;
  }
  const trouble = troubles[sync.state];
  if (trouble) card.append(el("p", { className: "error", textContent: trouble }));
  else card.append(hint(sync.error || (state.sync.dirty ? "有改动还没有同步" : sync.time ? "已同步 · " + ago(sync.time) : "已开启")));
  const row = el("div", { className: "row" });
  if (sync.state === "locked") row.append(button("输入新密钥", () => joinSync(), "primary"));
  else if (trouble)
    row.append(
      button(
        "用本机的配置重新上传",
        async () => {
          if (await ask("重新上传？", "空间服务器上的内容会换成这台电脑的配置。", "上传")) syncNow(true);
        },
        "primary",
      ),
    );
  else row.append(button("立即同步", () => syncNow()));
  row.append(
    button("查看同步密钥", () =>
      call("sync/key")
        .then((r) => showKey(r.key))
        .catch(failed),
    ),
    button("关闭同步", stopSync),
  );
  card.append(row, hint("打开「云资源」页面时同步；在一台电脑上的修改，其他电脑打开页面后生效。"));
  return card;
}

function drawSettings() {
  const days = el("input", { type: "number", min: 0, max: 90, value: state.settings.days, className: "days" });
  days.setAttribute("aria-label", "提前几天提醒到期");
  const spike = el("input", { type: "checkbox", checked: state.settings.spike });
  const save = async () => {
    try {
      await call("settings", { days: Number(days.value), spike: spike.checked });
      await load(true);
      syncNow();
    } catch (e) {
      failed(e);
    }
  };
  days.onchange = spike.onchange = save;
  $("settings").replaceChildren(
    el(
      "div",
      { className: "card" },
      el("h3", { textContent: "云账号" }),
      el(
        "ul",
        { className: "lines" },
        ...state.accounts.map((a) =>
          el(
            "li",
            {},
            el("div", {}, a.name, el("small", { textContent: (a.kind === "aliyun" ? (a.site === "intl" ? "阿里云国际站 · " : "阿里云 · ") : "谷歌云 · ") + a.key })),
            button("修改", () => editAccount(a.kind, a), "", "修改 " + a.name),
            button("移除", () => removeAccount(a), "", "移除 " + a.name),
          ),
        ),
      ),
      el("div", { className: "row" }, button("添加阿里云", () => editAccount("aliyun")), button("添加谷歌云", () => editAccount("google"))),
    ),
    el(
      "div",
      { className: "card stack" },
      el("h3", { textContent: "提醒" }),
      el("label", { className: "row" }, "服务器到期前", days, "天提醒（0 为不提醒）"),
      el("label", { className: "tick" }, spike, "单日花费超过前七天平均的两倍时提醒"),
      hint("余额提醒在各个阿里云账号里设置。AnyPath 在后台运行时也会提醒；每台电脑各自提醒。"),
    ),
    syncCard(),
  );
}

begin();
