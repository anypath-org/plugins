// 云资源：账号、提醒、同步。
const policy = JSON.stringify(
  { Version: "1", Statement: [{ Effect: "Allow", Action: ["ecs:DescribeRegions", "ecs:DescribeInstances", "ecs:DescribeInstanceMonitorData", "swas-open:ListInstances", "swas-open:DescribeMonitorData", "cms:QueryMetricList", "bss:DescribeAcccount", "bss:QueryAccountBill"], Resource: "*" }] },
  null,
  2,
);

function field(label, props) {
  const input = el("input", { type: "text", autocomplete: "off", spellcheck: false, ...props });
  return { input, node: el("label", { className: "field" }, label, input) };
}

const step = (title, text, ...more) => el("li", {}, el("strong", { textContent: title }), el("p", { textContent: text }), ...more);
const guides = {
  aliyun: () => [
    step(
      tr("创建权限策略"),
      tr("RAM 访问控制 → 权限策略 → 创建权限策略 → 脚本编辑，粘贴策略内容。"),
      button(tr("复制策略"), () => copy(policy)),
      el("details", {}, el("summary", { textContent: tr("查看内容（8 项，全部只读）") }), el("pre", { textContent: policy })),
    ),
    step(tr("创建用户"), tr("用户 → 创建用户，访问方式选「使用永久 AccessKey 访问」，记下 AccessKey ID 和 Secret。")),
    step(tr("给用户授权"), tr("选择第 1 步创建的策略。不要使用主账号的 AccessKey。")),
  ],
  google: () => [
    step(tr("创建服务账号"), tr("谷歌云控制台 → IAM 和管理 → 服务账号 → 创建服务账号。")),
    step(tr("授予只读角色"), tr("授予「Compute Viewer」和「Monitoring Viewer」。要看费用再加「BigQuery Job User」和「BigQuery Data Viewer」，并开启账单导出。")),
    step(tr("下载密钥"), tr("在服务账号的「密钥」页添加 JSON 密钥并下载。在表单里选好后，可以删掉下载的文件。")),
  ],
};

