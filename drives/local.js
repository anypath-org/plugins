// 本机网盘：添加、修改和移除网盘，只经宿主的本机通道 anypath.local 到达
// 本机程序。程序从不返回密码，修改时留空表示沿用。
(() => {
  const $ = (id) => document.getElementById(id);
  const providers = [
    ["Other", "其他（兼容 S3）"],
    ["AWS", "Amazon S3"],
    ["Cloudflare", "Cloudflare R2"],
    ["Alibaba", "阿里云 OSS"],
    ["TencentCOS", "腾讯云 COS"],
    ["HuaweiOBS", "华为云 OBS"],
    ["Qiniu", "七牛云 Kodo"],
    ["Minio", "MinIO"],
  ];
  const vendors = [
    ["other", "其他"],
    ["nextcloud", "Nextcloud"],
    ["owncloud", "ownCloud"],
  ];
  // 与 drives-service/kinds.go 的字段一致。
  const kinds = {
    pikpak: {
      label: "PikPak",
      about: "网盘账号",
      fields: [
        { key: "user", label: "账号", hint: "邮箱、手机号（含 +86 等区号）或用户名" },
        { key: "pass", label: "密码", secret: true },
      ],
      root: ["起始目录（可不填）", "例如 我的资源/电影"],
    },
    s3: {
      label: "S3",
      about: "对象存储",
      fields: [
        { key: "provider", label: "服务商", options: providers },
        { key: "endpoint", label: "服务地址（Endpoint）", hint: "例如 oss-cn-hangzhou.aliyuncs.com，Amazon S3 可不填" },
        { key: "region", label: "地域（可不填）", hint: "例如 us-east-1" },
        { key: "access_key_id", label: "Access Key ID" },
        { key: "secret_access_key", label: "Secret Access Key", secret: true },
      ],
      root: ["存储桶与起始目录（可不填）", "例如 my-bucket/photos；密钥只能访问一个桶时必填"],
    },
    smb: {
      label: "SMB",
      about: "NAS 共享",
      fields: [
        { key: "host", label: "服务器地址", hint: "例如 192.168.1.10" },
        { key: "port", label: "端口（可不填）", hint: "445" },
        { key: "user", label: "用户名", hint: "不填则以访客登录" },
        { key: "pass", label: "密码", secret: true, optional: true },
        { key: "domain", label: "域（可不填）", hint: "WORKGROUP" },
      ],
      root: ["共享与起始目录（可不填）", "例如 media/电影"],
    },
    webdav: {
      label: "WebDAV",
      about: "Nextcloud、AList 等",
      fields: [
        { key: "url", label: "地址", hint: "例如 https://nas.example.com/dav" },
        { key: "vendor", label: "服务类型", options: vendors },
        { key: "user", label: "用户名（可不填）" },
        { key: "pass", label: "密码", secret: true, optional: true },
      ],
      root: ["起始目录（可不填）", "例如 电影"],
    },
  };
  // 打开表单时收起其他部分；不带参数则恢复列表。
  function only(id) {
    for (const s of $("local").querySelectorAll("section")) s.hidden = id ? s.id !== id : s.classList.contains("drive-form");
    $("local").scrollTop = 0;
  }
  let drives = [];
  let proxied = false;
  let editing = null; // 正在修改的网盘
  let type = "pikpak";
  let busy = false;

  async function call(path, method, value) {
    const r = await anypath.local(path, {
      method,
      ...(value && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) }),
    });
    const body = r.body ? JSON.parse(r.body) : null;
    if (r.status >= 400) throw Error((body && body.error) || "操作失败");
    ({ drives, proxied } = body);
    render();
    window.downloadsPage.load(drives);
    return body;
  }
  // 左侧列表随之更新。
  async function change(path, method, value, done) {
    try {
      await call(path, method, value);
      toast(done);
      loadDevices(true);
    } catch (e) {
      render();
      toast(e.message, "error");
    }
  }
  const button = (text, label, click, className = "btn") =>
    el("button", { type: "button", className, ariaLabel: label, textContent: text, on: { click } });
  function select(label, options, value) {
    const node = el("select", { ariaLabel: label });
    for (const [v, t] of options) node.append(new Option(t, v, false, v === value));
    return node;
  }
  const modes = [
    ["ro", "只读"],
    ["rw", "读写"],
  ];

  function render() {
    $("drives-empty").hidden = drives.length > 0;
    $("drives").replaceChildren(
      ...drives.map((d) => {
        const mode = select("读写方式 · " + d.name, modes, d.mode);
        mode.onchange = () =>
          change("drives/" + d.id, "PUT", { name: d.name, mode: mode.value }, mode.value === "rw" ? "已改为读写" : "已改为只读");
        const about = [kinds[d.type]?.label, d.root, proxied && d.type !== "smb" ? (d.direct ? "不走代理" : "走代理") : ""];
        return el(
          "li",
          {},
          el(
            "div",
            { className: "drive-name" },
            el("b", { textContent: d.name }),
            el("small", { textContent: about.filter(Boolean).join(" · ") }),
            d.error ? el("small", { className: "bad", textContent: d.error }) : null,
          ),
          mode,
          button("修改", "修改 · " + d.name, () => form(d)),
          button("移除", "移除 · " + d.name, () => remove(d)),
        );
      }),
    );
  }

  async function remove(d) {
    const tasks = window.downloadsPage.count(d.id);
    const ok = await ask(
      "移除「" + d.name + "」？",
      "这台电脑会删除保存的账号，其他设备不能再经它使用此网盘。网盘中的文件不受影响。" +
        (tasks ? "它的 " + tasks + " 个自动下载任务也会移除，已下载的文件保留。" : ""),
      [["取消", false, "plain"], ["移除", true, "danger"]],
    );
    if (ok) change("drives/" + d.id, "DELETE", undefined, "已移除「" + d.name + "」");
  }

  // ---- 添加与修改 ----
  const input = (key) => $("drive-fields").querySelector(`[data-key="${key}"]`);
  function form(d) {
    editing = d || null;
    if (d) type = d.type;
    only("drive-form");
    $("drive-title").textContent = d ? "修改「" + d.name + "」" : "添加网盘";
    $("drive-kinds").hidden = !!d;
    $("drive-save").textContent = d ? "验证并保存" : "验证并添加";
    fields(d || { options: {}, mode: "ro" });
  }
  function close() {
    editing = null;
    only();
    $("drive-fields").replaceChildren(); // 不把密码留在页面上
  }

  function fields(d) {
    $("drive-kinds").replaceChildren(
      ...Object.entries(kinds).map(([key, k]) => {
        const node = el(
          "button",
          { type: "button", ariaLabel: k.label, on: { click: () => ((type = key), fields({ options: {}, mode: "ro" })) } },
          el("b", { textContent: k.label }),
          el("small", { textContent: k.about }),
        );
        node.setAttribute("role", "radio");
        node.setAttribute("aria-checked", String(key === type));
        return node;
      }),
    );
    const k = kinds[type];
    const text = (key, label, hint, value, secret) => {
      const node = el("input", {
        type: secret ? "password" : "text",
        placeholder: hint || "",
        ariaLabel: label,
        autocomplete: secret ? "new-password" : "off",
        value: value || "",
        on: {
          keydown: (e) => {
            if (e.key !== "Enter" || e.isComposing) return;
            e.preventDefault();
            save();
          },
        },
      });
      node.spellcheck = false;
      node.setAttribute("autocapitalize", "off");
      node.dataset.key = key;
      return el("label", {}, el("span", { textContent: label }), node);
    };
    const choice = (key, label, options, value) => {
      const node = select(label, options, value || options[0][0]);
      node.dataset.key = key;
      return el("label", {}, el("span", { textContent: label }), node);
    };
    const list = k.fields.map((f) =>
      f.options
        ? choice(f.key, f.label, f.options, d.options[f.key])
        : text(f.key, f.label, editing && f.secret ? "留空则沿用原来的" : f.hint, d.options[f.key], f.secret),
    );
    list.push(text("root", k.root[0], k.root[1], d.root));
    list.push(text("name", "显示名称", k.label, d.name));
    list.push(choice("mode", "读写方式", [["ro", "只读：只能查看和下载"], ["rw", "读写：还能上传、改名和删除"]], d.mode));
    if (proxied && type !== "smb") {
      const box = el("input", { type: "checkbox", checked: !!d.direct });
      box.dataset.key = "direct";
      list.push(el("label", { className: "check" }, box, el("span", { textContent: "不走代理（内网地址一般应勾选）" })));
    }
    $("drive-fields").replaceChildren(...list);
    const hint = !proxied && type === "pikpak" ? "部分网络需要代理才能访问 PikPak，可在插件中心打开「网盘」，在「网络」中选择走代理。" : "";
    $("drive-hint").textContent = hint;
    $("drive-hint").hidden = !hint;
    $("drive-error").hidden = true;
  }

  function problem(text) {
    $("drive-error").textContent = text;
    $("drive-error").hidden = false;
    $("drive-save").scrollIntoView({ block: "nearest" });
  }

  async function save() {
    if (busy) return;
    const k = kinds[type];
    const value = {
      name: input("name").value.trim() || (editing ? editing.name : k.label),
      type,
      mode: input("mode").value,
      root: input("root").value.trim(),
      direct: !!input("direct")?.checked,
      options: {},
    };
    for (const f of k.fields) value.options[f.key] = f.secret ? input(f.key).value : input(f.key).value.trim();
    if (editing && !input("direct")) value.direct = editing.direct;
    const same =
      editing &&
      value.root === editing.root &&
      value.direct === editing.direct &&
      k.fields.every((f) => value.options[f.key] === (f.secret ? "" : editing.options[f.key] || (f.options ? f.options[0][0] : "")));
    busy = true;
    $("drive-error").hidden = true;
    const button = $("drive-save");
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "正在连接…";
    try {
      // 只改名称或读写方式时不重新连接，网盘离线也能改。
      if (editing) await call("drives/" + editing.id, "PUT", same ? { name: value.name, mode: value.mode } : value);
      else await call("drives", "POST", value);
      toast(editing ? "已保存「" + value.name + "」" : "已添加「" + value.name + "」");
      close();
      loadDevices(true);
    } catch (e) {
      problem(e.message);
    } finally {
      busy = false;
      button.disabled = false;
      button.textContent = label;
    }
  }

  $("drive-add").onclick = () => form();
  $("drive-cancel").onclick = () => busy || close();
  $("drive-save").onclick = save;

  window.localPage = {
    only,
    select,
    button,
    async load() {
      try {
        await call("drives", "GET");
      } catch (e) {
        toast("本机网盘程序未运行：" + e.message, "error");
      }
    },
  };
})();
