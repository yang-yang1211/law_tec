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
const chat = require("./chat");

function verifySignature(rawBody, signature, channelSecret) {
  if (!channelSecret || typeof signature !== "string" || signature === "") return false;
  const expected = crypto.createHmac("sha256", channelSecret).update(rawBody).digest();
  const given = Buffer.from(signature, "base64");
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

// 依事件類型分派；尚未支援的類型直接略過
async function dispatchEvent(event, { env, now, fetchImpl }) {
  switch (event.type) {
    case "message":
      return chat.handleMessageEvent(event, { env, fetchImpl });
    case "accountLink": {
      const result = accountLink.handleAccountLinkEvent(event, now);
      // 回覆失敗不影響連結結果，也不讓事件被重新處理
      const reply = await chat.replyText(
        event.replyToken,
        result.ok
          ? "✅ 已完成帳號連結。可以到網站的 LINE 通知設定選擇要接收的議題。"
          : "帳號連結沒有完成，請重新輸入「連結」再試一次。",
        { env, fetchImpl },
      ).catch(err => ({ ok: false, error: err.message }));
      return { ...result, replyError: reply.ok ? undefined : reply.error };
    }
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
async function handleWebhook({ rawBody, signature, env = process.env, now = Date.now(), fetchImpl = fetch }) {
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
    if (id) store.processedEvents.add(id); // 先標記，避免同一事件同時被處理兩次
    let result;
    try {
      result = await dispatchEvent(event, { env, now, fetchImpl });
    } catch (err) {
      if (id) store.processedEvents.delete(id); // 失敗就取消標記，讓 LINE 重送時能再試
      throw err;
    }
    results.push({ id, type: event.type, ...result });
  }
  return { status: 200, body: { results } };
}

module.exports = { verifySignature, handleWebhook };