// 表单和「怎样得到密钥」是同一个对话框里的两页，来回切换时已填的内容不变。
function editAccount(kind, a) {
  const cloud = kind === "aliyun" ? tr("阿里云") : tr("谷歌云");
  return dialog(
    "",
    (close) => {
      const name = field(tr("名称（可选）"), { value: a?.name || "", maxLength: 40, placeholder: cloud });
      const error = el("p", { className: "error", hidden: true });
      error.setAttribute("role", "alert");
      const direct = el("input", { type: "checkbox", checked: !!a?.direct });
      const head = [];
      const main = [];
      const optional = [name.node];
      let values, first;
      if (kind === "aliyun") {
        const site = (value, text) => {
          const input = el("input", { type: "radio", name: "site", value, checked: (a?.site || "cn") === value });
          return { input, node: el("label", {}, input, el("span", { textContent: text })) };
        };
        const cn = site("cn", tr("国内站"));
        const intl = site("intl", tr("国际站"));
        const sites = el("div", { className: "seg" }, cn.node, intl.node);
        sites.setAttribute("role", "radiogroup");
        sites.setAttribute("aria-label", tr("站点"));
        const key = field("AccessKey ID", { value: a?.key || "", placeholder: "LTAI…" });
        const secret = field("AccessKey Secret", { type: "password", autocomplete: "new-password", placeholder: a ? tr("不修改就留空") : "" });
        const low = field(tr("余额低于时提醒（可选）"), { value: a?.low ? String(a.low / 1e6) : "", inputMode: "decimal", placeholder: tr("不提醒") });
        head.push(sites);
        main.push(key.node, secret.node);
        optional.push(low.node);
        first = key.input;
        values = () => ({ site: intl.input.checked ? "intl" : "cn", key: key.input.value, secret: secret.input.value, low: low.input.value });
      } else {
        let secret = "";
        let filled = "";
        const chosen = el("small", { textContent: a ? tr("{0}（不修改就不用选）", a.key) : tr("还没有选择") });
        const projects = field(tr("项目 ID（多个用逗号分开）"), { value: (a?.projects || []).join(", "), placeholder: tr("默认为密钥所在的项目") });
        const table = field(tr("账单数据表（可选）"), { value: a?.table || "", placeholder: tr("自动查找") });
        const file = el("input", {
          type: "file",
          accept: ".json,application/json",
          onchange: async () => {
            const f = file.files[0];
            if (!f) return;
            error.hidden = true;
            try {
              if (f.size > 65536) throw 0;
              secret = await f.text();
              const key = JSON.parse(secret);
              chosen.textContent = key.client_email || "";
              // 只替换自己填过的内容，不动用户写的。
              if (typeof key.project_id === "string" && projects.input.value === filled) projects.input.value = filled = key.project_id;
            } catch {
              secret = "";
              chosen.textContent = tr("这不是服务账号的 JSON 密钥文件");
            }
          },
        });
        main.push(
          el("div", { className: "field" }, tr("服务账号的 JSON 密钥"), el("label", { className: "file" }, file, el("span", { className: "btn", textContent: tr("选择文件") }), chosen)),
          projects.node,
        );
        file.setAttribute("aria-label", tr("服务账号的 JSON 密钥"));
        optional.push(table.node);
        first = file;
        values = () => ({ secret, projects: projects.input.value, table: table.input.value });
      }
      first.dataset.first = "";
      const save = button(
        a ? tr("保存") : tr("添加"),
        async () => {
          save.disabled = true;
          save.textContent = tr("正在验证…");
          error.hidden = true;
          try {
            await call("account/save", { kind, id: a?.id || "", name: name.input.value.trim() || cloud, direct: direct.checked, ...values() });
            close(true);
            await load();
            syncNow();
          } catch (e) {
            error.textContent = said(e);
            error.hidden = false;
            save.disabled = false;
            save.textContent = a ? tr("保存") : tr("添加");
          }
        },
        "primary",
      );

      const title = el("h3", { id: "box-title" });
      const back = button("‹", () => leave(), "quiet icon", tr("返回"));
      back.dataset.back = "";
      const ready = button(tr("已拿到密钥，去填写"), () => leave(), "primary");
      const leave = () => {
        turn(false);
        first.focus();
      };
      const turn = (guide) => {
        form.hidden = guide;
        help.hidden = back.hidden = !guide;
        title.textContent = guide ? tr("创建只读密钥") : a ? tr("修改{0}", cloud) : tr("添加{0}", cloud);
      };
      const open = el("button", { type: "button", className: "guide", onclick: () => (turn(true), ready.focus({ preventScroll: true })) }, el("span", {}, tr("还没有只读密钥？"), el("small", { textContent: tr("按三步创建") })), el("b", { textContent: "›" }));
      const form = el(
        "div",
        { className: "page" },
        el(
          "div",
          { className: "body" },
          ...head,
          a ? null : open,
          ...main,
          el("div", { className: "two" }, ...optional),
          state.proxied || a?.direct ? el("label", { className: "tick" }, direct, tr("这个账号不走代理（只对本机有效）")) : null,
        ),
        error,
        el("div", { className: "foot" }, el("small", { textContent: tr("密钥加密存在本机") }), button(tr("取消"), () => close(false)), save),
      );
      const help = el("div", { className: "page" }, el("div", { className: "body" }, el("ol", { className: "steps" }, ...guides[kind]())), el("div", { className: "foot" }, el("small"), ready));
      form.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && e.target.matches("input:not([type=file])") && !save.disabled) save.click();
      });
      turn(false);
      return el("div", { className: "pages" }, el("div", { className: "head" }, back, title, button("×", () => close(false), "quiet icon", tr("关闭"))), form, help);
    },
    "sheet",
  );
}

