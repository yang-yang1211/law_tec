// tests/line-notifications.test.js
// 法訊雷達｜Issue #6 模擬測試：符合條件才送、各種不送的情況、重送與 API 失敗不重複
// 執行：node --test tests/
// 測試用 NewsItem 為虛構資料；不呼叫 LINE API → 結果屬「模擬」，不是 API 實測。

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../server/line/store");
const preferences = require("../server/line/preferences");
const notifications = require("../server/line/notifications");

const TEST_USER = "U-test-1";
const ENV = { LINE_CHANNEL_SECRET: "test-secret", LINE_MOCK: "true", LINE_TEST_USER_ID: TEST_USER };

// 虛構、已標 verified 的測試資料，只存在於測試中，不寫進共用 fixture
function verifiedItem(overrides = {}) {
  return {
    id: "test-rent-verified-001",
    recordType: "bill",
    title: "測試法訊：租屋相關提案（虛構）",
    summary: "測試用摘要，不代表真實法律資訊。",
    topicTags: ["租屋權益"],
    audienceTags: ["租屋族"],
    billStage: "third_reading_passed",
    legalEffect: "not_promulgated",
    sourceStatusText: null,
    meetingStatus: null,
    publishedAt: "2026-11-20T09:00:00+08:00",
    updatedAt: "2026-11-28T15:30:00+08:00",
    meetingDate: null,
    source: {
      organization: "測試來源",
      documentTitle: null,
      url: "https://example.test/source/001",
      publishedAt: null,
      accessedAt: null,
      citationLocator: null,
    },
    sourceExcerpt: "測試摘錄",
    verificationStatus: "verified",
    verifiedAt: "2026-11-28T16:00:00+08:00",
    verifiedBy: "C",
    notificationLevel: "important",
    ...overrides,
  };
}

// 建立一位「全部條件都符合」的使用者，再用 overrides 拿掉某個條件
function setupUser({ webUserId = "web-user-1", lineUserId = TEST_USER, prefs = {} } = {}) {
  store.links.set(webUserId, { lineUserId, linkedAt: "2026-11-29T10:00:00+08:00" });
  preferences.updatePreferences(webUserId, {
    consent: true,
    notificationsEnabled: true,
    topicTags: ["租屋權益"],
    audienceTags: [],
    ...prefs,
  });
}

function run(item = verifiedItem(), options = {}) {
  return notifications.notifyItem(item, { env: ENV, ...options });
}

test.beforeEach(() => store.reset());

test("符合全部條件：送出一則，內容含摘要、狀態、更新時間、官方來源", async () => {
  setupUser();
  const [result] = await run();
  assert.equal(result.sent, true);
  assert.equal(store.mockOutbox.length, 1);

  const { to, text } = store.mockOutbox[0];
  assert.equal(to, TEST_USER);
  assert.match(text, /測試用摘要/);
  assert.match(text, /立法院進度：三讀通過/);
  assert.match(text, /公布／施行：尚未公布/); // 三讀不顯示為生效
  assert.match(text, /更新時間：/);
  assert.match(text, /https:\/\/example\.test\/source\/001/);
});

const blockedCases = [
  ["未同意", () => setupUser({ prefs: { consent: false } }), "no_consent"],
  ["通知關閉", () => setupUser({ prefs: { notificationsEnabled: false } }), "disabled"],
  ["標籤不符", () => setupUser({ prefs: { topicTags: ["勞動保障"] } }), "no_tag_match"],
  ["非指定測試帳號", () => setupUser({ lineUserId: "U-someone-else" }), "not_test_user"],
  ["已封鎖官方帳號", () => { setupUser(); store.blockedLineUsers.add(TEST_USER); }, "blocked"],
];
for (const [name, setup, reason] of blockedCases) {
  test(`不送：${name}`, async () => {
    setup();
    const [result] = await run();
    assert.equal(result.reason, reason);
    assert.equal(store.mockOutbox.length, 0);
  });
}

test("不送：已解除連結（偏好還在，但沒有連結對象）", async () => {
  setupUser();
  store.links.delete("web-user-1");
  assert.deepEqual(await run(), []);
  assert.equal(notifications.decide(verifiedItem(), "web-user-1", { env: ENV }).reason, "not_linked");
  assert.equal(store.mockOutbox.length, 0);
});

