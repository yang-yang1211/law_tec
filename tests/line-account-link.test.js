// tests/line-account-link.test.js
// 法訊雷達｜Issue #5 模擬測試：帳號連結、解除、無效 nonce、錯誤簽章、重送事件
// 執行：node --test tests/
// 全部使用假 secret 與假事件，不呼叫 LINE API → 結果屬「模擬」，不是 API 實測。

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const store = require("../server/line/store");
const accountLink = require("../server/line/account-link");
const { handleWebhook, verifySignature } = require("../server/line/webhook");
const { createServer } = require("../server/index");

const SECRET = "test-channel-secret";
const ENV = { LINE_CHANNEL_SECRET: SECRET, LINE_MOCK: "true" };
const NOW = Date.parse("2026-11-29T10:00:00+08:00");

function sign(body, secret = SECRET) {
  return crypto.createHmac("sha256", secret).update(body).digest("base64");
}

function linkEvent({ nonce, result = "ok", userId = "U-test-1", id = "evt-1", redelivery = false }) {
  return {
    type: "accountLink",
    mode: "active",
    timestamp: NOW,
    source: { type: "user", userId },
    webhookEventId: id,
    deliveryContext: { isRedelivery: redelivery },
    link: { result, nonce },
  };
}

function send(events, { secret = SECRET, now = NOW, signature } = {}) {
  const rawBody = Buffer.from(JSON.stringify({ destination: "Uxxx", events }));
  return handleWebhook({ rawBody, signature: signature ?? sign(rawBody, secret), env: ENV, now });
}

function startAndGetNonce(webUserId) {
  const { redirectUrl } = accountLink.startLink(webUserId, "mock-link-token", NOW);
  return new URL(redirectUrl).searchParams.get("nonce");
}

test.beforeEach(() => store.reset());

test("成功連結：有效 nonce 建立對應，狀態變為已連結", async () => {
  const nonce = startAndGetNonce("web-user-1");
  const res = await send([linkEvent({ nonce })]);
  assert.equal(res.status, 200);
  assert.equal(res.body.results[0].ok, true);
  assert.equal(accountLink.getLinkStatus("web-user-1").linked, true);
  assert.equal(accountLink.getLineUserId("web-user-1"), "U-test-1");
  assert.equal("lineUserId" in accountLink.getLinkStatus("web-user-1"), false); // 前端看不到 LINE ID
});

test("解除連結：狀態回到未連結，查不到 LINE user ID", async () => {
  await send([linkEvent({ nonce: startAndGetNonce("web-user-1") })]);
  assert.deepEqual(accountLink.unlink("web-user-1"), { ok: true, wasLinked: true });
  assert.equal(accountLink.getLinkStatus("web-user-1").linked, false);
  assert.equal(accountLink.getLineUserId("web-user-1"), null);
});

test("無效 nonce：不建立任何對應", async () => {
  const res = await send([linkEvent({ nonce: "not-a-real-nonce" })]);
  assert.equal(res.body.results[0].reason, "invalid_nonce");
  assert.equal(store.links.size, 0);
});

test("nonce 只能用一次：第二次使用被拒，原對應不變", async () => {
  const nonce = startAndGetNonce("web-user-1");
  await send([linkEvent({ nonce, id: "evt-1" })]);
  const res = await send([linkEvent({ nonce, id: "evt-2", userId: "U-attacker" })]);
  assert.equal(res.body.results[0].reason, "invalid_nonce");
  assert.equal(accountLink.getLineUserId("web-user-1"), "U-test-1");
});

test("nonce 過期：超過 10 分鐘被拒", async () => {
  const nonce = startAndGetNonce("web-user-1");
  const res = await send([linkEvent({ nonce })], { now: NOW + accountLink.NONCE_TTL_MS + 1 });
  assert.equal(res.body.results[0].reason, "invalid_nonce");
  assert.equal(store.links.size, 0);
});