async function removeAccount(a) {
  const more = state.sync.on ? tr("开启了同步的其他电脑也会移除它。") : "";
  if (!(await ask(tr("移除「{0}」？", a.name), tr("本机保存的密钥、备注和费用记录会删除，云上的资源不受影响。{0}", more), tr("移除"), "danger"))) return;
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
  old: tr("空间服务器上的同步数据比本机见过的旧，没有采用。可能是服务器从备份恢复过。"),
  empty: tr("空间服务器上的同步数据已被清空，本机的配置没有变。"),
  locked: tr("同步数据换过密钥，这台电脑打不开。请输入新的同步密钥，或关闭同步。"),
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
    if (doc.offline) throw Error(tr("连不上空间服务器，下次打开时再同步"));
    for (let i = 0; ; i++) {
      const p = await call("sync/pull", { value: doc.value, revision: doc.revision, force });
      sync.state = p.state;
      if (p.state !== "ok" || !p.write) break;
      const r = await anypath.sync.set(p.write, p.revision);
      if (r.ok) {
        await call("sync/written", { seq: p.seq });
        break;
      }
      if (i === 5) throw Error(tr("另一台电脑也在修改，稍后再同步"));
      doc = r;
    }
    sync.error = "";
    sync.time = Date.now();
  } catch (e) {
    sync.error = said(e) || tr("同步失败");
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
  dialog(tr("同步密钥"), (close) =>
    el(
      "div",
      { className: "body" },
      el("p", { textContent: tr("把它抄下来或存进密码管理器。在另一台电脑登录同一个 AnyPath 账号，安装「云资源」后输入一次即可。") }),
      el("div", { className: "secret", id: "sync-key", textContent: key }),
      hint(tr("AnyPath 不保存这个密钥，也无法找回；忘记时可以在已开启同步的电脑上再看。拿到它并能登录你账号的人，可以读到这些云账号的密钥。")),
      el("div", { className: "row end" }, button(tr("复制"), () => copy(key)), button(tr("我记好了"), () => close(true), "primary")),
    ),
  );

async function startSync() {
  try {
    const doc = await anypath.sync.get();
    if (doc.offline) throw Error(tr("连不上空间服务器，请稍后再试"));
    if (doc.value) return joinSync(doc);
    if (!state.accounts.length) throw Error(tr("账号里还没有同步数据，请先在另一台电脑上开启同步"));
    const ok = await ask(tr("开启配置同步？"), tr("会把云账号（包括只读密钥）、备注和提醒设置加密后存到空间服务器。加密在本机完成，服务器只有密文，没有同步密钥就打不开。"), tr("开启"));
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
  return dialog(tr("输入同步密钥"), (close) => {
    const key = field(tr("在已开启同步的电脑上，从「设置 → 配置同步」查看"), { placeholder: "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" });
    const error = el("p", { className: "error", hidden: true });
    error.setAttribute("role", "alert");
    const go = async () => {
      try {
        const doc = await anypath.sync.get();
        if (doc.offline) throw Error(tr("连不上空间服务器，请稍后再试"));
        await call("sync/join", { text: key.input.value, value: doc.value });
        close(true);
        await load();
        await syncNow();
        toast(tr("已开启同步"));
      } catch (e) {
        error.textContent = said(e);
        error.hidden = false;
      }
    };
    key.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) go();
    });
    const renew = async () => {
      close(false);
      if (await ask(tr("放弃原来的同步数据？"), tr("服务器上的旧数据会被本机的配置覆盖，并换用新的同步密钥。其他电脑要重新输入新密钥。"), tr("覆盖"), "danger")) beginSync(true).catch(failed);
    };
    return el(
      "div",
      { className: "body" },
      hint(tr("你的账号里已有「云资源」的同步数据。输入密钥后，两边的配置会合并。")),
      key.node,
      error,
      el("div", { className: "row end" }, button(tr("密钥丢了，重新开始"), renew, "link"), button(tr("取消"), () => close(false)), button(tr("开启同步"), go, "primary")),
    );
  });
}