const itemCases = [
  ["待核資料", { verificationStatus: "pending" }, "not_verified"],
  ["需複核資料", { verificationStatus: "needs_review" }, "not_verified"],
  ["非重要等級", { notificationLevel: "none" }, "not_important"],
];
for (const [name, overrides, reason] of itemCases) {
  test(`不送：${name}`, async () => {
    setupUser();
    const [result] = await run(verifiedItem(overrides));
    assert.equal(result.reason, reason);
    assert.equal(store.mockOutbox.length, 0);
  });
}

test("不送：沒有官方來源網址", async () => {
  setupUser();
  const item = verifiedItem();
  item.source = { ...item.source, url: null };
  assert.equal((await run(item))[0].reason, "missing_source");
});

test("不送：未設定 LINE_TEST_USER_ID", async () => {
  setupUser();
  const [result] = await run(verifiedItem(), { env: { ...ENV, LINE_TEST_USER_ID: "" } });
  assert.equal(result.reason, "no_test_user");
});

test("共用 fixture 的 pending 示意資料不會送出", async () => {
  setupUser({ prefs: { audienceTags: ["租屋族"] } });
  const fixture = require("../data/fixtures/news-items.v1.json");
  const results = await notifications.runNotifications(fixture.items, { env: ENV });
  assert.ok(results.every(r => !r.sent));
  assert.equal(store.mockOutbox.length, 0);
});

test("重複執行（例如 Webhook 重送觸發）：同一則只送一次", async () => {
  setupUser();
  await run();
  const [second] = await run();
  assert.equal(second.reason, "already_sent");
  assert.equal(store.mockOutbox.length, 1);
});

test("資料更新後（updatedAt 改變）可再通知一次", async () => {
  setupUser();
  await run();
  await run(verifiedItem({ updatedAt: "2026-12-01T10:00:00+08:00" }));
  assert.equal(store.mockOutbox.length, 2);
});

test("API 失敗後重試沿用同一個 retry key；成功後不再送", async () => {
  setupUser();
  const env = { ...ENV, LINE_MOCK: "false", LINE_CHANNEL_ACCESS_TOKEN: "fake-token" };
  const calls = [];
  const responses = [{ ok: false, status: 500 }, { ok: true, status: 200 }];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return responses[calls.length - 1];
  };

  const [first] = await run(verifiedItem(), { env, fetchImpl });
  assert.equal(first.reason, "push_failed");
  const [second] = await run(verifiedItem(), { env, fetchImpl });
  assert.equal(second.sent, true);
  const [third] = await run(verifiedItem(), { env, fetchImpl });
  assert.equal(third.reason, "already_sent");

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://api.line.me/v2/bot/message/push"); // 只用 Push，不用群發
  const key0 = calls[0].init.headers["X-Line-Retry-Key"];
  assert.ok(key0);
  assert.equal(calls[1].init.headers["X-Line-Retry-Key"], key0);
  assert.equal(JSON.parse(calls[0].init.body).to, TEST_USER);
});

test("LINE 回 409（retry key 已被接受）視為已送出", async () => {
  setupUser();
  const env = { ...ENV, LINE_MOCK: "false", LINE_CHANNEL_ACCESS_TOKEN: "fake-token" };
  const [result] = await run(verifiedItem(), { env, fetchImpl: async () => ({ ok: false, status: 409 }) });
  assert.equal(result.sent, true);
});

test("dryRun 只試算，不送也不記錄", async () => {
  setupUser();
  const [result] = await run(verifiedItem(), { dryRun: true });
  assert.equal(result.reason, "eligible");
  assert.equal(store.mockOutbox.length, 0);
  assert.equal(store.notifications.size, 0);
});

test("偏好：撤回同意時通知一併關閉；未同意不能單獨開啟通知；不在詞彙表的標籤被丟掉", () => {
  preferences.updatePreferences("u", { consent: true, notificationsEnabled: true, topicTags: ["租屋權益", "亂寫"] });
  assert.deepEqual(preferences.getPreferences("u").topicTags, ["租屋權益"]);
  preferences.updatePreferences("u", { consent: false });
  assert.equal(preferences.getPreferences("u").notificationsEnabled, false);
  preferences.updatePreferences("u", { notificationsEnabled: true });
  assert.equal(preferences.getPreferences("u").notificationsEnabled, false);
});
