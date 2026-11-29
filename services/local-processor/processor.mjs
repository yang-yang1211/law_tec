#!/usr/bin/env node

/**
 * Law Radar local review processor.
 *
 * Reads raw_documents with processing_status=fetched, applies deterministic
 * source/content/scope checks, then calls only a locally configured Ollama-
 * compatible endpoint for a structured classification and <=30-character
 * card summary. Every model result remains a candidate for human review.
 */

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
await loadEnvFile(path.join(scriptDir, ".env"));

const CONFIG = {
  supabaseUrl: process.env.SUPABASE_URL?.replace(/\/$/, ""),
  serviceKey: (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim(),
  ollamaUrl: (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/$/, ""),
  ollamaModel: process.env.OLLAMA_MODEL?.trim(),
  reviewEmailTo: (process.env.REVIEW_EMAIL_TO || "").split(",").map((email) => email.trim()).filter(Boolean),
  reviewEmailFrom: process.env.REVIEW_EMAIL_FROM?.trim(),
  resendApiKey: process.env.RESEND_API_KEY?.trim(),
  allowedHosts: new Set((process.env.ALLOWED_SOURCE_HOSTS || "law.moj.gov.tw,gazette.nat.gov.tw,data.ly.gov.tw,nlma.gov.tw,www.nlma.gov.tw,pip.moi.gov.tw,mol.gov.tw,www.mol.gov.tw,data.gov.tw,mof.gov.tw,www.mof.gov.tw,dot.gov.tw,www.dot.gov.tw")
    .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean)),
  processLimit: boundedInteger(process.env.PROCESS_LIMIT, 10, 1, 100),
  maxSourceChars: boundedInteger(process.env.MAX_SOURCE_CHARS, 24000, 1000, 100000),
  minConfidence: boundedNumber(process.env.MIN_CLASSIFICATION_CONFIDENCE, 0.85, 0, 1),
  ollamaTimeoutMs: boundedInteger(process.env.OLLAMA_TIMEOUT_MS, 90000, 1000, 600000),
};

const TOPIC_TAGS = ["租屋權益", "學生打工", "勞動保障"];
const AUDIENCE_TAGS = ["租屋族", "學生"];
const RECORD_TYPES = ["bill", "meeting", "regulation", "official_notice"];

const SCOPE_TERMS = {
  "租屋權益": ["租屋", "租賃", "租金", "租金補貼", "住宅補貼", "押租金", "承租人", "出租人", "房東", "房客", "住宅租賃"],
  "學生打工": ["工讀", "打工", "學生", "部分工時", "部分時間工作", "青年就業"],
  "勞動保障": ["勞動", "勞工", "勞基法", "勞動基準", "工資", "工時", "最低工資", "加班費", "職業災害", "勞動契約", "就業平等"],
};

main().catch((error) => {
  console.error(JSON.stringify({ event: "processor_failed", message: error.message }));
  process.exitCode = 1;
});

async function main() {
  assertConfig();
  const rows = await supabaseSelect("raw_documents", {
    select: "*",
    processing_status: "eq.fetched",
    order: "fetched_at.asc",
    limit: String(CONFIG.processLimit),
  });

  console.log(JSON.stringify({ event: "processor_started", pending: rows.length, model: CONFIG.ollamaModel }));
  if (rows.length > 0 && !CONFIG.ollamaModel) {
    throw new Error("有待處理資料，但尚未設定 OLLAMA_MODEL；請先選定並在本機載入模型，資料會保留在 fetched 狀態供下次重試");
  }
  let counts = { classified: 0, needs_review: 0, rejected: 0, failed: 0 };

  for (const row of rows) {
    try {
      const result = await processDocument(row);
      counts[result] += 1;
    } catch (error) {
      counts.failed += 1;
      console.error(JSON.stringify({ event: "document_processing_failed", raw_document_id: row.id, message: error.message }));
    }
  }

  console.log(JSON.stringify({ event: "processor_finished", ...counts }));
}