function stopSync() {
  return dialog(tr("关闭同步？"), (close) => {
    const wipe = el("input", { type: "checkbox" });
    const stop = async () => {
      try {
        if (wipe.checked) {
          const doc = await anypath.sync.get();
          const r = doc.offline ? { ok: false } : doc.value ? await anypath.sync.set("", doc.revision) : { ok: true };
          if (!r.ok) throw Error(tr("没能删除服务器上的数据，同步没有关闭，请稍后再试"));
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
      el("p", { textContent: tr("本机的云账号和备注会保留，以后的修改不再同步。") }),
      el("label", { className: "tick" }, wipe, tr("同时删除空间服务器上的密文（其他电脑也会停止同步）")),
      el("div", { className: "row end" }, button(tr("取消"), () => close(false)), button(tr("关闭同步"), stop, "primary")),
    );
  });
}

function syncCard() {
  const card = el("div", { className: "card stack" }, el("h3", { textContent: tr("配置同步") }));
  if (!state.sync.on) {
    card.append(hint(tr("默认关闭。开启后，云账号、备注和提醒设置会在你的几台电脑间同步，端到端加密，空间服务器只保存密文。")), button(tr("开启同步"), startSync));
    return card;
  }
  const trouble = troubles[sync.state];
  if (trouble) card.append(el("p", { className: "error", textContent: trouble }));
  else card.append(hint(sync.error || (state.sync.dirty ? tr("有改动还没有同步") : sync.time ? tr("已同步 · {0}", ago(sync.time)) : tr("已开启"))));
  const row = el("div", { className: "row" });
  if (sync.state === "locked") row.append(button(tr("输入新密钥"), () => joinSync(), "primary"));
  else if (trouble)
    row.append(
      button(
        tr("用本机的配置重新上传"),
        async () => {
          if (await ask(tr("重新上传？"), tr("空间服务器上的内容会换成这台电脑的配置。"), tr("上传"))) syncNow(true);
        },
        "primary",
      ),
    );
  else row.append(button(tr("立即同步"), () => syncNow()));
  row.append(
    button(tr("查看同步密钥"), () =>
      call("sync/key")
        .then((r) => showKey(r.key))
        .catch(failed),
    ),
    button(tr("关闭同步"), stopSync),
  );
  card.append(row, hint(tr("打开「云资源」页面时同步；在一台电脑上的修改，其他电脑打开页面后生效。")));
  return card;
}

function drawSettings() {
  const days = el("input", { type: "number", min: 0, max: 90, value: state.settings.days, className: "days" });
  days.setAttribute("aria-label", tr("提前几天提醒到期"));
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
      el("h3", { textContent: tr("云账号") }),
      el(
        "ul",
        { className: "lines" },
        ...state.accounts.map((a) =>
          el(
            "li",
            {},
            el("div", {}, a.name, el("small", { textContent: (a.kind === "aliyun" ? (a.site === "intl" ? tr("阿里云国际站 · ") : tr("阿里云 · ")) : tr("谷歌云 · ")) + a.key })),
            button(tr("修改"), () => editAccount(a.kind, a), "", tr("修改 {0}", a.name)),
            button(tr("移除"), () => removeAccount(a), "", tr("移除 {0}", a.name)),
          ),
        ),
      ),
      el("div", { className: "row" }, button(tr("添加阿里云"), () => editAccount("aliyun")), button(tr("添加谷歌云"), () => editAccount("google"))),
    ),
    el(
      "div",
      { className: "card stack" },
      el("h3", { textContent: tr("提醒") }),
      el("label", { className: "row" }, tr("服务器到期前"), days, tr("天提醒（0 为不提醒）")),
      el("label", { className: "tick" }, spike, tr("单日花费超过前七天平均的两倍时提醒")),
      hint(tr("余额提醒在各个阿里云账号里设置。AnyPath 在后台运行时也会提醒；每台电脑各自提醒。")),
    ),
    syncCard(),
  );
}

begin();
