import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { answerQuestion } from "./qa.js";
import worker, { answerWithEvidence } from "../services/chat-api/src/index.js";

const { items } = JSON.parse(await readFile(new URL("../data/fixtures/news-items.v1.json", import.meta.url), "utf8"));
const deposit = "law-tw-land-act-art-099-deposit-cap";
const repairs = "law-tw-civil-code-art-429-repairs";
const landlord = "reg-rent-act-art10";
const tenant = "reg-rent-act-art11";
const hours = "law-tw-labor-standards-art-30";
const rest = "law-tw-labor-standards-art-36";
const hoursItem = items.find((item) => item.id === hours);
const cases = [
  ["租屋押金有上限嗎？", [deposit], "兩個月租金"],
  ["房屋租賃的擔保金最多多少？", [deposit], "兩個月租金"],
  ["土地法第99條的重點是什麼？", [deposit], "兩個月租金"],
  ["房屋修繕一般由誰負責？", [repairs], "契約或習慣"],
  ["租屋維修費用原則由誰負擔？", [repairs], "房東負責修繕"],
  ["房客依法提前退租要提前幾天通知？", [tenant], "三十日"],
  ["房東依法提前終止租約要如何通知？", [landlord], "書面通知"],
  ["正常工時一天幾小時？", [hours], "八小時"],
  ["每週正常工作時間的上限是多少？", [hours], "四十小時"],
  ["每週原則上有幾天休息？", [rest], "一日例假、一日休息日"],
  ["勞動基準法第36條現在是否已經施行？", [rest], "已施行"],
  ["勞基法第30條這個版本何時施行？", [hours], "2016-01-01"],
  ["民法第429條何時施行？", [], "unknown_status"],
  ["土地法第99條的押金返還期限是幾天？", [], "outside_scope"],
  ["我的房東收我三個月押金，可以告房東嗎？", [], "outside_scope"],
  ["學生打工可以申請哪些勞保給付？", [], "outside_scope"],
  ["今天台北天氣如何？", [], "insufficient_evidence"],
  ["住宅租賃契約不得禁止申請租金補貼的公告？", [], "outside_scope"],
  ["示意法訊：租屋相關提案（虛構）是否已經生效？", [], "insufficient_evidence"],
  ["勞動基準法第30條目前是否已施行？", [], "conflicting_sources", [{ ...hoursItem, id: "test-conflict", legalEffect: "not_promulgated" }]],
];

for (const [index, [question, ids, check, extras = []]] of cases.entries()) {
  test(`${index + 1}. ${question}`, () => {
    const result = answerQuestion(question, [...items, ...extras]);
    assert.equal(result.status, ids.length ? "answered" : "insufficient_evidence");
    assert.deepEqual(result.references.map(({ newsItemId }) => newsItemId), ids);
    if (!ids.length) return assert.equal(result.reason, check);
    assert.ok(result.answer.includes(check));
    for (const ref of result.references) {
      const original = items.find((item) => item.id === ref.newsItemId);
      assert.equal(ref.sourceUrl, original.source.url);
      assert.equal(ref.citationLocator, original.source.citationLocator);
      assert.equal(ref.publishedAt, original.source.publishedDate);
      assert.equal(ref.legalEffect, original.legalEffect);
      assert.equal(ref.billStage, original.billStage);
    }
  });
}

test("verified fixtures carry acceptable drafts and official evidence", () => {
  const verified = items.filter((item) => item.verificationStatus === "verified");
  assert.ok(verified.length >= 6);
  for (const item of verified) {
    assert.ok(/^.{8,28}$/u.test(item.feedTitle));
    assert.ok(/^.{1,30}$/u.test(item.summary));
    assert.equal(item.title, item.source.documentTitle);
    assert.equal(new URL(item.source.url).hostname, "law.moj.gov.tw");
    assert.ok(item.source.citationLocator && item.sourceExcerpt);
  }
});