test("LINE 回傳 result=failed：不建立對應", async () => {
  const res = await send([linkEvent({ nonce: startAndGetNonce("web-user-1"), result: "failed" })]);
  assert.equal(res.body.results[0].reason, "link_failed");
  assert.equal(store.links.size, 0);
});

test("錯誤簽章：401，不處理事件，nonce 仍可正常使用", async () => {
  const nonce = startAndGetNonce("web-user-1");
  assert.equal((await send([linkEvent({ nonce })], { secret: "wrong-secret" })).status, 401);
  assert.equal((await send([linkEvent({ nonce })], { signature: "" })).status, 401);
  assert.equal(store.links.size, 0);
  assert.equal(store.processedEvents.size, 0);
  assert.equal((await send([linkEvent({ nonce })])).body.results[0].ok, true);
});

test("簽章必須對原始 body：內容被改過就失敗", async () => {
  const raw = Buffer.from('{"events":[]}');
  assert.equal(verifySignature(raw, sign(raw), SECRET), true);
  assert.equal(verifySignature(Buffer.from('{"events": []}'), sign(raw), SECRET), false);
});

test("重送事件：同一 webhookEventId 只處理一次，解除後重送不會重新連結", async () => {
  const event = linkEvent({ nonce: startAndGetNonce("web-user-1"), id: "evt-dup" });
  await send([event]);
  accountLink.unlink("web-user-1");
  const res = await send([{ ...event, deliveryContext: { isRedelivery: true } }]);
  assert.equal(res.body.results[0].skipped, "duplicate");
  assert.equal(accountLink.getLinkStatus("web-user-1").linked, false);
});

test("LINE 後台 Verify（空事件）回 200", async () => {
  assert.equal((await send([])).status, 200);
});

test("模擬模式取得 linkToken 不會呼叫網路", async () => {
  const fetchImpl = () => { throw new Error("不應呼叫 fetch"); };
  const result = await accountLink.issueLinkToken("U-test-1", { env: ENV, fetchImpl });
  assert.equal(result.mock, true);
});

test("API 模式：issueLinkToken 打正確網址並帶 token（假 fetch）", async () => {
  let called;
  const fetchImpl = async (url, init) => {
    called = { url, init };
    return { ok: true, json: async () => ({ linkToken: "real-token" }) };
  };
  const env = { LINE_MOCK: "false", LINE_CHANNEL_ACCESS_TOKEN: "fake-access-token" };
  const result = await accountLink.issueLinkToken("U-test-1", { env, fetchImpl });
  assert.equal(result.linkToken, "real-token");
  assert.equal(called.url, "https://api.line.me/v2/bot/user/U-test-1/linkToken");
  assert.equal(called.init.headers.Authorization, "Bearer fake-access-token");
});

test("HTTP：webhook 用原始 body 驗簽，連結狀態 API 可查", async () => {
  const server = createServer({ env: ENV }).listen(0);
  await new Promise(r => server.once("listening", r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const start = await fetch(`${base}/api/line/link/start`, {
      method: "POST",
      body: JSON.stringify({ webUserId: "web-user-1", linkToken: "mock-link-token" }),
    }).then(r => r.json());
    const nonce = new URL(start.redirectUrl).searchParams.get("nonce");

    const body = JSON.stringify({ events: [linkEvent({ nonce })] });
    const bad = await fetch(`${base}/line/webhook`, {
      method: "POST", body, headers: { "x-line-signature": sign(body, "wrong") },
    });
    assert.equal(bad.status, 401);

    const ok = await fetch(`${base}/line/webhook`, {
      method: "POST", body, headers: { "x-line-signature": sign(body) },
    });
    assert.equal(ok.status, 200);

    const status = await fetch(`${base}/api/line/link/status?webUserId=web-user-1`).then(r => r.json());
    assert.equal(status.linked, true);
  } finally {
    server.close();
  }
});
