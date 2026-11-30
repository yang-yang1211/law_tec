// tests/line-chat.test.js
// 法訊雷達｜Issue #5：LINE 訊息「連結」→ 回覆網站連結頁 → 網站導向 LINE 完成連結
// 執行：node --test tests/
// 全部使用假 secret、假事件與假 fetch，不呼叫 LINE API。

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const store = require("../server/line/store");
const accountLink = require("../server/line/account-link");
const { handleWebhook } = require("../server/line/webhook");
const { createServer } = require("../server/index");

const SECRET = "test-channel-secret";
const TEST_USER = "U-test-1";
const ENV = {
  LINE_CHANNEL_SECRET: SECRET,
  LINE_MOCK: "true",
  LINE_TEST_USER_ID: TEST_USER,
  PUBLIC_BASE_URL: "https://example.test/",
};

function sign(body) {
  return crypto.createHmac("sha256", SECRET).update(body).digest("base64");
}

function textEvent(text, { userId = TEST_USER, id = "evt-msg-1" } = {}) {
  return {
    type: "message",
    replyToken: "reply-token-1",
    source: { type: "user", userId },
    webhookEventId: id,
    message: { type: "text", id: "m1", text },
  };
}

function send(events, { env = ENV, fetchImpl } = {}) {
  const rawBody = Buffer.from(JSON.stringify({ events }));
  return handleWebhook({ rawBody, signature: sign(rawBody), env, fetchImpl });
}

test.beforeEach(() => store.reset());

test("輸入「連結」：回覆含 linkToken 的網站連結頁網址", async () => {
  const res = await send([textEvent("連結")]);
  assert.equal(res.body.results[0].action, "link_url_sent");
  const reply = store.mockOutbox[0];
  assert.equal(reply.type, "reply");
  const url = new URL(reply.text.match(/https:\/\/\S+/)[0]);
  assert.equal(url.origin + url.pathname, "https://example.test/line/link");
  assert.match(url.searchParams.get("linkToken"), /^mock-link-token-/);
});

test("「綁定」也可以觸發；其他文字只回說明", async () => {
  await send([textEvent("綁定", { id: "a" })]);
  await send([textEvent("你好", { id: "b" })]);
  assert.match(store.mockOutbox[0].text, /\/line\/link\?linkToken=/);
  assert.match(store.mockOutbox[1].text, /輸入「連結」/);
});

test("非測試帳號傳訊息：不回覆、不發 linkToken", async () => {
  const res = await send([textEvent("連結", { userId: "U-stranger" })]);
  assert.equal(res.body.results[0].reason, "not_test_user");
  assert.equal(store.mockOutbox.length, 0);
});

test("沒設定 PUBLIC_BASE_URL：不回覆壞掉的連結", async () => {
  const res = await send([textEvent("連結")], { env: { ...ENV, PUBLIC_BASE_URL: "" } });
  assert.equal(res.body.results[0].reason, "missing_public_base_url");
  assert.equal(store.mockOutbox.length, 0);
});

test("連結成功／失敗都回覆使用者", async () => {
  const { redirectUrl } = accountLink.startLink("web-user-1", "tok");
  const nonce = new URL(redirectUrl).searchParams.get("nonce");
  const ok = { type: "accountLink", replyToken: "r1", webhookEventId: "e1", source: { userId: TEST_USER }, link: { result: "ok", nonce } };
  const bad = { ...ok, webhookEventId: "e2", link: { result: "ok", nonce: "bad" } };
  await send([ok, bad]);
  assert.match(store.mockOutbox[0].text, /已完成帳號連結/);
  assert.match(store.mockOutbox[1].text, /沒有完成/);
  assert.equal(accountLink.getLineUserId("web-user-1"), TEST_USER);
});

test("API 模式：先發 linkToken，再用 Reply API 回覆（假 fetch）", async () => {
  const env = { ...ENV, LINE_MOCK: "false", LINE_CHANNEL_ACCESS_TOKEN: "fake-token" };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/linkToken")) return { ok: true, json: async () => ({ linkToken: "real-link-token" }) };
    return { ok: true, status: 200 };
  };
  const res = await send([textEvent("連結")], { env, fetchImpl });
  assert.equal(res.body.results[0].ok, true);
  assert.equal(calls[0].url, `https://api.line.me/v2/bot/user/${TEST_USER}/linkToken`);
  assert.equal(calls[1].url, "https://api.line.me/v2/bot/message/reply");
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.replyToken, "reply-token-1");
  assert.match(body.messages[0].text, /linkToken=real-link-token/);
});

test("處理失敗時取消去重標記，LINE 重送可以再試", async () => {
  const env = { ...ENV, LINE_MOCK: "false", LINE_CHANNEL_ACCESS_TOKEN: "fake-token" };
  const fetchImpl = async () => ({ ok: false, status: 500 });
  await assert.rejects(send([textEvent("連結")], { env, fetchImpl }));
  assert.equal(store.processedEvents.has("evt-msg-1"), false);
});

test("網站連結頁：顯示表單（linkToken 有跳脫），送出後導向 LINE accountLink", async () => {
  const server = createServer({ env: ENV }).listen(0);
  await new Promise(r => server.once("listening", r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const html = await fetch(`${base}/line/link?linkToken=${encodeURIComponent('a"><script>')}`).then(r => r.text());
    assert.match(html, /value="a&quot;&gt;&lt;script&gt;"/);
    assert.doesNotMatch(html, /<script>/);

    const res = await fetch(`${base}/line/link`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ linkToken: "tok-1", webUserId: "demo-web-user" }),
    });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location"));
    assert.equal(location.origin + location.pathname, "https://access.line.me/dialog/bot/accountLink");
    assert.equal(location.searchParams.get("linkToken"), "tok-1");
    assert.ok(store.nonces.has(location.searchParams.get("nonce")));
  } finally {
    server.close();
  }
});
