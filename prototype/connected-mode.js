(() => {
  const config = window.LAW_RADAR_CONFIG || {};
  const supabaseUrl = cleanBase(config.supabaseUrl);
  const anonKey = String(config.supabasePublishableKey || config.supabaseAnonKey || "").trim();
  const feedApiUrl = cleanBase(config.feedApiUrl);
  const chatApiUrl = cleanBase(config.chatApiUrl);
  const fixtureMode = config.fixtureMode === true && ["127.0.0.1", "localhost"].includes(location.hostname);
  const enabled = fixtureMode || Boolean(supabaseUrl && anonKey && feedApiUrl);
  const sessionKey = "lawradar-auth-session";
  const pendingSignupEmailKey = "lawradar-pending-signup-email";
  let session = readSession();
  let pendingSignupEmail = readPendingSignupEmail();
  let feedTimer = null;
  let resendCooldownTimer = null;
  let resendCooldownSeconds = 0;
  let requestSequence = 0;

  const status = document.querySelector("#account-status");
  const signInButton = document.querySelector("#account-sign-in");
  const signUpButton = document.querySelector("#account-sign-up");
  const signOutButton = document.querySelector("#account-sign-out");
  const accountForm = document.querySelector("#account-form");
  const accountEmailInput = document.querySelector("#account-email");
  const accountPasswordInput = document.querySelector("#account-password");
  const signupConfirmationPanel = document.querySelector("#account-confirmation-panel");
  const resendConfirmationButton = document.querySelector("#account-resend-confirmation");

  window.LAW_RADAR_CONNECTED_MODE = { enabled, refreshFeed, sendChat, savePreferences };

  const profileDetails = document.querySelector("#profile-details");
  const profileNameForm = document.querySelector("#profile-name-form");
  const profileNameInput = document.querySelector("#profile-name");
  const profileNameSave = document.querySelector("#profile-name-save");
  const profileNameStatus = document.querySelector("#profile-name-status");
  const profileDisplayName = document.querySelector("#profile-display-name");
  const profileAvatar = document.querySelector("#profile-avatar");

  if (!enabled) {
    if (status) status.textContent = "目前使用原型示意資料。要連接正式資料，需填入 Supabase 與 Feed API 設定。";
    for (const button of [signInButton, signUpButton, signOutButton]) {
      if (button) button.disabled = true;
    }
    return;
  }

  document.querySelector("#view-home .fine-print").textContent = "正式模式只顯示已核對且可回查官方來源的資料。";
  const chatSubheading = document.querySelector("#view-chat .chat-head small");
  if (chatSubheading) chatSubheading.textContent = "僅檢索已核對資料；無資料時不呼叫模型";
  const chatWelcome = document.querySelector("#chat-log .chat-welcome");
  if (chatWelcome) {
    chatWelcome.innerHTML = `<b>${fixtureMode ? "本機驗收模式使用已核對的官方示例資料。" : "我只會查詢資料庫中已核對的官方資料。"}</b>資料不足時會明確拒答。<div class="prompt-row"><button class="prompt-chip">正常工時一天幾小時？</button><button class="prompt-chip">租屋押金有上限嗎？</button></div>`;
  }

  if (fixtureMode) {
    document.querySelector("#view-home .fine-print").textContent = "本機驗收資料，附官方來源與條文定位。";
    if (status) status.textContent = "本機驗收模式，可直接瀏覽與提問。";
    for (const button of [signInButton, signUpButton, signOutButton]) if (button) button.disabled = true;
    refreshFeed();
    return;
  }

  accountForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    await signIn();
  });
  signUpButton.addEventListener("click", signUp);
  resendConfirmationButton.addEventListener("click", resendSignupConfirmation);
  signOutButton.addEventListener("click", signOut);
  profileNameForm?.addEventListener("submit", saveProfileName);
  document.querySelector("#save-interests").addEventListener("click", () => {
    // The prototype's own handler stores the selected labels first.
    setTimeout(() => savePreferences().then(refreshFeed), 0);
  });

  const authCallback = readEmailAuthCallback();
  if (authCallback?.session) {
    showSignedOutFeed();
    clearPendingSignupEmail();
    showSignupConfirmationPanel(false);
    setAccountMessage("驗證連結已返回網站，正在完成登入…");
    void completeEmailLinkLogin(authCallback.session);
  } else if (authCallback?.error) {
    showSignedOutFeed();
    if (pendingSignupEmail) accountEmailInput.value = pendingSignupEmail;
    showSignupConfirmationPanel(Boolean(pendingSignupEmail));
    updateAccountStatus();
    setAccountMessage(`驗證連結無法使用：${authCallback.error}。請登入，或重新寄送驗證信。`);
  } else if (session?.access_token) {
    clearPendingSignupEmail();
    showSignupConfirmationPanel(false);
    updateAccountStatus();
    refreshFeed();
  } else {
    showSignedOutFeed();
    if (pendingSignupEmail) {
      accountEmailInput.value = pendingSignupEmail;
      showSignupConfirmationPanel(true);
      setAccountMessage(`請到 ${pendingSignupEmail} 的信箱點擊驗證連結，完成後返回網站登入。`);
    }
  }

  async function signIn() {
    setAccountMessage("正在登入…");
    setBusy(true);
    try {
      const email = document.querySelector("#account-email").value.trim();
      const password = document.querySelector("#account-password").value;
      accountPasswordInput.autocomplete = "current-password";
      const result = await authRequest("/auth/v1/token?grant_type=password", { email, password });
      if (!result.access_token) throw new Error("登入未完成，請確認 Email 驗證狀態與密碼。");
      clearPendingSignupEmail();
      showSignupConfirmationPanel(false);
      accountPasswordInput.value = "";
      setSession(result);
      await loadPreferences();
      updateAccountStatus();
      await loadFeed();
      setAccountMessage(`已登入 ${result.user?.email || email}`);
    } catch (error) {
      setAccountMessage(error.message || "登入失敗，請稍後再試。");
    } finally {
      setBusy(false);
    }
  }

  async function signUp() {
    if (!accountEmailInput.reportValidity()) return;
    setAccountMessage("正在建立帳號…");
    setBusy(true);
    try {
      const email = document.querySelector("#account-email").value.trim();
      const password = document.querySelector("#account-password").value;
      if (!email || password.length < 8) throw new Error("請輸入 Email 和至少 8 個字元的密碼。");
      accountPasswordInput.autocomplete = "new-password";
      const result = await authRequest("/auth/v1/signup", { email, password });
      accountPasswordInput.value = "";
      if (result.access_token) {
        clearPendingSignupEmail();
        showSignupConfirmationPanel(false);
        setSession(result);
        await loadPreferences();
        updateAccountStatus();
        await loadFeed();
        setAccountMessage(`帳號已建立並登入 ${result.user?.email || email}`);
      } else {
        pendingSignupEmail = email;
        try { sessionStorage.setItem(pendingSignupEmailKey, email); } catch { /* kept in memory */ }
        showSignupConfirmationPanel(true);
        startResendCooldown(60);
        setAccountMessage(`如果 ${email} 可建立帳號，Supabase 已寄出驗證信。請點擊信中的連結；完成後會返回本網站。`);
      }
    } catch (error) {
      setAccountMessage(error.message || "建立帳號失敗，請稍後再試。");
    } finally {
      setBusy(false);
    }
  }

  async function completeEmailLinkLogin(linkSession) {
    setBusy(true);
    let user;
    try {
      user = await authRequest("/auth/v1/user", undefined, {
        method: "GET",
        token: linkSession.access_token,
      });
      if (!user?.id) throw new Error("Supabase 沒有回傳已驗證帳號資訊。");
    } catch {
      clearSession();
      updateAccountStatus();
      setAccountMessage("驗證連結已返回網站，但自動登入未完成。請使用註冊時的 Email 和密碼登入。");
      setBusy(false);
      return;
    }

    setSession({ ...linkSession, user });
    try {
      await loadPreferences();
    } catch {
      // The email is verified even if loading optional account preferences fails.
    } finally {
      setBusy(false);
    }
    await loadFeed();
    setAccountMessage(`Email 已驗證並登入 ${user.email || ""}`);
  }

  async function resendSignupConfirmation() {
    const email = pendingSignupEmail || accountEmailInput.value.trim();
    if (!email) {
      setAccountMessage("請先輸入註冊 Email 並建立帳號。");
      return;
    }
    if (resendCooldownSeconds > 0) return;

    setAccountMessage("正在重新寄送驗證信…");
    setBusy(true);
    try {
      await authRequest("/auth/v1/resend", { type: "signup", email });
      pendingSignupEmail = email;
      try { sessionStorage.setItem(pendingSignupEmailKey, email); } catch { /* kept in memory */ }
      showSignupConfirmationPanel(true);
      startResendCooldown(60);
      setAccountMessage("已重新寄出驗證信，請檢查收件匣與垃圾郵件。");
    } catch (error) {
      setAccountMessage(error.message || "目前無法重新寄送，請稍後再試。");
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    const token = await accessToken().catch(() => null);
    if (token) {
      try {
        await fetch(`${supabaseUrl}/auth/v1/logout`, {
          method: "POST",
          headers: { apikey: anonKey, authorization: `Bearer ${token}` },
        });
      } catch { /* local session is cleared even if remote logout is unavailable */ }
    }
    clearSession();
    window.LAW_RADAR_CONNECTED_FEED = [];
    newsItems = [];
    updateAccountStatus();
    showSignedOutFeed();
    setAccountMessage("已登出。");
  }

  async function loadPreferences() {
    const values = await apiRequest(feedApiUrl, "/preferences");
    interests = {
      topics: Array.isArray(values.topicTags) ? values.topicTags : [],
      identity: Array.isArray(values.audienceTags) ? values.audienceTags : [],
    };
    updateInterests();
  }

  async function savePreferences() {
    if (!session?.access_token) return;
    const payload = { topicTags: interests.topics, audienceTags: interests.identity };
    await apiRequest(feedApiUrl, "/preferences", { method: "PUT", body: payload });
  }

  function refreshFeed() {
    clearTimeout(feedTimer);
    feedTimer = setTimeout(loadFeed, 180);
  }

  async function loadFeed() {
    if (fixtureMode) {
      try {
        const response = await fetch("/api/fixture");
        if (!response.ok) throw new Error("fixture unavailable");
        const { items } = await response.json();
        newsItems = items;
        window.LAW_RADAR_APPLYING_REMOTE = true;
        try { renderFeed(); } finally { window.LAW_RADAR_APPLYING_REMOTE = false; }
        renderSaved();
      } catch { setFeedMessage("本機驗收資料載入失敗。"); }
      return;
    }
    if (!session?.access_token) {
      showSignedOutFeed();
      return;
    }
    const sequence = ++requestSequence;
    const query = new URLSearchParams({
      view: activeFeed,
      search: document.querySelector("#search-input").value.trim(),
    });
    try {
      const result = await apiRequest(feedApiUrl, `/feed?${query}`);
      if (sequence !== requestSequence) return;
      applyFeed(Array.isArray(result.items) ? result.items : []);
      updateAccountStatus(`已登入 ${session.user?.email || ""}；首頁只讀取已核對資料。`);
    } catch (error) {
      if (sequence !== requestSequence) return;
      window.LAW_RADAR_CONNECTED_FEED = [];
      newsItems = [];
      setFeedMessage(error.message || "正式資料暫時無法載入。未使用示意資料代替。");
      setAccountMessage(error.message || "資料服務暫時無法連線。");
    }
  }

  function applyFeed(entries) {
    window.LAW_RADAR_CONNECTED_FEED = entries;
    newsItems = entries.map((entry) => entry.item).filter(Boolean);
    window.LAW_RADAR_APPLYING_REMOTE = true;
    renderFeed();
    window.LAW_RADAR_APPLYING_REMOTE = false;
    renderSaved();
  }

  function showSignedOutFeed() {
    window.LAW_RADAR_CONNECTED_FEED = [];
    newsItems = [];
    setFeedMessage("請先登入，首頁才會載入已核對資料和你的個人化排序。");
  }

  function setFeedMessage(message) {
    const target = document.querySelector("#feed-list");
    target.innerHTML = `<div class="saved-empty"><strong>${escapeHtml(message)}</strong></div>`;
  }

  async function sendChat(text) {
    const question = String(text || "").trim();
    if (!question) return;
    const log = document.querySelector("#chat-log");
    const user = document.createElement("div");
    user.className = "chat-message";
    user.textContent = question;
    log.append(user);
    document.querySelector("#chat-input").value = "";

    const answer = document.createElement("div");
    answer.className = "chat-answer";
    log.append(answer);
    log.scrollTop = log.scrollHeight;

    if (!fixtureMode && !session?.access_token) {
      answer.textContent = "請先登入後查詢資料庫。";
      return;
    }
    if (!fixtureMode && !chatApiUrl) {
      answer.textContent = "聊天 API 尚未設定；沒有呼叫模型，也沒有生成回答。";
      return;
    }

    answer.textContent = "正在查詢已核對資料…";
    try {
      const result = fixtureMode ? await requestFixtureChat(question) : await apiRequest(chatApiUrl, "/chat", { method: "POST", body: { question } });
      answer.replaceChildren();
      const answerText = document.createElement("div");
      answerText.style.whiteSpace = "pre-line";
      answerText.textContent = String(result.answer || "資料庫中查無相關資料");
      answer.append(answerText);
      const sources = Array.isArray(result.sources) ? result.sources : [];
      let sourceNumber = 0;
      for (const source of sources) {
        const parsed = safeHttpsUrl(source.sourceUrl);
        if (!parsed) continue;
        const link = document.createElement("a");
        link.className = "answer-source";
        link.href = parsed.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        sourceNumber++;
        const date = source.publishedAt ? `公布 ${String(source.publishedAt).slice(0, 10)}`
          : source.checkedAt && `查核 ${String(source.checkedAt).slice(0, 10)}`;
        const meta = [source.citationLocator, date,
          source.updatedAt && `更新 ${String(source.updatedAt).slice(0, 10)}`, source.effectiveDate && `施行 ${source.effectiveDate}`,
          source.billStageLabel, source.legalEffectLabel].filter(Boolean);
        link.textContent = `[${sourceNumber}] ${[source.title || "官方資料", ...meta].join("｜")}`;
        answer.append(document.createElement("br"), link);
      }
    } catch (error) {
      answer.textContent = error.message || "資料檢索服務暫時無法使用。沒有使用模型補答案。";
    }
    log.scrollTop = log.scrollHeight;
  }

  async function requestFixtureChat(question) {
    const response = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "本機問答暫時無法使用。");
    return result;
  }

  async function apiRequest(base, path, options = {}, retry = true) {
    const token = await accessToken();
    if (!token) throw new Error("請先登入。");
    const response = await fetch(`${base}${path}`, {
      method: options.method || "GET",
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    if (response.status === 401 && retry && session?.refresh_token) {
      await refreshSession();
      return apiRequest(base, path, options, false);
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || payload.message || `服務回應 HTTP ${response.status}`);
    return payload;
  }

  async function authRequest(path, body, { method = "POST", token } = {}) {
    const response = await fetch(`${supabaseUrl}${path}`, {
      method,
      headers: {
        apikey: anonKey, "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.msg || result.message || result.error_description || "Supabase Auth 回應失敗。");
    return result;
  }

  async function accessToken() {
    if (!session?.access_token) return null;
    if (session.expires_at && session.expires_at * 1000 < Date.now() + 60000 && session.refresh_token) {
      await refreshSession();
    }
    return session?.access_token || null;
  }

  async function refreshSession() {
    const result = await authRequest("/auth/v1/token?grant_type=refresh_token", { refresh_token: session.refresh_token });
    setSession(result);
  }

  function setSession(value) {
    const expiresAt = value.expires_at || (value.expires_in ? Math.floor(Date.now() / 1000) + value.expires_in : null);
    session = { ...value, expires_at: expiresAt };
    try { sessionStorage.setItem(sessionKey, JSON.stringify(session)); } catch { /* session remains in memory */ }
    updateAccountStatus();
  }

  function clearSession() {
    session = null;
    try { sessionStorage.removeItem(sessionKey); } catch { /* ignore */ }
  }

  function readPendingSignupEmail() {
    try { return sessionStorage.getItem(pendingSignupEmailKey) || ""; }
    catch { return ""; }
  }

  function clearPendingSignupEmail() {
    pendingSignupEmail = "";
    try { sessionStorage.removeItem(pendingSignupEmailKey); } catch { /* ignore */ }
  }

  function showSignupConfirmationPanel(show) {
    if (!signupConfirmationPanel) return;
    signupConfirmationPanel.hidden = !show;
    signupConfirmationPanel.style.display = show ? "grid" : "none";
    if (!show && resendCooldownTimer) {
      clearInterval(resendCooldownTimer);
      resendCooldownTimer = null;
      resendCooldownSeconds = 0;
      updateResendButton();
    }
  }

  function startResendCooldown(seconds) {
    resendCooldownSeconds = seconds;
    if (resendCooldownTimer) clearInterval(resendCooldownTimer);
    updateResendButton();
    resendCooldownTimer = setInterval(() => {
      resendCooldownSeconds = Math.max(0, resendCooldownSeconds - 1);
      updateResendButton();
      if (resendCooldownSeconds === 0) {
        clearInterval(resendCooldownTimer);
        resendCooldownTimer = null;
      }
    }, 1000);
  }

  function updateResendButton() {
    if (!resendConfirmationButton) return;
    resendConfirmationButton.disabled = resendCooldownSeconds > 0;
    resendConfirmationButton.textContent = resendCooldownSeconds > 0 ? `重新寄送（${resendCooldownSeconds} 秒）` : "重新寄送驗證信";
  }

  function readEmailAuthCallback() {
    if (!location.hash) return null;
    const params = new URLSearchParams(location.hash.slice(1));
    const authKeys = ["access_token", "refresh_token", "error", "error_code", "error_description", "type"];
    if (!authKeys.some((key) => params.has(key))) return null;

    const accessTokenValue = params.get("access_token");
    const refreshTokenValue = params.get("refresh_token");
    const expiresIn = Number(params.get("expires_in")) || null;
    const expiresAt = Number(params.get("expires_at")) || (expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : null);
    const error = params.get("error_description") || params.get("msg") || params.get("error_code") || params.get("error");
    const callback = {
      session: accessTokenValue ? {
        access_token: accessTokenValue,
        refresh_token: refreshTokenValue,
        token_type: params.get("token_type") || "bearer",
        expires_in: expiresIn,
        expires_at: expiresAt,
      } : null,
      error: error || "",
    };

    // Supabase returns session tokens in the URL fragment. Remove them before other page code can retain the URL.
    history.replaceState({}, document.title, `${location.pathname}${location.search}`);
    return callback;
  }

  function readSession() {
    try { return JSON.parse(sessionStorage.getItem(sessionKey) || "null"); }
    catch { return null; }
  }

  function updateAccountStatus(message) {
    showProfileName();
    if (session?.access_token) {
      if (signInButton) signInButton.hidden = true;
      if (signUpButton) signUpButton.hidden = true;
      if (signOutButton) signOutButton.hidden = false;
      if (status) status.textContent = message || `已登入 ${session.user?.email || ""}。`;
    } else {
      if (signInButton) signInButton.hidden = false;
      if (signUpButton) signUpButton.hidden = false;
      if (signOutButton) signOutButton.hidden = true;
      if (status) status.textContent = message || "尚未登入；正式首頁不會載入示意資料。";
    }
  }

  function setAccountMessage(message) {
    if (status) status.textContent = message;
  }

  function showProfileName() {
    if (!profileDetails) return;
    const user = session?.access_token ? session.user : null;
    const name = typeof user?.user_metadata?.display_name === "string" ? user.user_metadata.display_name : "";
    const accountChanged = (user?.id || "") !== (profileDetails.dataset.user || "");
    profileDetails.hidden = !user;
    if (accountChanged || name !== (profileDetails.dataset.name || "")) {
      profileNameInput.value = name;
      if (accountChanged) profileNameStatus.textContent = "";
    }
    profileDetails.dataset.user = user?.id || "";
    profileDetails.dataset.name = name;
    profileDisplayName.textContent = name || "我的法訊";
    profileAvatar.textContent = Array.from(name)[0] || "我";
  }

  async function saveProfileName(event) {
    event.preventDefault();
    const userId = session?.user?.id;
    if (!userId) return;
    const name = profileNameInput.value.trim();
    if (name.length > 60) {
      profileNameStatus.textContent = "名字最多 60 字元。";
      return;
    }
    profileNameSave.disabled = true;
    profileNameStatus.textContent = "正在儲存…";
    try {
      const token = await accessToken();
      if (!token || session?.user?.id !== userId) return;
      const user = await authRequest("/auth/v1/user", { data: { display_name: name } }, { method: "PUT", token });
      if (session?.user?.id !== userId || user.id !== userId) return;
      setSession({ ...session, user });
      profileNameInput.value = name;
      profileNameStatus.textContent = "已儲存名字。";
    } catch (error) {
      if (session?.user?.id === userId) profileNameStatus.textContent = error.message || "名字暫時無法儲存。";
    } finally {
      profileNameSave.disabled = false;
    }
  }

  function setBusy(busy) {
    if (signInButton) signInButton.disabled = busy;
    if (signUpButton) signUpButton.disabled = busy;
    if (resendConfirmationButton) resendConfirmationButton.disabled = busy || resendCooldownSeconds > 0;
  }

  function cleanBase(value) {
    const text = String(value || "").trim().replace(/\/$/, "");
    if (!text) return "";
    try {
      const parsed = new URL(text);
      if (parsed.protocol === "https:" || (parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) return parsed.href.replace(/\/$/, "");
    } catch { /* missing/invalid configuration stays disabled */ }
    return "";
  }

  function safeHttpsUrl(value) {
    try {
      const parsed = new URL(String(value || ""));
      return parsed.protocol === "https:" ? parsed : null;
    } catch { return null; }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  }
})();
