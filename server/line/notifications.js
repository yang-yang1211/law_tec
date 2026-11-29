// server/line/notifications.js
// 法訊雷達｜個人化 LINE 通知：條件判斷、訊息格式、Push API（Issue #6）
//
// 全部條件成立才送出：
//   資料 verified、notificationLevel=important、有官方來源網址
//   帳號已連結、沒有封鎖官方帳號、明確同意、通知開啟、標籤有交集
//   LINE user ID 等於 LINE_TEST_USER_ID（首版只送單一測試帳號）
//   同一則更新沒有送過給同一人
//
// 只用 Push API 一對一傳送；不使用 multicast／broadcast／narrowcast 群發。
// API 失敗後重試會沿用同一個 X-Line-Retry-Key，LINE 端不會重複送出。
// 模擬模式只把訊息放進 store.mockOutbox，不呼叫 LINE。

const crypto = require("node:crypto");
const store = require("./store");
const accountLink = require("./account-link");
const preferences = require("./preferences");

const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const MAX_TEXT_LENGTH = 5000; // LINE 文字訊息上限

// 顯示文字照資料契約 v1 的狀態表，不自行改寫
const BILL_STAGE_LABELS = {
  proposed: "已提出",
  first_reading: "一讀／交付審查",
  committee_review: "委員會審查",
  party_negotiation: "黨團協商",
  second_reading: "二讀",
  third_reading_passed: "三讀通過",
  executive_reconsideration: "覆議程序",
  legislative_reconsideration: "復議程序",
  rejected: "未通過／不予審議",
  withdrawn: "撤回",
  unknown: "狀態待核",
};
const LEGAL_EFFECT_LABELS = {
  not_promulgated: "尚未公布",
  promulgated_effective_date_pending: "已公布，施行日待確認",
  effective: "已施行",
  repealed_or_expired: "已廢止／失效",
  unknown: "效力待核",
  not_applicable: "不適用",
};
const MEETING_STATUS_LABELS = {
  scheduled: "已排定",
  held: "已舉行",
  postponed: "延期",
  cancelled: "取消",
  unknown: "待核",
};

// ---------- 1. 條件判斷 ----------

function hasTagMatch(item, prefs) {
  const topics = item.topicTags || [];
  const audiences = item.audienceTags || [];
  return prefs.topicTags.some(tag => topics.includes(tag)) ||
    prefs.audienceTags.some(tag => audiences.includes(tag));
}

// 同一則資料若之後更新（updatedAt 改變）可再通知一次
function notificationKey(item, webUserId) {
  return [item.id, item.updatedAt || item.verifiedAt || "", webUserId].join("|");
}

function decide(item, webUserId, { env = process.env } = {}) {
  const no = reason => ({ send: false, reason });

  if (item.verificationStatus !== "verified") return no("not_verified");
  if (item.notificationLevel !== "important") return no("not_important");
  if (!item.source || !item.source.url) return no("missing_source");

  const lineUserId = accountLink.getLineUserId(webUserId);
  if (!lineUserId) return no("not_linked");
  if (store.blockedLineUsers.has(lineUserId)) return no("blocked");

  const prefs = preferences.getPreferences(webUserId);
  if (!prefs.consent) return no("no_consent");
  if (!prefs.notificationsEnabled) return no("disabled");
  if (!hasTagMatch(item, prefs)) return no("no_tag_match");

  const testUserId = env.LINE_TEST_USER_ID;
  if (!testUserId) return no("no_test_user");
  if (lineUserId !== testUserId) return no("not_test_user");

  const record = store.notifications.get(notificationKey(item, webUserId));
  if (record && (record.status === "sent" || record.status === "sending")) return no("already_sent");

  return { send: true, reason: "eligible", lineUserId };
}

// ---------- 2. 訊息格式 ----------

function formatTime(iso) {
  if (!iso) return "來源未提供";
  const date = new Date(iso);
  if (isNaN(date.getTime())) return "來源未提供";
  return date.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }) + "（台北時間）";
}

function statusLines(item) {
  const lines = [];
  if (item.billStage) lines.push(`立法院進度：${BILL_STAGE_LABELS[item.billStage] || "狀態待核"}`);
  if (item.legalEffect) lines.push(`公布／施行：${LEGAL_EFFECT_LABELS[item.legalEffect] || "效力待核"}`);
  if (item.meetingStatus) lines.push(`會議狀態：${MEETING_STATUS_LABELS[item.meetingStatus] || "待核"}`);
  if (item.sourceStatusText) lines.push(`來源原文：${item.sourceStatusText}`);
  if (lines.length === 0) lines.push("狀態：資料未提供");
  return lines;
}

function buildMessage(item) {
  const text = [
    `【法訊雷達】${item.title}`,
    "",
    item.summary,
    "",
    ...statusLines(item),
    `更新時間：${formatTime(item.updatedAt || item.publishedAt)}`,
    `官方來源：${item.source.organization}`,
    item.source.url,
    "",
    "依你的關注標籤通知；標籤相符不代表此資訊一定適用於你的個人情況。",
  ].join("\n");
  return text.length > MAX_TEXT_LENGTH ? text.slice(0, MAX_TEXT_LENGTH - 1) + "…" : text;
}

// ---------- 3. Push API ----------

async function pushText(lineUserId, text, retryKey, { env = process.env, fetchImpl = fetch } = {}) {
  if (accountLink.isMockMode(env)) {
    store.mockOutbox.push({ to: lineUserId, text, retryKey });
    return { ok: true, mock: true };
  }

  const res = await fetchImpl(LINE_PUSH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      "X-Line-Retry-Key": retryKey,
    },
    body: JSON.stringify({ to: lineUserId, messages: [{ type: "text", text }] }),
  });
  // 409：同一個 retry key 先前已被 LINE 接受，視為已送出，不再重送
  if (res.ok || res.status === 409) return { ok: true, mock: false };
  return { ok: false, mock: false, error: `HTTP ${res.status}` };
}

// ---------- 4. 對所有已連結使用者執行一則資料的通知 ----------

async function notifyItem(item, { env = process.env, fetchImpl = fetch, dryRun = false } = {}) {
  const results = [];
  for (const webUserId of store.links.keys()) {
    const decision = decide(item, webUserId, { env });
    if (!decision.send || dryRun) {
      results.push({ itemId: item.id, webUserId, ...decision, sent: false });
      continue;
    }

    const key = notificationKey(item, webUserId);
    const record = store.notifications.get(key) || { retryKey: crypto.randomUUID(), attempts: 0 };
    record.status = "sending"; // 先標記，避免同時執行時重複送出
    record.attempts += 1;
    store.notifications.set(key, record);

    let result;
    try {
      result = await pushText(decision.lineUserId, buildMessage(item), record.retryKey, { env, fetchImpl });
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    record.status = result.ok ? "sent" : "failed";
    record.lastError = result.ok ? null : result.error;
    results.push({
      itemId: item.id,
      webUserId,
      send: true,
      reason: result.ok ? "sent" : "push_failed",
      sent: result.ok,
      mock: Boolean(result.mock),
      error: result.ok ? undefined : result.error,
    });
  }
  return results;
}

async function runNotifications(items, options = {}) {
  const all = [];
  for (const item of items) all.push(...(await notifyItem(item, options)));
  return all;
}

module.exports = { decide, buildMessage, pushText, notifyItem, runNotifications, notificationKey };
