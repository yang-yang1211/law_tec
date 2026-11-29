// server/line/store.js
// 法訊雷達｜LINE 連結與通知資料的記憶體儲存（Issue #5、#6，模擬用）
// 伺服器重啟就清空；正式環境換成資料庫時，維持同樣的欄位即可。

const nonces = new Map();          // nonce -> { webUserId, expiresAt }
const links = new Map();           // webUserId -> { lineUserId, linkedAt }
const processedEvents = new Set(); // 已處理過的 webhookEventId（去重用）
const blockedLineUsers = new Set(); // 封鎖官方帳號（unfollow）的 LINE user ID
const preferences = new Map();     // webUserId -> 通知偏好，見 preferences.js
const notifications = new Map();   // 通知去重鍵 -> { status, retryKey, attempts, lastError }
const mockOutbox = [];             // 模擬模式下「假裝送出」的訊息，供測試檢查

// 測試用：清空全部資料
function reset() {
  nonces.clear();
  links.clear();
  processedEvents.clear();
  blockedLineUsers.clear();
  preferences.clear();
  notifications.clear();
  mockOutbox.length = 0;
}

module.exports = {
  nonces,
  links,
  processedEvents,
  blockedLineUsers,
  preferences,
  notifications,
  mockOutbox,
  reset,
};
