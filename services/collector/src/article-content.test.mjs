import assert from "node:assert/strict";
import test from "node:test";
import { extractLawArticleText, fingerprintSourceContent } from "./article-content.mjs";

const source = {
  id: "moj_labor_work_hours",
  sourceRecordId: "N0030001#30",
  officialTitle: "勞動基準法第30條",
};

function html({ chromeDate, article = "雇主應置備勞工出勤紀錄，並保存五年。正常工作時間每日不得超過八小時。" }) {
  return `<html><body><p>頁面更新：${chromeDate}</p><script>window.renderedAt='${chromeDate}'</script><h2>條文內容</h2><div>第 30 條 ${article}</div><footer>最新訊息</footer></body></html>`;
}

test("law article fingerprint ignores changing HTML outside the article text", async () => {
  const firstHtml = html({ chromeDate: "2026/11/30 12:00" });
  const nextHtml = html({ chromeDate: "2026/11/30 12:01" });
  const first = await fingerprintSourceContent(source, firstHtml, "a".repeat(64), "2026-11-29");
  const next = await fingerprintSourceContent(source, nextHtml, "b".repeat(64), "2026-11-30");

  assert.equal(first.basis, "law_article_text_v1");
  assert.equal(next.basis, "law_article_text_v1");
  assert.equal(first.contentHash, next.contentHash);
  assert.notEqual(firstHtml, nextHtml);
});

test("a changed article body produces a new fingerprint", async () => {
  const first = await fingerprintSourceContent(source, html({ chromeDate: "12:00" }), "a".repeat(64));
  const changed = await fingerprintSourceContent(source, html({
    chromeDate: "12:01",
    article: "雇主應置備勞工出勤紀錄，並保存五年。正常工作時間每日不得超過七小時。",
  }), "b".repeat(64));

  assert.notEqual(first.contentHash, changed.contentHash);
});

test("unsupported or unsafe extraction falls back to exact raw-byte hash", async () => {
  const rawHash = "c".repeat(64);
  const unsupported = await fingerprintSourceContent({ id: "moi_rental_law" }, "csv", rawHash);
  const extractionFailed = await fingerprintSourceContent(source, "<html>改版</html>", rawHash);

  assert.deepEqual(unsupported, { contentHash: rawHash, basis: "raw_bytes_sha256" });
  assert.deepEqual(extractionFailed, { contentHash: rawHash, basis: "raw_bytes_sha256_fallback" });
  assert.equal(extractLawArticleText("<html>改版</html>", source.sourceRecordId), null);
});
