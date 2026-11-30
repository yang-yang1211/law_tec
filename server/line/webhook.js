// server/line/webhook.js
// 法訊雷達｜LINE Webhook 接收、簽章驗證與事件去重（Issue #5）
//
// 規則：
//   - 一定用「原始 request body」驗證 x-line-signature；先驗簽，再解析 JSON。
//   - 簽章錯誤 → 401，不處理任何事件。模擬模式也要驗簽（用測試用 secret）。
//   - 依 webhookEventId 去重：同一事件重送只處理一次。
//   - 處理途中拋錯 → 該事件不記為已處理，讓 LINE 重送時能再試。

const crypto = require("node:crypto");
const store = require("./store");
const accountLink = require("./account-link");

function verifySignature(rawBody, signature, channelSecret) {
  if (!channelSecret || typeof signature !== "string" || signature === "") return false;
  const expected = crypto.createHmac("sha256", channelSecret).update(rawBody).digest();
  const given = Buffer.from(signature, "base64");
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

// 依事件類型分派；尚未支援的類型直接略過
function dispatchEvent(event, now) {
  switch (event.type) {
    case "accountLink":
      return accountLink.handleAccountLinkEvent(event, now);
    case "unfollow": // 使用者封鎖官方帳號 → 停止推播
      if (event.source && event.source.userId) store.blockedLineUsers.add(event.source.userId);
      return { ok: true };
    case "follow": // 解除封鎖
      if (event.source && event.source.userId) store.blockedLineUsers.delete(event.source.userId);
      return { ok: true };
    default:
      return { ignored: true };
  }
}

// rawBody 必須是 Buffer 或原始字串，不可是重新 JSON.stringify 過的內容
function handleWebhook({ rawBody, signature, env = process.env, now = Date.now() }) {
  const secret = env.LINE_CHANNEL_SECRET;
  if (!secret) return { status: 500, body: { error: "missing_channel_secret" } };
  if (!verifySignature(rawBody, signature, secret)) {
    return { status: 401, body: { error: "invalid_signature" } };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody);
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }

  const events = Array.isArray(payload.events) ? payload.events : []; // LINE「Verify」按鈕會送空陣列
  const results = [];
  for (const event of events) {
    const id = event.webhookEventId || null;
    if (id && store.processedEvents.has(id)) {
      results.push({ id, type: event.type, skipped: "duplicate" });
      continue;
    }
    const result = dispatchEvent(event, now);
    if (id) store.processedEvents.add(id);
    results.push({ id, type: event.type, ...result });
  }
  return { status: 200, body: { results } };
}

module.exports = { verifySignature, handleWebhook };
