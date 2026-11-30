#!/usr/bin/env node

/**
 * Local, deliberate reviewer CLI for promoting a human-checked NewsItem.
 * This program never runs automatically from the classifier.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
await loadEnvFile(path.join(ROOT, ".env"));

const CONFIG = {
  supabaseUrl: process.env.SUPABASE_URL?.replace(/\/$/, ""),
  serviceRoleKey: (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim(),
};

const TOPIC_TAGS = new Set(["租屋權益", "學生打工", "勞動保障"]);
const AUDIENCE_TAGS = new Set(["租屋族", "學生", "勞工"]);
const RECORD_TYPES = new Set(["bill", "meeting", "regulation", "official_notice"]);
const BILL_STAGES = new Set([
  "proposed", "first_reading", "committee_review", "party_negotiation",
  "second_reading", "third_reading_passed", "executive_reconsideration",
  "legislative_reconsideration", "rejected", "withdrawn", "unknown",
]);
const LEGAL_EFFECTS = new Set([
  "not_promulgated", "promulgated_effective_date_pending", "effective",
  "repealed_or_expired", "unknown", "not_applicable",
]);
const MEETING_STATUSES = new Set(["scheduled", "held", "postponed", "cancelled", "unknown"]);

main().catch((error) => {
  console.error(`錯誤：${cleanMessage(error.message)}`);
  process.exitCode = 1;
});

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  assertConfig();

  if (command === "list") {
    await listOpenTasks();
    return;
  }
  if (command === "show") {
    const options = parseOptions(args);
    if (!options["candidate-id"]) throw new Error("show 需要 --candidate-id <ID>");
    await showCandidate(options["candidate-id"]);
    return;
  }
  if (command === "publish") {
    const options = parseOptions(args);
    for (const name of ["candidate-id", "reviewer", "payload"]) {
      if (!options[name]) throw new Error(`publish 需要 --${name} <值>`);
    }
    if (options.confirm !== true) throw new Error("發布屬於正式資料寫入，請明確加上 --confirm");
    await publishCandidate(options);
    return;
  }
  throw new Error(`未知指令：${command}`);
}

function printHelp() {
  console.log([
    "法訊雷達人工複核工具",
    "",
    "  node services/reviewer/review.mjs list",
    "  node services/reviewer/review.mjs show --candidate-id <ID>",
    "  node services/reviewer/review.mjs publish --candidate-id <ID> --reviewer <代號> --payload <JSON檔> --confirm",
    "",
    "publish 會將人工提供的完整 NewsItem 寫入正式資料表，並標記為 verified。",
    "模型輸出不會自行進入正式資料表。",
  ].join("\n"));
}

async function listOpenTasks() {
  const tasks = await supabaseSelect("review_tasks", {
    select: "id,raw_document_id,candidate_id,reason,status,priority,created_at",
    status: "in.(open,in_progress)",
    order: "created_at.asc",
    limit: "100",
  });
  if (!tasks.length) {
    console.log("目前沒有待複核項目。");
    return;
  }

  console.log(`待複核 ${tasks.length} 筆（最多列出 100 筆）：\n`);
  for (const task of tasks) {
    const [rawRows, candidateRows] = await Promise.all([
      supabaseSelect("raw_documents", { select: "official_title,source_id,source_url,published_at,published_date,fetched_at,is_current", id: `eq.${task.raw_document_id}`, limit: "1" }),
      task.candidate_id
        ? supabaseSelect("news_candidates", { select: "candidate_status,suggested_record_type,suggested_topic_tags,suggested_audience_tags,summary_draft,headline_draft,confidence,review_reason", id: `eq.${task.candidate_id}`, limit: "1" })
        : Promise.resolve([]),
    ]);
    const raw = rawRows[0] || {};
    const candidate = candidateRows[0] || {};
    console.log(`任務：${task.id}`);
    console.log(`候選：${task.candidate_id || "尚未建立"}｜狀態：${candidate.candidate_status || "未知"}`);
    console.log(`來源：${raw.source_id || "未知"}｜標題：${raw.official_title || "未提供"}`);
    console.log(`網址：${raw.source_url || "未提供"}`);
    console.log(`原因：${task.reason}`);
    if (candidate.summary_draft) console.log(`摘要草稿：${candidate.summary_draft}（信心 ${candidate.confidence ?? "未提供"}）`);
    if (candidate.headline_draft) console.log(`短標題草稿：${candidate.headline_draft}`);
    console.log("");
  }
}

async function showCandidate(candidateId) {
  const candidates = await supabaseSelect("news_candidates", {
    select: "*",
    id: `eq.${candidateId}`,
    limit: "1",
  });
  const candidate = candidates[0];
  if (!candidate) throw new Error(`找不到候選資料：${candidateId}`);
  const rawRows = await supabaseSelect("raw_documents", {
    select: "id,source_id,source_url,canonical_url,source_record_id,official_title,published_at,published_date,source_updated_at,fetched_at,content_type,raw_text,raw_storage_path,content_hash,processing_status,check_result,is_current",
    id: `eq.${candidate.raw_document_id}`,
    limit: "1",
  });
  const raw = rawRows[0];
  if (!raw) throw new Error("找不到候選所屬的原始文件");
  if (raw.is_current === false) throw new Error("這筆原始資料已被較新版本取代，不能發布；請先核對 current 版本");
  const sourceRows = await supabaseSelect("source_registry", {
    select: "source_id,organization,source_tier,allowed_hosts",
    source_id: `eq.${raw.source_id}`,
    limit: "1",
  });
  console.log(JSON.stringify({ candidate, rawDocument: { ...raw, raw_text: raw.raw_text?.slice(0, 4000) || null }, source: sourceRows[0] || null }, null, 2));
}

async function publishCandidate(options) {
  const candidateRows = await supabaseSelect("news_candidates", {
    select: "*",
    id: `eq.${options["candidate-id"]}`,
    limit: "1",
  });
  const candidate = candidateRows[0];
  if (!candidate) throw new Error(`找不到候選資料：${options["candidate-id"]}`);
  if (!["source_checked", "classified", "needs_review"].includes(candidate.candidate_status)) {
    throw new Error(`候選狀態 ${candidate.candidate_status} 不允許發布`);
  }

  const rawRows = await supabaseSelect("raw_documents", {
    select: "*",
    id: `eq.${candidate.raw_document_id}`,
    limit: "1",
  });
  const raw = rawRows[0];
  if (!raw) throw new Error("找不到候選所屬的原始文件");
  if (["rejected", "published", "fetch_error"].includes(raw.processing_status)) {
    throw new Error(`原始文件狀態 ${raw.processing_status} 不允許發布`);
  }

  const sources = await supabaseSelect("source_registry", {
    select: "source_id,organization,source_tier,allowed_hosts",
    source_id: `eq.${raw.source_id}`,
    limit: "1",
  });
  const sourceRegistry = sources[0];
  if (!sourceRegistry) throw new Error(`來源未登錄：${raw.source_id}`);

  const payloadPath = path.resolve(process.cwd(), options.payload);
  const payload = await readJson(payloadPath);
  const reviewer = String(options.reviewer).trim();
  if (!/^[A-E]$/.test(reviewer)) throw new Error("reviewer 必須是團隊成員代號 A、B、C、D 或 E");
  validateNewsItem(payload, raw, sourceRegistry);

  const duplicateRows = await supabaseSelect("news_items", {
    select: "id,raw_document_id",
    id: `eq.${payload.id}`,
    limit: "1",
  });
  if (duplicateRows.length) throw new Error(`正式資料 ID 已存在：${payload.id}`);

  const chunks = toChunks(payload, raw);

  const result = await publishReviewedCandidate({
    candidateId: candidate.id,
    reviewer,
    newsItem: toRpcNewsItem(payload),
    chunks,
    note: options.note || "人工複核後發布",
  });
  if (typeof result === "string" && result !== payload.id) {
    throw new Error(`RPC 回傳的資料 ID 不符：預期 ${payload.id}，收到 ${result}`);
  }
  console.log(`已人工核對並發布：${payload.id}`);
  console.log(`原始資料：${raw.id}｜核對者：${reviewer}｜引用片段：${chunks.length}`);
  if (result?.message) console.log(result.message);
}

async function publishReviewedCandidate({ candidateId, reviewer, newsItem, chunks, note }) {
  const rpc = newsItem.feedTitle ? "publish_reviewed_candidate_with_headline" : "publish_reviewed_candidate";
  const rows = await supabaseRequest(`rpc/${rpc}`, {
    method: "POST",
    body: {
      candidate_id: candidateId,
      reviewer,
      item_payload: newsItem,
      chunks_payload: chunks,
      review_note: note,
    },
  });
  return rows[0] ?? rows;
}

function validateNewsItem(item, raw, registry) {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("payload 必須是 NewsItem JSON 物件");
  if (typeof raw.raw_text !== "string" || !raw.raw_text.trim()) throw new Error("原始文件尚未擷取成可核對文字；目前不能發布");
  if (typeof item.id !== "string" || !item.id.trim()) throw new Error("NewsItem.id 必填");
  if (!RECORD_TYPES.has(item.recordType)) throw new Error("recordType 不在資料契約允許清單");
  if (typeof item.title !== "string" || !item.title.trim()) throw new Error("正式標題必填");
  if (raw.official_title && item.title !== raw.official_title) throw new Error("title 必須和原始資料的 official_title 完全一致");
  if (item.feedTitle != null && (typeof item.feedTitle !== "string" || !/^.{8,28}$/u.test(item.feedTitle.trim()))) {
    throw new Error("feedTitle 必須是 8–28 個 Unicode 字元");
  }
  if (typeof item.summary !== "string" || Array.from(item.summary.trim()).length < 1 || Array.from(item.summary.trim()).length > 30) {
    throw new Error("summary 必須是 1–30 個 Unicode 字元");
  }
  validateTags(item.topicTags, TOPIC_TAGS, "topicTags");
  validateTags(item.audienceTags, AUDIENCE_TAGS, "audienceTags");
  if (item.billStage !== null && !BILL_STAGES.has(item.billStage)) throw new Error("billStage 不合法；未知請明確填 unknown，非議案填 null");
  if (item.legalEffect !== null && !LEGAL_EFFECTS.has(item.legalEffect)) throw new Error("legalEffect 不合法；未知請明確填 unknown，非法律效力資料填 null");
  if (item.meetingStatus !== null && !MEETING_STATUSES.has(item.meetingStatus)) throw new Error("meetingStatus 不合法");
  if (!(["none", "important"].includes(item.notificationLevel))) throw new Error("notificationLevel 必須是 none 或 important");

  const source = item.source;
  if (!source || typeof source !== "object") throw new Error("source 物件必填");
  if (source.url !== raw.source_url) throw new Error("source.url 必須完全等於原始資料的 source_url");
  const parsedSourceUrl = new URL(source.url);
  if (parsedSourceUrl.protocol !== "https:" || parsedSourceUrl.username || parsedSourceUrl.password) throw new Error("來源必須是無帳密的 HTTPS 網址");
  if (!Array.isArray(registry.allowed_hosts) || !registry.allowed_hosts.includes(parsedSourceUrl.hostname.toLowerCase())) {
    throw new Error("來源主機不在 Supabase 登錄白名單");
  }
  if (source.organization !== registry.organization) throw new Error("source.organization 必須等於 Supabase source_registry 機關名稱");
  if (source.documentTitle !== raw.official_title) throw new Error("source.documentTitle 必須等於原始 official_title");
  if (!isValidDateTime(source.accessedAt)) throw new Error("source.accessedAt 必須填寫實際核對來源的 ISO 時間");
  if (!dateTimeMatches(source.publishedAt, raw.published_at)) throw new Error("source.publishedAt 必須與原始來源公布時間一致；未知時填 null");
  if (source.publishedDate !== (raw.published_date || null)) throw new Error("source.publishedDate 必須與原始來源公布日期一致；未知時填 null");
  if (source.effectiveDate != null && (typeof source.effectiveDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(source.effectiveDate)
    || !Number.isFinite(Date.parse(source.effectiveDate)) || new Date(source.effectiveDate).toISOString().slice(0, 10) !== source.effectiveDate)) {
    throw new Error("source.effectiveDate 必須是 YYYY-MM-DD 或 null");
  }
  if (!dateTimeMatches(item.publishedAt, raw.published_at)) throw new Error("publishedAt 必須與原始來源公布時間一致；未知時填 null");
  if (!dateTimeMatches(item.updatedAt, raw.source_updated_at)) throw new Error("updatedAt 必須與原始來源更新時間一致；未知時填 null");

  const excerpt = typeof item.sourceExcerpt === "string" ? item.sourceExcerpt.trim() : "";
  const locator = typeof source.citationLocator === "string" ? source.citationLocator.trim() : "";
  if (!excerpt && !locator) throw new Error("sourceExcerpt 或 source.citationLocator 至少要有一項可定位依據");
  if (excerpt && raw.raw_text && !raw.raw_text.includes(excerpt)) {
    throw new Error("sourceExcerpt 必須是 raw_text 中逐字出現的原文；若文件未存可解析文字，先補入原文再發布");
  }
  if (source.citationLocator !== null && typeof source.citationLocator !== "string") throw new Error("source.citationLocator 必須是字串或 null");
  if (item.sourceStatusText !== null && typeof item.sourceStatusText !== "string") throw new Error("sourceStatusText 必須是字串或 null");
  if (item.meetingDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(item.meetingDate)) throw new Error("meetingDate 必須是 YYYY-MM-DD 或 null");
  validateChunks(item.chunks, raw, item);
}

function validateTags(tags, allowed, field) {
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string" || !allowed.has(tag))) {
    throw new Error(`${field} 必須是受控標籤清單中的陣列`);
  }
  if (new Set(tags).size !== tags.length) throw new Error(`${field} 不可重複`);
}

function validateChunks(chunks, raw, item) {
  if (chunks !== undefined && !Array.isArray(chunks)) throw new Error("chunks 必須是陣列");
  const normalized = chunks?.length
    ? chunks
    : item.sourceExcerpt
      ? [{ content: item.sourceExcerpt, citationLocator: item.source.citationLocator }]
      : [];
  if (!normalized.length || normalized.length > 100) throw new Error("至少需要一個引用片段，最多 100 個");
  for (const [index, chunk] of normalized.entries()) {
    if (!chunk || typeof chunk.content !== "string" || !chunk.content.trim()) throw new Error(`chunks[${index}].content 必填`);
    if (raw.raw_text && !raw.raw_text.includes(chunk.content.trim())) throw new Error(`chunks[${index}] 必須是 raw_text 中逐字出現的片段`);
    if (chunk.citationLocator !== undefined && chunk.citationLocator !== null && typeof chunk.citationLocator !== "string") {
      throw new Error(`chunks[${index}].citationLocator 必須是字串或 null`);
    }
  }
}

function toChunks(item, raw) {
  const configured = item.chunks?.length
    ? item.chunks
    : [{ content: item.sourceExcerpt, citationLocator: item.source.citationLocator }];
  return configured.map((chunk) => ({
    content: chunk.content.trim(),
    citationLocator: chunk.citationLocator ?? item.source.citationLocator ?? null,
  }));
}

function toRpcNewsItem(item) {
  return {
    id: item.id.trim(),
    recordType: item.recordType,
    title: item.title.trim(),
    ...(item.feedTitle ? { feedTitle: item.feedTitle.trim() } : {}),
    summary: item.summary.trim(),
    topicTags: item.topicTags,
    audienceTags: item.audienceTags,
    billStage: item.billStage,
    legalEffect: item.legalEffect,
    sourceStatusText: item.sourceStatusText,
    meetingStatus: item.meetingStatus,
    publishedAt: item.publishedAt,
    updatedAt: item.updatedAt,
    meetingDate: item.meetingDate,
    source: item.source,
    sourceExcerpt: item.sourceExcerpt?.trim() || null,
    notificationLevel: item.notificationLevel,
  };
}

async function supabaseSelect(table, query) {
  return supabaseRequest(table, { method: "GET", query });
}

async function supabaseRequest(table, { method, query = {}, body, prefer }) {
  const endpoint = new URL(`/rest/v1/${table}`, CONFIG.supabaseUrl);
  endpoint.search = new URLSearchParams(query).toString();
  const headers = {
    apikey: CONFIG.serviceRoleKey,
    accept: "application/json",
  };
  // New sb_secret keys are opaque API keys, not JWT bearer tokens.
  if (!CONFIG.serviceRoleKey.startsWith("sb_secret_")) headers.authorization = `Bearer ${CONFIG.serviceRoleKey}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (prefer) headers.prefer = prefer;
  const response = await fetch(endpoint, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Supabase ${method} ${table} 失敗（HTTP ${response.status}）：${text.slice(0, 400)}`);
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function readJson(filePath) {
  let text;
  try { text = await readFile(filePath, "utf8"); }
  catch (error) { throw new Error(`無法讀取 payload：${error.message}`); }
  try { return JSON.parse(text); }
  catch { throw new Error("payload 不是有效 JSON"); }
}

function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    if (!current.startsWith("--")) throw new Error(`無法辨識參數：${current}`);
    const key = current.slice(2);
    if (key === "confirm") {
      options[key] = true;
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`--${key} 需要值`);
    options[key] = value;
    index += 1;
  }
  return options;
}

function dateTimeMatches(value, expected) {
  if (expected == null) return value === null;
  if (!hasExplicitTimezone(value) || !Number.isFinite(Date.parse(value))) return false;
  return Date.parse(value) === Date.parse(expected);
}

function isValidDateTime(value) {
  if (!hasExplicitTimezone(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp <= Date.now() + 60_000;
}

function hasExplicitTimezone(value) {
  return typeof value === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
}

async function loadEnvFile(filePath) {
  let content;
  try { content = await readFile(filePath, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    const name = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[name] === undefined) process.env[name] = value;
  }
}

function assertConfig() {
  if (!CONFIG.supabaseUrl || !CONFIG.serviceRoleKey) {
    throw new Error("請複製 .env.example 為 .env，並填寫 SUPABASE_URL 與 SUPABASE_SECRET_KEY");
  }
  const parsed = new URL(CONFIG.supabaseUrl);
  if (parsed.protocol !== "https:") throw new Error("SUPABASE_URL 必須使用 HTTPS");
}

function cleanMessage(value) {
  return String(value || "發生未知錯誤").replace(/[\r\n]/g, " ").slice(0, 600);
}
