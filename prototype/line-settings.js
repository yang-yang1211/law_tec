// prototype/line-settings.js
// 法訊雷達｜LINE 通知設定面板（Issue #6）
// 顯示連結狀態、同意、通知開關、議題／身分偏好與解除連結；資料都存在伺服器（server/index.js）。
//
// 用法（A 整合時接到「個人設定」頁）：
//   <script src="line-settings.js"></script>
//   LawRadarLineSettings.mount(document.querySelector("#line-settings"), {
//     apiBase: "http://localhost:3000",
//     webUserId: "demo-web-user", // ⚠ 模擬：正式版改由登入狀態決定，不由前端傳
//   });

(function () {
  const STYLE_ID = "line-settings-style";
  const CSS = `
    .ls{background:var(--paper,#fff);border:1px solid var(--line,#e5ebe6);border-radius:16px;padding:20px;max-width:560px;color:var(--ink,#1c2923)}
    .ls h3{margin:0 0 4px;font-size:17px}.ls .ls-note{margin:0 0 16px;color:var(--muted,#77837c);font-size:13px}
    .ls .ls-mock{display:inline-block;margin-bottom:12px;padding:2px 8px;border-radius:999px;background:#fff4dc;color:#8a5a00;font-size:12px}
    .ls section{border-top:1px solid var(--line,#e5ebe6);padding:14px 0}
    .ls .ls-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
    .ls .ls-badge{padding:3px 10px;border-radius:999px;font-size:13px;background:#eef1ef;color:#55615a}
    .ls .ls-badge.on{background:var(--green2,#e9f3ec);color:var(--green,#246b4b)}
    .ls label{display:flex;align-items:flex-start;gap:8px;font-size:14px;margin:6px 0}
    .ls label.disabled{color:var(--muted,#77837c)}
    .ls .ls-tags{display:flex;flex-wrap:wrap;gap:4px 16px}
    .ls h4{margin:0 0 6px;font-size:14px}
    .ls button{border:1px solid var(--line,#e5ebe6);background:#fff;border-radius:10px;padding:7px 14px}
    .ls button.primary{background:var(--green,#246b4b);border-color:var(--green,#246b4b);color:#fff}
    .ls .ls-msg{min-height:20px;font-size:13px;margin-top:10px}.ls .ls-msg.error{color:#b3261e}
  `;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    }
    for (const child of children) node.append(child);
    return node;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    document.head.append(el("style", { id: STYLE_ID, text: CSS }));
  }

  async function api(apiBase, path, body) {
    const res = await fetch(apiBase + path, body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : undefined);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function mount(container, { apiBase = "http://localhost:3000", webUserId = "demo-web-user" } = {}) {
    injectStyle();
    const q = encodeURIComponent(webUserId);
    let state = null; // { link, prefs }

    async function load() {
      container.replaceChildren(el("div", { class: "ls", text: "載入 LINE 設定中…" }));
      try {
        const [link, prefs] = await Promise.all([
          api(apiBase, `/api/line/link/status?webUserId=${q}`),
          api(apiBase, `/api/line/preferences?webUserId=${q}`),
        ]);
        state = { link, prefs };
        render();
      } catch (err) {
        container.replaceChildren(el("div", { class: "ls" }, [
          el("p", { class: "ls-msg error", text: `無法連到伺服器（${apiBase}）：${err.message}。請先執行 node server/index.js。` }),
        ]));
      }
    }

    function tagBoxes(name, all, selected) {
      return el("div", { class: "ls-tags" }, all.map(tag => el("label", {}, [
        el("input", { type: "checkbox", name, value: tag, checked: selected.includes(tag) }),
        tag,
      ])));
    }

    function render() {
      const { link, prefs } = state;
      const vocab = prefs.vocabulary;
      const msg = el("p", { class: "ls-msg", role: "status" });

      const consent = el("input", { type: "checkbox", checked: prefs.consent });
      const enabled = el("input", { type: "checkbox", checked: prefs.notificationsEnabled, disabled: !prefs.consent });
      const enabledLabel = el("label", { class: prefs.consent ? "" : "disabled" }, [enabled, "開啟 LINE 通知"]);
      consent.addEventListener("change", () => {
        enabled.disabled = !consent.checked;
        if (!consent.checked) enabled.checked = false;
        enabledLabel.className = consent.checked ? "" : "disabled";
      });

      const topics = tagBoxes("topicTags", vocab.topicTags, prefs.topicTags);
      const audiences = tagBoxes("audienceTags", vocab.audienceTags, prefs.audienceTags);
      const checked = box => [...box.querySelectorAll("input:checked")].map(input => input.value);

      const save = el("button", { class: "primary", type: "button", text: "儲存通知設定" });
      save.addEventListener("click", async () => {
        save.disabled = true;
        try {
          const next = await api(apiBase, "/api/line/preferences", {
            webUserId,
            consent: consent.checked,
            notificationsEnabled: enabled.checked,
            topicTags: checked(topics),
            audienceTags: checked(audiences),
          });
          state.prefs = { ...next, vocabulary: vocab };
          render();
          container.querySelector(".ls-msg").textContent = "已儲存。";
        } catch (err) {
          msg.className = "ls-msg error";
          msg.textContent = `儲存失敗：${err.message}`;
          save.disabled = false;
        }
      });

      const linkSection = el("section", {}, [
        el("div", { class: "ls-row" }, [
          el("strong", { text: "LINE 帳號" }),
          el("span", { class: link.linked ? "ls-badge on" : "ls-badge", text: link.linked ? "已連結" : "未連結" }),
        ]),
        el("p", { class: "ls-note", text: link.linked
          ? `連結時間：${new Date(link.linkedAt).toLocaleString("zh-TW", { hour12: false })}`
          : "請加入法訊雷達 LINE 官方帳號，從 LINE 內的連結按鈕開始綁定。" }),
      ]);
      if (link.linked) {
        const unlinkBtn = el("button", { type: "button", text: "解除連結" });
        unlinkBtn.addEventListener("click", async () => {
          if (!confirm("解除後將不再收到 LINE 通知，確定要解除嗎？")) return;
          unlinkBtn.disabled = true;
          try {
            await api(apiBase, "/api/line/unlink", { webUserId });
            await load();
          } catch (err) {
            msg.className = "ls-msg error";
            msg.textContent = `解除失敗：${err.message}`;
            unlinkBtn.disabled = false;
          }
        });
        linkSection.append(unlinkBtn);
      }

      container.replaceChildren(el("div", { class: "ls" }, [
        el("span", { class: "ls-mock", text: "測試工具：使用 demo-web-user；設定暫存於測試伺服器，重啟後清除" }),
        el("h3", { text: "LINE 通知設定" }),
        el("p", { class: "ls-note", text: "此頁用來測試 LINE API 與通知偏好，不會連結目前登入的網站帳號，也不是正式通知設定頁。" }),
        linkSection,
        el("section", {}, [
          el("label", {}, [consent, "我同意法訊雷達透過 LINE 傳送符合我關注項目的法訊通知。可隨時撤回。"]),
          enabledLabel,
        ]),
        el("section", {}, [el("h4", { text: "關注議題" }), topics]),
        el("section", {}, [el("h4", { text: "我的身分" }), audiences,
          el("p", { class: "ls-note", text: "標籤只用來挑選可能相關的資訊，不代表法律一定適用於你。" })]),
        save,
        msg,
      ]));
    }

    load();
    return { reload: load };
  }

  window.LawRadarLineSettings = { mount };
})();
