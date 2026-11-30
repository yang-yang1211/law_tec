// server/line/preferences.js
// 法訊雷達｜LINE 通知偏好與同意狀態（Issue #6）
// 預設：未同意、通知關閉、沒有關注標籤 → 不會送出任何通知。

const store = require("./store");

// 資料契約 v1 標籤詞彙；新增前要先在 Issue #1 記錄
const TOPIC_TAGS = ["租屋權益", "學生打工", "勞動保障"];
const AUDIENCE_TAGS = ["租屋族", "學生", "勞工"];

function defaultPreferences() {
  return {
    consent: false,              // 是否明確同意接收 LINE 通知
    consentAt: null,
    notificationsEnabled: false, // 通知總開關
    topicTags: [],
    audienceTags: [],
    updatedAt: null,
  };
}

function getPreferences(webUserId) {
  return { ...defaultPreferences(), ...(store.preferences.get(webUserId) || {}) };
}

// 只接受詞彙表內的標籤，其他值直接丟掉
function cleanTags(tags, allowed) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.filter(tag => allowed.includes(tag)))];
}

function updatePreferences(webUserId, patch, now = Date.now()) {
  if (typeof webUserId !== "string" || webUserId.trim() === "") throw new Error("webUserId 必填");
  const current = getPreferences(webUserId);
  const next = { ...current };

  if ("consent" in patch) {
    next.consent = patch.consent === true; // 只有明確的 true 才算同意
    next.consentAt = next.consent ? (current.consent ? current.consentAt : new Date(now).toISOString()) : null;
    if (!next.consent) next.notificationsEnabled = false; // 撤回同意時一併關閉通知
  }
  if ("notificationsEnabled" in patch) {
    next.notificationsEnabled = patch.notificationsEnabled === true && next.consent;
  }
  if ("topicTags" in patch) next.topicTags = cleanTags(patch.topicTags, TOPIC_TAGS);
  if ("audienceTags" in patch) next.audienceTags = cleanTags(patch.audienceTags, AUDIENCE_TAGS);

  next.updatedAt = new Date(now).toISOString();
  store.preferences.set(webUserId, next);
  return next;
}

module.exports = { TOPIC_TAGS, AUDIENCE_TAGS, getPreferences, updatePreferences };