async function processDocument(row) {
  const text = getRawText(row);
  const sourceUrl = row.source_url || row.original_url || "";
  const sourceCheck = await runSourceChecks(row, sourceUrl, text);

  if (!sourceCheck.passed) {
    const candidateStatus = sourceCheck.configurationIssues.length > 0
      ? "needs_review"
      : sourceCheck.rejectReasons.length > 0 ? "rejected" : "needs_review";
    const reason = [...sourceCheck.configurationIssues, ...sourceCheck.rejectReasons, ...sourceCheck.reviewReasons].join("；") || "來源檢查未通過，請人工確認";
    const candidate = await saveCandidate({
      rawDocumentId: row.id,
      candidateStatus,
      sourceCheck: sourceCheck.publicResult,
      reviewReason: reason,
    });
    await updateRawStatus(row.id, candidateStatus, sourceCheck.publicResult);
    // Keep rejected records visible to maintainers instead of silently dropping them.
    await ensureReviewTask(row.id, reason, candidate?.id);
    logResult(row.id, candidateStatus, reason);
    return candidateStatus;
  }

  if (Array.from(text).length > CONFIG.maxSourceChars) {
    const reason = `原始文字超過本機模型處理上限 ${CONFIG.maxSourceChars} 字，避免只讀到部分法規內容，請人工複核`;
    const candidate = await saveCandidate({ rawDocumentId: row.id, candidateStatus: "needs_review", sourceCheck: sourceCheck.publicResult, reviewReason: reason });
    await updateRawStatus(row.id, "needs_review", sourceCheck.publicResult);
    await ensureReviewTask(row.id, reason, candidate?.id);
    logResult(row.id, "needs_review", reason);
    return "needs_review";
  }

  let suggestion;
  try {
    suggestion = await classifyLocally(row, text, sourceCheck.scopeMatches);
  } catch (error) {
    if (error instanceof LocalServiceError) throw error;
    const reason = `本機模型輸出無法安全採用：${error.message}`;
    const candidate = await saveCandidate({ rawDocumentId: row.id, candidateStatus: "needs_review", sourceCheck: sourceCheck.publicResult, reviewReason: reason });
    await updateRawStatus(row.id, "needs_review", sourceCheck.publicResult);
    await ensureReviewTask(row.id, reason, candidate?.id);
    logResult(row.id, "needs_review", reason);
    return "needs_review";
  }

  const validation = validateSuggestion(suggestion, text, sourceCheck.scopeMatches);
  const candidateStatus = validation.ok && suggestion.confidence >= CONFIG.minConfidence ? "classified" : "needs_review";
  const reviewReason = candidateStatus === "classified"
    ? "模型草稿待人工核對；此流程不會自動標記 verified 或發布"
    : [...validation.reasons, ...(suggestion.confidence < CONFIG.minConfidence ? [`信心 ${suggestion.confidence} 低於門檻 ${CONFIG.minConfidence}`] : [])].join("；");

  const candidate = await saveCandidate({
    rawDocumentId: row.id,
    candidateStatus,
    sourceCheck: sourceCheck.publicResult,
    suggestion,
    reviewReason,
  });
  await updateRawStatus(row.id, candidateStatus, sourceCheck.publicResult);
  // Even a high-confidence classification is only a draft; a person must review it.
  await ensureReviewTask(row.id, reviewReason, candidate?.id);
  logResult(row.id, candidateStatus, reviewReason);
  return candidateStatus;
}

