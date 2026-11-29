// server/line/account-link.js
// 法訊雷達｜網站帳號與 LINE 帳號連結（Issue #5）
//
// 流程（LINE 官方 Account Link）：
//   1. 使用者在 LINE 對官方帳號操作 → 伺服器呼叫 issueLinkToken 取得 linkToken，
//      再傳一個「網站連結頁網址?linkToken=...」給使用者。
//   2. 使用者在網站登入 → startLink 產生一次性 nonce，導向 LINE 的 accountLink 網址。
//   3. LINE 回傳 accountLink Webhook 事件 → handleAccountLinkEvent 用 nonce 找回網站帳號，建立對應。
//
// 模擬模式：LINE_MOCK 不是 "false" 或沒有 access token 時，不呼叫任何 LINE API。
// 這種情況下的測試結果只能稱為「模擬」，不可稱為 API 實測。

const crypto = require("node:crypto");
const store = require("./store");

const NONCE_TTL_MS = 10 * 60 * 1000; // nonce 有效 10 分鐘
const LINE_API_BASE = "https://api.line.me";
const LINE_LINK_DIALOG = "https://access.line.me/dialog/bot/accountLink";

// 是否為模擬模式：必須明確設 LINE_MOCK=false 且有 access token 才會呼叫真的 API
function isMockMode(env = process.env) {
  return env.LINE_MOCK !== "false" || !env.LINE_CHANNEL_ACCESS_TOKEN;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

// ---------- 1. 取得 linkToken（官方帳號端） ----------

async function issueLinkToken(lineUserId, { env = process.env, fetchImpl = fetch } = {}) {
  if (!isNonEmptyString(lineUserId)) throw new Error("lineUserId 必填");

  if (isMockMode(env)) {
    return { linkToken: "mock-link-token-" + crypto.randomBytes(8).toString("hex"), mock: true };
  }

  const url = `${LINE_API_BASE}/v2/bot/user/${encodeURIComponent(lineUserId)}/linkToken`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`issueLinkToken 失敗：HTTP ${res.status}`);
  const data = await res.json();
  if (!isNonEmptyString(data.linkToken)) throw new Error("issueLinkToken 回應缺少 linkToken");
  return { linkToken: data.linkToken, mock: false };
}

// ---------- 2. 網站端：產生 nonce 並導向 LINE ----------

function createNonce(webUserId, now = Date.now()) {
  if (!isNonEmptyString(webUserId)) throw new Error("webUserId 必填");
  const nonce = crypto.randomBytes(32).toString("base64url"); // 256 bit，網址安全
  store.nonces.set(nonce, { webUserId, expiresAt: now + NONCE_TTL_MS });
  return nonce;
}

function buildLinkUrl(linkToken, nonce) {
  return `${LINE_LINK_DIALOG}?${new URLSearchParams({ linkToken, nonce })}`;
}

// webUserId 必須來自網站登入狀態，不可信任前端自己傳的值
function startLink(webUserId, linkToken, now = Date.now()) {
  if (!isNonEmptyString(linkToken)) throw new Error("linkToken 必填");
  const nonce = createNonce(webUserId, now);
  return { redirectUrl: buildLinkUrl(linkToken, nonce) };
}

// 取出 nonce 並立即刪除（一次性）；不存在或過期回傳 null
function consumeNonce(nonce, now = Date.now()) {
  const entry = store.nonces.get(nonce);
  store.nonces.delete(nonce);
  if (!entry || entry.expiresAt < now) return null;
  return entry.webUserId;
}

// ---------- 3. Webhook：處理 accountLink 事件 ----------

function handleAccountLinkEvent(event, now = Date.now()) {
  const lineUserId = event.source && event.source.userId;
  const link = event.link || {};

  if (!isNonEmptyString(link.nonce)) return { ok: false, reason: "missing_nonce" };
  const webUserId = consumeNonce(link.nonce, now);
  if (!webUserId) return { ok: false, reason: "invalid_nonce" };
  if (link.result !== "ok") return { ok: false, reason: "link_failed" };
  if (!isNonEmptyString(lineUserId)) return { ok: false, reason: "missing_line_user" };

  // 一個 LINE 帳號只對應一個網站帳號：先移除這個 LINE 帳號的舊對應
  for (const [id, existing] of store.links) {
    if (existing.lineUserId === lineUserId) store.links.delete(id);
  }
  store.links.set(webUserId, { lineUserId, linkedAt: new Date(now).toISOString() });
  return { ok: true, webUserId };
}

// ---------- 4. 解除連結與查詢 ----------

// LINE 沒有「解除連結」API，解除就是刪掉我們這邊的對應；之後通知一律不送
function unlink(webUserId) {
  const wasLinked = store.links.delete(webUserId);
  return { ok: true, wasLinked };
}

// 給前端顯示用：不回傳 LINE user ID
function getLinkStatus(webUserId) {
  const link = store.links.get(webUserId);
  return link ? { linked: true, linkedAt: link.linkedAt } : { linked: false, linkedAt: null };
}

// 只給伺服器端（#6 通知）使用
function getLineUserId(webUserId) {
  const link = store.links.get(webUserId);
  return link ? link.lineUserId : null;
}

module.exports = {
  NONCE_TTL_MS,
  isMockMode,
  issueLinkToken,
  createNonce,
  buildLinkUrl,
  startLink,
  consumeNonce,
  handleAccountLinkEvent,
  unlink,
  getLinkStatus,
  getLineUserId,
};
