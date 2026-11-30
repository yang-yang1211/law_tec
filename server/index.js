// server/index.js
// 法訊雷達｜伺服器入口（目前只有 LINE 相關路由，Issue #5）
// 啟動：node server/index.js   （PORT 預設 3000）
//
// 路由：
//   POST /line/webhook              LINE Webhook（需原始 body 驗簽）
//   GET  /line/link?linkToken=...   網站連結頁（使用者從 LINE 點進來）
//   POST /line/link                 送出登入表單 → 302 導向 LINE accountLink
//   POST /api/line/link/start       { webUserId, linkToken } → { redirectUrl }
//   GET  /api/line/link/status?webUserId=...
//   POST /api/line/unlink           { webUserId }
//   POST /api/line/mock/link-token  { lineUserId } → { linkToken }（僅模擬模式）
//   GET  /api/line/preferences?webUserId=...
//   POST /api/line/preferences      { webUserId, consent?, notificationsEnabled?, topicTags?, audienceTags? }
//   POST /api/line/notify/preview   用共用 fixture 試算誰會收到通知，不送出
//   POST /api/line/notify/run       用共用 fixture 執行通知（僅模擬模式；實際推播要另外確認後手動執行）
//
// ⚠ 模擬：webUserId 目前由請求傳入。正式版必須改由登入 session 取得，不可信任前端。

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const webhook = require("./line/webhook");
const accountLink = require("./line/account-link");
const preferences = require("./line/preferences");
const notifications = require("./line/notifications");
const store = require("./line/store");

const FIXTURE_PATH = path.join(__dirname, "..", "data", "fixtures", "news-items.v1.json");

function loadFixtureItems() {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")).items;
}

// 本機開發時讓 prototype（file:// 或其他 port）可以呼叫 API
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const MAX_BODY_BYTES = 1024 * 1024;

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS });
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

function linkPageHtml(linkToken) {
  const body = linkToken
    ? `<p class="mock">測試流程：網站登入驗證尚未接上。請勿輸入真實帳號資料；本頁只使用測試帳號 ID。</p>
      <form method="post" action="/line/link">
        <input type="hidden" name="linkToken" value="${escapeHtml(linkToken)}">
        <label>測試網站帳號 ID<input name="webUserId" value="demo-web-user" required></label>
        <button type="submit">以測試帳號連結 LINE</button>
      </form>`
    : `<p>連結網址不完整，請回到 LINE 重新輸入「連結」。</p>`;
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>連結 LINE 帳號</title>
<style>body{margin:0;padding:24px 16px;font-family:"Noto Sans TC",system-ui,sans-serif;background:#f6f8f5;color:#1c2923}
main{max-width:420px;margin:auto;background:#fff;border:1px solid #e5ebe6;border-radius:16px;padding:20px}
h1{font-size:20px;margin:0 0 12px}.mock{background:#fff4dc;color:#8a5a00;padding:6px 10px;border-radius:8px;font-size:13px}
label{display:grid;gap:6px;margin:16px 0;font-size:14px}input{font:inherit;padding:10px;border:1px solid #cfd8d2;border-radius:10px}
button{width:100%;font:inherit;padding:12px;border:0;border-radius:10px;background:#246b4b;color:#fff}</style></head>
<body><main><h1>連結 LINE 帳號</h1>${body}</main></body></html>`;
}

function parseJson(raw) {
  try {
    return JSON.parse(raw.toString("utf8") || "{}");
  } catch {
    return null;
  }
}

function createServer({ env = process.env } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, CORS_HEADERS);
        return res.end();
      }

      if (req.method === "POST" && url.pathname === "/line/webhook") {
        const rawBody = await readRawBody(req);
        const result = await webhook.handleWebhook({ rawBody, signature: req.headers["x-line-signature"], env });
        return sendJson(res, result.status, result.body);
      }

      // 網站連結頁：使用者從 LINE 點連結進來 → 登入（目前為模擬）→ 導向 LINE 完成連結
      if (req.method === "GET" && url.pathname === "/line/link") {
        return sendHtml(res, 200, linkPageHtml(url.searchParams.get("linkToken") || ""));
      }
      if (req.method === "POST" && url.pathname === "/line/link") {
        const form = new URLSearchParams((await readRawBody(req)).toString("utf8"));
        const { redirectUrl } = accountLink.startLink(form.get("webUserId"), form.get("linkToken"));
        res.writeHead(302, { Location: redirectUrl });
        return res.end();
      }

      if (req.method === "GET" && url.pathname === "/api/line/link/status") {
        const webUserId = url.searchParams.get("webUserId");
        if (!webUserId) return sendJson(res, 400, { error: "webUserId 必填" });
        return sendJson(res, 200, accountLink.getLinkStatus(webUserId));
      }

      if (req.method === "GET" && url.pathname === "/api/line/preferences") {
        const webUserId = url.searchParams.get("webUserId");
        if (!webUserId) return sendJson(res, 400, { error: "webUserId 必填" });
        return sendJson(res, 200, {
          ...preferences.getPreferences(webUserId),
          vocabulary: { topicTags: preferences.TOPIC_TAGS, audienceTags: preferences.AUDIENCE_TAGS },
        });
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/line/")) {
        const body = parseJson(await readRawBody(req));
        if (!body) return sendJson(res, 400, { error: "invalid_json" });

        if (url.pathname === "/api/line/link/start") {
          return sendJson(res, 200, accountLink.startLink(body.webUserId, body.linkToken));
        }
        if (url.pathname === "/api/line/unlink") {
          if (!body.webUserId) return sendJson(res, 400, { error: "webUserId 必填" });
          return sendJson(res, 200, accountLink.unlink(body.webUserId));
        }
        if (url.pathname === "/api/line/mock/link-token" && accountLink.isMockMode(env)) {
          return sendJson(res, 200, await accountLink.issueLinkToken(body.lineUserId, { env }));
        }
        if (url.pathname === "/api/line/preferences") {
          const { webUserId, ...patch } = body;
          return sendJson(res, 200, preferences.updatePreferences(webUserId, patch));
        }
        if (url.pathname === "/api/line/notify/preview") {
          const results = await notifications.runNotifications(loadFixtureItems(), { env, dryRun: true });
          return sendJson(res, 200, { mock: accountLink.isMockMode(env), results });
        }
        if (url.pathname === "/api/line/notify/run" && accountLink.isMockMode(env)) {
          const results = await notifications.runNotifications(loadFixtureItems(), { env });
          return sendJson(res, 200, { mock: true, results, outbox: store.mockOutbox });
        }
      }

      return sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      const status = err.status || (/必填/.test(err.message) ? 400 : 500);
      if (status === 500) console.error(err);
      return sendJson(res, status, { error: status === 500 ? "internal_error" : err.message });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, () => {
    const mode = accountLink.isMockMode() ? "模擬模式（不呼叫 LINE API）" : "LINE API 模式";
    console.log(`法訊雷達 server: http://localhost:${port}  ${mode}`);
  });
}

module.exports = { createServer };