async function runSourceChecks(row, sourceUrl, text) {
  const rejectReasons = [];
  const reviewReasons = [];
  let parsedUrl = null;
  try { parsedUrl = new URL(sourceUrl); } catch { rejectReasons.push("來源網址不存在或格式錯誤"); }

  const secure = parsedUrl?.protocol === "https:";
  const host = parsedUrl?.hostname.toLowerCase() || "";
  const sourceEntry = await getRegisteredSource(row.source_id);
  const registeredHosts = Array.isArray(sourceEntry?.allowed_hosts)
    ? sourceEntry.allowed_hosts.map((registeredHost) => String(registeredHost).toLowerCase())
    : [];
  const configurationIssues = [];
  const hostInEnvironmentAllowlist = CONFIG.allowedHosts.has(host);
  const hostAllowed = hostInEnvironmentAllowlist && registeredHosts.includes(host);
  if (parsedUrl && !secure) rejectReasons.push("來源不是 HTTPS 網址");
  if (parsedUrl && secure && !hostInEnvironmentAllowlist) rejectReasons.push(`來源主機不在處理器白名單：${host}`);
  if (!row.source_id) configurationIssues.push("缺少來源登錄 ID，請人工確認來源設定");
  else if (!sourceEntry) configurationIssues.push(`來源 ID 尚未登錄於 Supabase source_registry：${row.source_id}`);
  else {
    if (sourceEntry.fetch_enabled !== true) configurationIssues.push("此來源尚未啟用自動收集");
    if (!sourceEntry.endpoint_url) configurationIssues.push("來源尚未設定核准的精確抓取端點");
    else if (sourceEntry.endpoint_url !== sourceUrl) configurationIssues.push("原始資料網址與來源登錄端點不完全相同");
    if (!sourceEntry.terms_checked_at) configurationIssues.push("來源使用條款尚未完成確認");
    if (!registeredHosts.includes(host)) rejectReasons.push(`來源主機不在此來源的登錄白名單：${host}`);
  }

  const content = text.trim();
  const contentPresent = content.length >= 40;
  if (!contentPresent) reviewReasons.push("原始文字太短或尚未完成文件文字擷取");

  const contentType = String(row.content_type || "").toLowerCase();
  const supportedType = !contentType || /text\/|application\/(json|xml|pdf)/.test(contentType);
  if (!supportedType) reviewReasons.push(`未預期的來源格式：${contentType}`);
  if (/pdf/.test(contentType) && content.length < 100) reviewReasons.push("PDF 尚未取得可供核對的文字內容");

  const scopeMatches = Object.entries(SCOPE_TERMS)
    .filter(([, terms]) => terms.some((term) => content.includes(term)))
    .map(([topic]) => topic);
  if (scopeMatches.length === 0) rejectReasons.push("內容沒有命中租屋、學生打工或勞工權益範圍詞彙");

  const hash = String(row.content_hash || sha256(content));
  const duplicate = await hasOtherDocumentWithHash(hash, row.id);
  if (duplicate) rejectReasons.push("內容雜湊與其他原始資料相同，視為重複");
  if (!row.id) reviewReasons.push("缺少原始資料 ID");
  if (!row.official_title?.trim()) reviewReasons.push("缺少官方文件標題");

  const sourceConfigurationReady = configurationIssues.length === 0;
  const passed = sourceConfigurationReady && rejectReasons.length === 0 && reviewReasons.length === 0;
  const publicResult = {
    https_required: secure,
    host_allowlisted: hostAllowed,
    source_configuration_ready: sourceConfigurationReady,
    source_registry: {
      registered: Boolean(sourceEntry),
      fetch_enabled: sourceEntry?.fetch_enabled === true,
      endpoint_configured: Boolean(sourceEntry?.endpoint_url),
      endpoint_matches: Boolean(sourceEntry?.endpoint_url) && sourceEntry.endpoint_url === sourceUrl,
      terms_checked: Boolean(sourceEntry?.terms_checked_at),
    },
    content_present: contentPresent,
    content_type_supported: supportedType,
    scope_matched: scopeMatches.length > 0,
    scope_matches: scopeMatches,
    duplicate_checked: !duplicate,
    duplicate,
    source_host: host || null,
    content_hash: hash,
    checked_at: new Date().toISOString(),
    passed,
    configuration_issues: configurationIssues,
    reject_reasons: rejectReasons,
    review_reasons: reviewReasons,
  };
  return { passed, rejectReasons, reviewReasons, configurationIssues, scopeMatches, publicResult };
}

