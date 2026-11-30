import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { answerWithEvidence } from "../services/chat-api/src/index.js";

const { items } = JSON.parse(await readFile(new URL("../data/fixtures/news-items.v1.json", import.meta.url), "utf8"));
const verifiedItems = items.filter((item) => item.verificationStatus === "verified");
const staticPaths = new Map([
  ["/", "index.html"], ["/index.html", "index.html"], ["/recommendation.js", "recommendation.js"],
  ["/demo-items.js", "demo-items.js"], ["/connected-mode.js", "connected-mode.js"],
]);
const env = { ...process.env, INFERENCE_SERVICE_URL: process.env.OLLAMA_MODEL ? "http://127.0.0.1:11434" : "" };

const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    if (request.method === "POST" && pathname === "/api/chat") {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 16384) return json(response, 413, { error: "問題太長。" });
      }
      let question;
      try { question = JSON.parse(body).question; } catch { return json(response, 400, { error: "問題格式錯誤。" }); }
      if (typeof question !== "string" || !question.trim() || Array.from(question).length > 1200) {
        return json(response, 400, { error: "請輸入 1 到 1200 字的問題。" });
      }
      return json(response, 200, await answerWithEvidence(env, question, verifiedItems));
    }
    if (request.method === "GET") {
      if (pathname === "/api/fixture") return json(response, 200, { items: verifiedItems });
      if (pathname === "/config.js") return send(response, 200, "text/javascript", "window.LAW_RADAR_CONFIG = { fixtureMode: true };");
      const file = staticPaths.get(pathname);
      if (file) return send(response, 200, file.endsWith(".html") ? "text/html" : "text/javascript",
        await readFile(new URL(file, import.meta.url)));
    }
    return json(response, 404, { error: "查無頁面。" });
  } catch (error) {
    console.error(error.message);
    if (!response.headersSent) json(response, 500, { error: "本機驗收服務暫時無法使用。" });
  }
});

server.listen(Number(process.env.LAW_RADAR_DEMO_PORT ?? 8788), "127.0.0.1", () => {
  console.log(`法訊雷達本機驗收  http://127.0.0.1:${server.address().port}`);
});

function send(response, status, type, body) {
  response.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  response.end(body);
}

function json(response, status, body) {
  send(response, status, "application/json", JSON.stringify(body));
}
