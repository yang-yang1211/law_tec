// server/line/chat.js
// 法訊雷達｜處理使用者傳給官方帳號的訊息，並用 Reply API 回覆（Issue #5）
//
// 使用者在 LINE 輸入「連結」或「綁定」→ 取得 linkToken → 回覆網站連結頁網址。
// 測試期間只回應 LINE_TEST_USER_ID，其他帳號的訊息一律略過。
// 模擬模式下回覆只放進 store.mockOutbox，不呼叫 LINE。

const store = require("./store");
const accountLink = require("./account-link");

const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const LINK_KEYWORDS = /^(連結|綁定)$/;

async function replyText(replyToken, text, { env = process.env, fetchImpl = fetch } = {}) {
  if (!replyToken) return { ok: false, error: "missing_reply_token" };
  if (accountLink.isMockMode(env)) {
    store.mockOutbox.push({ type: "reply", replyToken, text });
    return { ok: true, mock: true };
  }
  const res = await fetchImpl(LINE_REPLY_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ replyToken, messages: [{ type: "text", text }] }),
  });
  return res.ok ? { ok: true, mock: false } : { ok: false, error: `HTTP ${res.status}` };
}

function buildLinkPageUrl(publicBaseUrl, linkToken) {
  return `${publicBaseUrl.replace(/\/+$/, "")}/line/link?${new URLSearchParams({ linkToken })}`;
}

async function handleMessageEvent(event, { env = process.env, fetchImpl = fetch } = {}) {
  const userId = event.source && event.source.userId;
  if (!event.message || event.message.type !== "text" || !userId) return { ignored: true };
  if (!env.LINE_TEST_USER_ID || userId !== env.LINE_TEST_USER_ID) {
    return { ignored: true, reason: "not_test_user" };
  }

  const text = event.message.text.trim();
  if (!LINK_KEYWORDS.test(text)) {
    const reply = await replyText(event.replyToken, "輸入「連結」即可把 LINE 與法訊雷達網站帳號綁定。", { env, fetchImpl });
    return { ok: reply.ok, action: "help_sent", replyError: reply.error };
  }

  if (!env.PUBLIC_BASE_URL) return { ok: false, reason: "missing_public_base_url" };
  const { linkToken } = await accountLink.issueLinkToken(userId, { env, fetchImpl });
  const url = buildLinkPageUrl(env.PUBLIC_BASE_URL, linkToken);
  const reply = await replyText(
    event.replyToken,
    `請在 10 分鐘內點開下面的連結，登入法訊雷達網站後完成綁定：\n${url}`,
    { env, fetchImpl },
  );
  return { ok: reply.ok, action: "link_url_sent", replyError: reply.error };
}

module.exports = { replyText, buildLinkPageUrl, handleMessageEvent };