async function classifyLocally(row, sourceText, scopeMatches) {
  if (!CONFIG.ollamaModel) throw new Error("尚未設定 OLLAMA_MODEL；請先選定並在本機載入模型");

  const schema = {
    type: "object",
    required: ["recordType", "topicTags", "audienceTags", "evidence_quote", "confidence", "summary"],
    properties: {
      recordType: { type: "string", enum: RECORD_TYPES },
      topicTags: { type: "array", items: { type: "string", enum: TOPIC_TAGS }, uniqueItems: true },
      audienceTags: { type: "array", items: { type: "string", enum: AUDIENCE_TAGS }, uniqueItems: true },
      evidence_quote: { type: "string" },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      summary: { type: "string" },
    },
    additionalProperties: false,
  };

  const body = {
    model: CONFIG.ollamaModel,
    stream: false,
    format: schema,
    options: { temperature: 0 },
    messages: [
      {
        role: "system",
        content: [
          "你是台灣官方權益文件的分類草稿工具。你只能依照提供的原始資料，不可補充外部常識或推測法律適用、資格、效力或生效日期。",
          `可用 topicTags：${TOPIC_TAGS.join("、")}。可用 audienceTags：${AUDIENCE_TAGS.join("、")}。recordType 只能為 ${RECORD_TYPES.join("、")}。`,
          "summary 是網站卡片用重點，必須不超過 30 個 Unicode 字元，直接陳述來源支持的事實。",
          "evidence_quote 必須逐字摘錄原始內容中支持分類與重點的連續原文，不可改寫。沒有明確依據就輸出空字串、空標籤並降低 confidence。",
          "只輸出符合 JSON schema 的結果。分類和摘要都只是待人工審查草稿，不能代表資料已核實。",
        ].join("\n"),
      },
      {
        role: "user",
        content: JSON.stringify({
          officialTitle: row.official_title,
          sourceUrl: row.source_url,
          scopeMatches,
          sourceText,
        }),
      },
    ],
  };

  const response = await fetchWithTimeout(`${CONFIG.ollamaUrl}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, CONFIG.ollamaTimeoutMs);
  if (!response.ok) throw new LocalServiceError(`本機 Ollama 回應 HTTP ${response.status}`);
  let result;
  try { result = await response.json(); }
  catch { throw new LocalServiceError("本機 Ollama 回傳格式不是 JSON"); }
  const content = result?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("模型沒有回傳 JSON 文字");
  try { return JSON.parse(content); } catch { throw new Error("模型輸出不是有效 JSON"); }
}

function validateSuggestion(value, sourceText, scopeMatches) {
  const reasons = [];
  if (!value || typeof value !== "object") return { ok: false, reasons: ["模型輸出不是物件"] };
  if (!RECORD_TYPES.includes(value.recordType)) reasons.push("recordType 不在允許清單");
  if (!Array.isArray(value.topicTags) || value.topicTags.some((tag) => !TOPIC_TAGS.includes(tag))) reasons.push("topicTags 含未知標籤");
  if (!Array.isArray(value.audienceTags) || value.audienceTags.some((tag) => !AUDIENCE_TAGS.includes(tag))) reasons.push("audienceTags 含未知標籤");
  if (!Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) reasons.push("confidence 欄位無效");

  const summary = typeof value.summary === "string" ? value.summary.trim() : "";
  const summaryLength = Array.from(summary).length;
  if (summaryLength < 1 || summaryLength > 30) reasons.push(`摘要長度不符合 1–30 字限制（目前 ${summaryLength} 字）`);

  const quote = typeof value.evidence_quote === "string" ? value.evidence_quote.trim() : "";
  if (quote.length < 6 || !sourceText.includes(quote)) reasons.push("找不到逐字相符的來源依據句");
  if (!Array.isArray(value.topicTags) || value.topicTags.some((tag) => !scopeMatches.includes(tag)) || !value.topicTags.some((tag) => scopeMatches.includes(tag))) reasons.push("模型分類未完全對應自動檢查命中的議題");
  if (new Set(value.topicTags || []).size !== (value.topicTags || []).length) reasons.push("topicTags 有重複值");
  if (new Set(value.audienceTags || []).size !== (value.audienceTags || []).length) reasons.push("audienceTags 有重複值");
  return { ok: reasons.length === 0, reasons };
}

async function saveCandidate({ rawDocumentId, candidateStatus, sourceCheck, suggestion, reviewReason }) {
  const payload = {
    raw_document_id: rawDocumentId,
    candidate_status: candidateStatus,
    source_check: sourceCheck,
    suggested_record_type: suggestion?.recordType || null,
    suggested_topic_tags: suggestion?.topicTags || [],
    suggested_audience_tags: suggestion?.audienceTags || [],
    summary_draft: suggestion?.summary || null,
    evidence_quote: suggestion?.evidence_quote || null,
    confidence: Number.isFinite(suggestion?.confidence) ? suggestion.confidence : null,
    review_reason: reviewReason || null,
    model_name: suggestion ? CONFIG.ollamaModel : null,
    processed_at: new Date().toISOString(),
  };
  const rows = await supabaseRequest("news_candidates", { method: "POST", query: { on_conflict: "raw_document_id" }, body: payload, prefer: "resolution=merge-duplicates,return=representation" });
  return rows[0] || null;
}

async function updateRawStatus(id, status, checkResult) {
  await supabaseRequest("raw_documents", { method: "PATCH", query: { id: `eq.${id}` }, body: { processing_status: status, check_result: checkResult }, prefer: "return=minimal" });
}

async function ensureReviewTask(rawDocumentId, reason, candidateId) {
  const existing = await supabaseSelect("review_tasks", {
    select: "id,notified_at",
    raw_document_id: `eq.${rawDocumentId}`,
    status: "in.(open,in_progress)",
    limit: "1",
  });
  let task = existing[0] || null;
  if (!task) {
    const created = await supabaseRequest("review_tasks", {
      method: "POST",
      body: { raw_document_id: rawDocumentId, candidate_id: candidateId || null, reason, status: "open" },
      prefer: "return=representation",
    });
    task = created[0] || null;
    console.log(JSON.stringify({ event: "review_task_created", raw_document_id: rawDocumentId, notification_sent: false }));
  }
  if (task && !task.notified_at) await sendReviewNotice(task.id, rawDocumentId, candidateId, reason);
}

async function sendReviewNotice(taskId, rawDocumentId, candidateId, reason) {
  const missing = [];
  if (!CONFIG.reviewEmailTo.length) missing.push("REVIEW_EMAIL_TO");
  if (!CONFIG.reviewEmailFrom) missing.push("REVIEW_EMAIL_FROM");
  if (!CONFIG.resendApiKey) missing.push("RESEND_API_KEY");
  if (missing.length) {
    console.log(JSON.stringify({ event: "review_notification_noop", raw_document_id: rawDocumentId, missing_configuration: missing }));
    return false;
  }

  const payload = {
    from: CONFIG.reviewEmailFrom,
    to: CONFIG.reviewEmailTo,
    subject: "法訊雷達：有新的資料待人工複核",
    text: [
      "法訊雷達新增一筆待人工複核資料。",
      `原始資料 ID：${rawDocumentId}`,
      `候選資料 ID：${candidateId || "尚未建立"}`,
      `複核原因：${reason}`,
      "請至 Supabase review_tasks 清單查看。",
    ].join("\n"),
  };

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CONFIG.resendApiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      console.error(JSON.stringify({ event: "review_notification_failed", raw_document_id: rawDocumentId, http_status: response.status }));
      return false;
    }
    await supabaseRequest("review_tasks", {
      method: "PATCH",
      query: { id: `eq.${taskId}` },
      body: { notified_at: new Date().toISOString() },
      prefer: "return=minimal",
    });
    console.log(JSON.stringify({ event: "review_notification_accepted", raw_document_id: rawDocumentId, recipient_count: CONFIG.reviewEmailTo.length }));
    return true;
  } catch (error) {
    console.error(JSON.stringify({ event: "review_notification_failed", raw_document_id: rawDocumentId, message: error.message }));
    return false;
  }
}

async function hasOtherDocumentWithHash(hash, currentId) {
  if (!hash) return false;
  const matches = await supabaseSelect("raw_documents", {
    select: "id",
    content_hash: `eq.${hash}`,
    id: `neq.${currentId}`,
    limit: "1",
  });
  return matches.length > 0;
}

async function getRegisteredSource(sourceId) {
  if (!sourceId) return null;
  const sources = await supabaseSelect("source_registry", {
    select: "source_id,allowed_hosts,fetch_enabled,endpoint_url,terms_checked_at",
    source_id: `eq.${sourceId}`,
    limit: "1",
  });
  return sources[0] || null;
}

async function supabaseSelect(table, query) {
  return supabaseRequest(table, { method: "GET", query });
}

async function supabaseRequest(table, { method, query = {}, body, prefer }) {
  const url = new URL(`${CONFIG.supabaseUrl}/rest/v1/${table}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const headers = {
    apikey: CONFIG.serviceKey,
    accept: "application/json",
  };
  // New sb_secret keys are opaque API keys, not JWT bearer tokens.
  if (!CONFIG.serviceKey.startsWith("sb_secret_")) headers.authorization = `Bearer ${CONFIG.serviceKey}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (prefer) headers.prefer = prefer;
  const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`Supabase ${method} ${table} 失敗 HTTP ${response.status}: ${text.slice(0, 400)}`);
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function getRawText(row) {
  for (const key of ["raw_text", "extracted_text", "content_text", "body_text"]) {
    if (typeof row[key] === "string") return row[key];
  }
  return "";
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function logResult(id, status, reason) {
  console.log(JSON.stringify({ event: "document_processed", raw_document_id: id, candidate_status: status, review_reason: reason }));
}

function assertConfig() {
  if (!CONFIG.supabaseUrl || !CONFIG.serviceKey) throw new Error("請設定 SUPABASE_URL 與 SUPABASE_SECRET_KEY（新版；只放本機 .env）");
  if (!/^https:\/\//i.test(CONFIG.supabaseUrl)) throw new Error("SUPABASE_URL 必須使用 HTTPS");
  if (!/^https?:\/\//i.test(CONFIG.ollamaUrl)) throw new Error("OLLAMA_BASE_URL 格式錯誤");
  if (CONFIG.allowedHosts.size === 0) throw new Error("ALLOWED_SOURCE_HOSTS 不可為空");
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); }
  catch (error) {
    if (error.name === "AbortError") throw new LocalServiceError(`本機模型逾時（${timeoutMs}ms）`);
    throw new LocalServiceError(`無法連線到本機模型：${error.message}`);
  } finally { clearTimeout(timer); }
}

class LocalServiceError extends Error {}

async function loadEnvFile(filePath) {
  let raw;
  try { raw = await readFile(filePath, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || match[1] in process.env) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}

function boundedInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function boundedNumber(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}