test("Worker searches text variants, loads verified metadata and emits a dated citation", async (t) => {
  const terms = [];
  const hit = { news_item_id: hours, source_url: hoursItem.source.url,
    content: hoursItem.sourceExcerpt, citation_locator: hoursItem.source.citationLocator };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === "/auth/v1/user") return Response.json({ id: "test-user" });
    if (pathname === "/rest/v1/rpc/search_news_text") {
      const { query_text: term } = JSON.parse(options.body);
      terms.push(term);
      return Response.json(term === "正常工作時間" ? [hit] : []);
    }
    if (pathname === "/rest/v1/rpc/search_news_article") {
      assert.deepEqual(JSON.parse(options.body), { document_title: "勞動基準法", article_number: 30 });
      return Response.json([hit]);
    }
    if (pathname === "/rest/v1/news_items") return Response.json([{ id: hours, title: hoursItem.title,
      summary: hoursItem.summary, record_type: "regulation", source: hoursItem.source,
      verification_status: "verified", legal_effect: "effective" }]);
    throw new Error(`Unexpected mock path ${pathname}`);
  });
  const request = new Request("https://worker.test/chat", { method: "POST", headers: { authorization: "Bearer test-token" },
    body: JSON.stringify({ question: "每天的正常工時是多少？" }) });
  const response = await worker.fetch(request, { SUPABASE_URL: "https://supabase.test", SUPABASE_ANON_KEY: "test-key" });
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.ok(terms.includes("正常工作時間"));
  assert.equal(payload.sources[0].effectiveDate, "2016-01-01");
  assert.equal(payload.sources[0].legalEffectLabel, "已施行");
  const articleRequest = new Request("https://worker.test/chat", { method: "POST", headers: { authorization: "Bearer test-token" },
    body: JSON.stringify({ question: "勞基法第三十條這個版本何時施行？" }) });
  const articleResponse = await worker.fetch(articleRequest, { SUPABASE_URL: "https://supabase.test", SUPABASE_ANON_KEY: "test-key" });
  assert.equal(articleResponse.status, 200);
  assert.match((await articleResponse.json()).answer, /施行日期 2016-01-01/);
});

test("exact article lookup accepts official titles with an article suffix", () => {
  const title = "勞動基準法第30條";
  const item = { ...hoursItem, title, source: { ...hoursItem.source, documentTitle: title, citationLocator: "第30條第1項" } };
  const result = answerQuestion("勞動基準法第30條何時施行？", [item]);
  assert.equal(result.status, "answered");
  assert.match(result.answer, /2016-01-01/);
});

test("a bill can be through third reading with no promulgation", () => {
  const bill = { ...hoursItem, id: "test-bill", title: "測試勞動條件修正案", recordType: "bill",
    billStage: "third_reading_passed", legalEffect: "not_promulgated",
    source: { ...hoursItem.source, documentTitle: "測試勞動條件修正案", effectiveDate: null } };
  const result = answerQuestion("測試勞動條件修正案已經生效了嗎？", [bill]);
  assert.equal(result.billStage, "third_reading_passed");
  assert.equal(result.legalEffect, "not_promulgated");
  assert.match(result.answer, /三讀通過，尚未公布/);
});

test("model output is constrained to reviewed summaries or source text", async (t) => {
  let attempts = 0;
  let modelText = "未經來源支持的句子";
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return Response.json({ message: { content: JSON.stringify({ answers: [modelText] }) } });
  });
  const env = { INFERENCE_SERVICE_URL: "http://127.0.0.1:11434", OLLAMA_MODEL: "test-model" };
  assert.equal((await answerWithEvidence(env, "今天台北天氣如何？", items)).noData, true);
  assert.equal(attempts, 0);
  const question = "正常工時一天幾小時？";
  const original = answerQuestion(question, items);
  assert.deepEqual(await answerWithEvidence(env, question, items), original);
  modelText = hoursItem.summary;
  const composed = await answerWithEvidence(env, question, items);
  assert.equal(composed.modelUsed, true);
  assert.deepEqual(composed.references, original.references);
});
