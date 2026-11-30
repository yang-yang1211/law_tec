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
  ollamaContext: boundedInteger(process.env.OLLAMA_NUM_CTX, 0, 256, 32768),
  ollamaBatch: boundedInteger(process.env.OLLAMA_NUM_BATCH, 0, 1, 512),
};

const TOPIC_TAGS = ["租屋權益", "學生打工", "勞動保障"];
const AUDIENCE_TAGS = ["租屋族", "學生", "勞工"];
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
  if (process.argv[2] === "--preview") {
    await previewFixture(process.argv[3]);
    return;
  }
  if (process.argv[2] === "--preview-raw") {
    assertConfig();
    await previewRawDocument(process.argv[3]);
    return;
  }
  assertConfig();
  const rows = await supabaseSelect("raw_documents", {
    select: "*",
    processing_status: "eq.fetched",
    is_current: "eq.true",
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

async function previewFixture(itemId) {
  const fixture = JSON.parse(await readFile(path.resolve(scriptDir, "../../data/fixtures/news-items.v1.json"), "utf8"));
  const item = fixture.items.find((entry) => entry.id === itemId && entry.verificationStatus === "verified");
  if (!item) throw new Error("--preview 需要一個已核對的 fixture ID");
  const sourceText = item.sourceExcerpt;
  const row = { official_title: item.title, source_url: item.source.url };
  const started = Date.now();
  const scopeMatches = matchedTopics(sourceText);
  const suggestion = await classifyLocally(row, sourceText, scopeMatches);
  const validation = validateSuggestion(suggestion, sourceText, scopeMatches, titleRecordType(row.official_title));
  console.log(JSON.stringify({ model: CONFIG.ollamaModel, itemId, elapsedMs: Date.now() - started, suggestion, validation,
    candidateStatus: validation.ok && suggestion.confidence >= CONFIG.minConfidence ? "classified" : "needs_review" }, null, 2));
}

async function previewRawDocument(rawDocumentId) {
  if (!rawDocumentId) throw new Error("--preview-raw 需要 Supabase raw_documents UUID");
  const rows = await supabaseSelect("raw_documents", { select: "*", id: `eq.${rawDocumentId}`, limit: "1" });
  const row = rows[0];
  if (!row) throw new Error("找不到指定的 raw_documents；不會寫入資料庫");
  if (row.is_current === false) throw new Error("指定原始資料已被較新版本取代；請預覽 current 版本，不會寫入資料庫");

  const started = Date.now();
  const extraction = prepareModelText(row);
  if (!extraction.ok) {
    console.log(JSON.stringify({ model: CONFIG.ollamaModel, rawDocumentId, elapsedMs: Date.now() - started,
      extraction: extraction.publicResult, candidateStatus: "needs_review", reviewReason: extraction.reviewReason,
      databaseWrites: false }, null, 2));
    return;
  }

  const modelRow = { ...row, official_title: row.official_title?.trim() || extraction.officialTitle || null };
  const sourceCheck = await runSourceChecks(modelRow, row.source_url || row.original_url || "", extraction.text);
  sourceCheck.publicResult.content_extraction = extraction.publicResult;
  if (!sourceCheck.passed || Array.from(extraction.text).length > CONFIG.maxSourceChars) {
    const candidateStatus = sourceCheck.configurationIssues.length > 0 || sourceCheck.rejectReasons.length === 0
      ? "needs_review" : "rejected";
    const reviewReason = [...sourceCheck.configurationIssues, ...sourceCheck.rejectReasons, ...sourceCheck.reviewReasons].join("；")
      || `原始文字超過本機模型處理上限 ${CONFIG.maxSourceChars} 字`;
    console.log(JSON.stringify({ model: CONFIG.ollamaModel, rawDocumentId, elapsedMs: Date.now() - started,
      extraction: extraction.publicResult, sourceCheck: sourceCheck.publicResult, candidateStatus, reviewReason,
      databaseWrites: false }, null, 2));
    return;
  }

  const modelSuggestion = await classifyLocally(modelRow, extraction.text, sourceCheck.scopeMatches);
  const citation = applyExactArticleCitation(modelSuggestion, extraction);
  const suggestion = citation.suggestion;
  if (citation.used) sourceCheck.publicResult.citation_quote_source = "exact_sentence_from_official_article";
  const validation = validateSuggestion(suggestion, extraction.text, sourceCheck.scopeMatches, titleRecordType(modelRow.official_title));
  const candidateStatus = validation.ok && suggestion.confidence >= CONFIG.minConfidence ? "classified" : "needs_review";
  const reviewReason = [...validation.reasons, ...(suggestion.confidence < CONFIG.minConfidence ? [`信心 ${suggestion.confidence} 低於門檻 ${CONFIG.minConfidence}`] : [])].join("；");
  console.log(JSON.stringify({ model: CONFIG.ollamaModel, rawDocumentId, elapsedMs: Date.now() - started,
    extraction: extraction.publicResult, sourceCheck: sourceCheck.publicResult, suggestion, validation,
    candidateStatus, reviewReason, databaseWrites: false }, null, 2));
}

async function processDocument(row) {
  const extraction = prepareModelText(row);
  const sourceUrl = row.source_url || row.original_url || "";
  if (!extraction.ok) {
    const reason = extraction.reviewReason;
    const checkResult = { content_extraction: extraction.publicResult, passed: false };
    const candidate = await saveCandidate({ rawDocumentId: row.id, candidateStatus: "needs_review", sourceCheck: checkResult, reviewReason: reason });
    await updateRawStatus(row.id, "needs_review", checkResult);
    await ensureReviewTask(row.id, reason, candidate?.id);
    logResult(row.id, "needs_review", reason);
    return "needs_review";
  }

  const text = extraction.text;
  const modelRow = {
    ...row,
    official_title: row.official_title?.trim() || extraction.officialTitle || null,
  };
  const sourceCheck = await runSourceChecks(modelRow, sourceUrl, text);
  sourceCheck.publicResult.content_extraction = extraction.publicResult;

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
    const modelSuggestion = await classifyLocally(modelRow, text, sourceCheck.scopeMatches);
    const citation = applyExactArticleCitation(modelSuggestion, extraction);
    suggestion = citation.suggestion;
    if (citation.used) sourceCheck.publicResult.citation_quote_source = "exact_sentence_from_official_article";
  } catch (error) {
    if (error instanceof LocalServiceError) throw error;
    const reason = `本機模型輸出無法安全採用：${error.message}`;
    const candidate = await saveCandidate({ rawDocumentId: row.id, candidateStatus: "needs_review", sourceCheck: sourceCheck.publicResult, reviewReason: reason });
    await updateRawStatus(row.id, "needs_review", sourceCheck.publicResult);
    await ensureReviewTask(row.id, reason, candidate?.id);
    logResult(row.id, "needs_review", reason);
    return "needs_review";
  }

  const validation = validateSuggestion(suggestion, text, sourceCheck.scopeMatches, titleRecordType(modelRow.official_title));
  const confidence = suggestion?.confidence;
  const candidateStatus = validation.ok && confidence >= CONFIG.minConfidence ? "classified" : "needs_review";
  const reviewReason = candidateStatus === "classified"
    ? "模型草稿待人工核對；此流程不會自動標記 verified 或發布"
    : [...validation.reasons, ...(confidence < CONFIG.minConfidence ? [`信心 ${confidence} 低於門檻 ${CONFIG.minConfidence}`] : [])].join("；");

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

function prepareModelText(row) {
  const rawText = getRawText(row);
  const contentType = String(row.content_type || "").toLowerCase();
  const isHtml = contentType.includes("html") || /^\s*(?:<!doctype\s+html|<html\b)/i.test(rawText);
  if (!isHtml) {
    return {
      ok: true,
      text: rawText,
      officialTitle: null,
      publicResult: { method: "raw_text", raw_characters: Array.from(rawText).length, model_characters: Array.from(rawText).length },
    };
  }

  const safeResult = (reviewReason, details = {}) => ({
    ok: false,
    reviewReason,
    publicResult: { method: "manual_review_required", raw_characters: Array.from(rawText).length, ...details },
  });
  if (Array.from(rawText).length > 250000) {
    return safeResult("HTML 原始頁超過安全解析上限，未傳給模型，請人工複核");
  }

  let pageUrl;
  try { pageUrl = new URL(row.source_url || row.original_url || ""); }
  catch { return safeResult("HTML 來源網址無效，未傳給模型，請人工複核"); }
  if (pageUrl.hostname.toLowerCase() !== "law.moj.gov.tw" || !/^\/LawClass\/LawSingle\.aspx$/i.test(pageUrl.pathname)) {
    return safeResult("此 HTML 來源沒有核准的單條文擷取規則；未傳送整頁內容，請人工複核", { source_host: pageUrl.hostname });
  }

  const visibleText = htmlToVisibleText(rawText);
  const sectionHeading = visibleText.indexOf("條文內容");
  if (sectionHeading < 0) {
    return safeResult("法規頁找不到「條文內容」標記；未傳送整頁內容，請人工複核", { extractor: "law_moj_single_article_v1" });
  }

  const section = visibleText.slice(sectionHeading + "條文內容".length);
  const sourceIdMatch = String(row.source_record_id || "").match(/#(\d+)(?:$|\b)/);
  const titleIdMatch = String(row.official_title || "").match(/第\s*(\d+)\s*條/);
  const articleNumber = sourceIdMatch?.[1] || titleIdMatch?.[1];
  if (!articleNumber) {
    return safeResult("來源紀錄未提供條號，無法安全定位單一條文；未傳給模型，請人工複核", { extractor: "law_moj_single_article_v1" });
  }

  const articlePattern = new RegExp(`第\\s*${articleNumber}\\s*條`);
  const articleMatch = articlePattern.exec(section);
  if (!articleMatch) {
    return safeResult(`法規頁找不到來源識別指定的第 ${articleNumber} 條；未傳給模型，請人工複核`, { extractor: "law_moj_single_article_v1", target_article: articleNumber });
  }

  const stopMarkers = ["最新訊息", "中央法規", "司法解釋", "條約協定", "兩岸協議", "訂閱電子報", "本網站係提供法規"];
  const stopPositions = stopMarkers.map((marker) => section.indexOf(marker, articleMatch.index + articleMatch[0].length)).filter((index) => index >= 0);
  if (!stopPositions.length) {
    return safeResult("法規條文後找不到安全的頁尾邊界；避免把導覽內容送給模型，請人工複核", { extractor: "law_moj_single_article_v1", target_article: articleNumber });
  }

  const articleEnd = Math.min(...stopPositions);
  const articleText = section.slice(articleMatch.index, articleEnd)
    .replace(/(?:\s*[＊*•·]\s*){2,}$/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
  const forbiddenNavigation = /整合查詢|熱門詞彙|加入資料夾|訂閱電子報|瀏覽人次|網站使用說明/;
  if (articleText.length < 40 || forbiddenNavigation.test(articleText)) {
    return safeResult("擷取到的條文內容過短或仍含網站導覽文字；未傳給模型，請人工複核", { extractor: "law_moj_single_article_v1", target_article: articleNumber });
  }

  const metadata = section.slice(0, articleMatch.index);
  const titleMatch = /法規名稱\s*[：:]?\s*([\s\S]*?)\s*法規類別/.exec(metadata);
  const titleFromHtml = titleMatch?.[1]?.replace(/\bEN\b/g, " ").replace(/\s+/g, " ").trim();
  const officialTitle = row.official_title?.trim() || titleFromHtml || null;
  if (!officialTitle) {
    return safeResult("法規頁未能擷取官方標題；未傳給模型，請人工複核", { extractor: "law_moj_single_article_v1", target_article: articleNumber });
  }

  return {
    ok: true,
    text: articleText,
    officialTitle,
    publicResult: {
      method: "law_moj_single_article_v1",
      raw_characters: Array.from(rawText).length,
      model_characters: Array.from(articleText).length,
      target_article: articleNumber,
      navigation_excluded: true,
      end_boundary: stopMarkers.find((marker) => section.indexOf(marker, articleMatch.index + articleMatch[0].length) === articleEnd) || "official_footer_marker",
    },
  };
}

function htmlToVisibleText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(input|img|meta|link|br)\b[^>]*>/gi, " ")
    .replace(/<\/(p|li|tr|td|th|h[1-6]|section|article|div)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x([\da-f]{1,6});/gi, (_match, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_match, decimal) => safeCodePoint(Number(decimal)))
    .replace(/&nbsp;|&nbsp|&#160;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

function safeCodePoint(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : " ";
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

  const scopeMatches = matchedTopics(content);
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

function matchedTopics(content) {
  return Object.entries(SCOPE_TERMS).filter(([, terms]) => terms.some((term) => content.includes(term))).map(([topic]) => topic);
}

function titleRecordType(title) {
  const normalizedTitle = String(title || "").trim();
  if (/草案|法案/.test(normalizedTitle)) return "bill";
  if (/議程|會議紀錄/.test(normalizedTitle)) return "meeting";
  if (/公告|新聞稿/.test(normalizedTitle)) return "official_notice";
  const documentTitle = normalizedTitle.replace(/第\s*[\d零一二三四五六七八九十百千]+\s*條\s*$/u, "");
  if (/(?:法|條例|辦法|準則|規則)$/.test(documentTitle)) return "regulation";
  return null;
}

function supportedAudiences(scopeMatches) {
  const audiences = new Set();
  if (scopeMatches.includes("租屋權益")) audiences.add("租屋族");
  if (scopeMatches.includes("學生打工")) audiences.add("學生");
  if (scopeMatches.includes("勞動保障")) audiences.add("勞工");
  return [...audiences];
}

function requiredDraftTerms(sourceText) {
  const rules = [];
  if (/擔保之金額|押金之金額/.test(sourceText)) {
    rules.push({ pattern: /押租?金|擔保(?:之金額|金)/, term: "押金或擔保金" });
  }
  if (/正常工作時間[^。\n]*不得超過/.test(sourceText)) {
    rules.push({ pattern: /正常(?:工作時間|工時)/, term: "正常工時" });
  }
  return rules;
}

function applyExactArticleCitation(suggestion, extraction) {
  if (extraction.publicResult.method !== "law_moj_single_article_v1") return { suggestion, used: false };
  const modelQuote = typeof suggestion?.evidence_quote === "string" ? suggestion.evidence_quote.trim() : "";
  if (modelQuote.length >= 6 && extraction.text.includes(modelQuote)) return { suggestion, used: false };

  const articleBody = extraction.text.replace(/^\s*第\s*[\d零一二三四五六七八九十百千]+\s*條\s*/u, "").trim();
  const exactSentence = articleBody.match(/[^。！？!?]+[。！？!?]/u)?.[0]?.trim() || "";
  if (exactSentence.length < 6 || !extraction.text.includes(exactSentence)) return { suggestion, used: false };
  return { suggestion: { ...suggestion, evidence_quote: exactSentence }, used: true };
}

async function classifyLocally(row, sourceText, scopeMatches) {
  if (!CONFIG.ollamaModel) throw new Error("尚未設定 OLLAMA_MODEL；請先選定並在本機載入模型");
  const knownType = titleRecordType(row.official_title);
  const audienceTags = supportedAudiences(scopeMatches);
  const quotes = [...new Set((sourceText.match(/[^。！？\r\n]+[。！？]?/g) || [])
    .map((sentence) => sentence.trim()).filter((sentence) => sentence.length >= 6 && sentence.length <= 180))];
  const evidenceProperty = quotes.length && quotes.length <= 12
    ? { type: "string", enum: ["", ...quotes] } : { type: "string", maxLength: 180 };

  const schema = {
    type: "object",
    required: ["recordType", "topicTags", "audienceTags", "evidence_quote", "confidence", "summary", "headline"],
    properties: {
      recordType: { type: "string", enum: knownType ? [knownType] : RECORD_TYPES },
      topicTags: { type: "array", items: { type: "string", enum: scopeMatches.length ? scopeMatches : TOPIC_TAGS }, uniqueItems: true },
      audienceTags: { type: "array", items: { type: "string", enum: audienceTags }, uniqueItems: true },
      evidence_quote: evidenceProperty,
      confidence: { type: "number", minimum: 0, maximum: 1 },
      summary: { type: "string", minLength: 1, maxLength: 30 },
      headline: { type: "string", minLength: 8, maxLength: 28 },
    },
    additionalProperties: false,
  };

  const body = {
    model: CONFIG.ollamaModel,
    stream: false,
    ...(/^qwen3(?:[:.-]|$)/i.test(CONFIG.ollamaModel) ? { think: false } : {}),
    format: schema,
    options: {
      temperature: 0, num_predict: 384,
      ...(CONFIG.ollamaContext ? { num_ctx: CONFIG.ollamaContext } : {}),
      ...(CONFIG.ollamaBatch ? { num_batch: CONFIG.ollamaBatch } : {}),
    },
    messages: [
      {
        role: "system",
        content: [
          "你是台灣官方權益文件的分類草稿工具。你只能依照提供的原始資料，不可補充外部常識或推測法律適用、資格、效力或生效日期。",
          `可用 topicTags：${scopeMatches.join("、")}。可用 audienceTags：${audienceTags.join("、")}。recordType 只能為 ${(knownType ? [knownType] : RECORD_TYPES).join("、")}。`,
          "summary 是網站卡片用重點，必須不超過 30 個 Unicode 字元，直接陳述來源支持的事實。",
          "headline 是網站用的短標題，8 至 28 個 Unicode 字元，保留重要限制，不能把草案寫成已生效規定。",
          ...requiredDraftTerms(sourceText).map(({ term }) => `summary 和 headline 都要寫出「${term}」，以保留原文所指的範圍。`),
          "evidence_quote 必須從 sourceText 逐字複製支持重點的一句或一段（至少 6 字），不能用文件標題或改寫。沒有明確依據就輸出空字串、空標籤並降低 confidence。",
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
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 400);
    throw new LocalServiceError(`本機 Ollama 回應 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
  }
  let result;
  try { result = await response.json(); }
  catch { throw new LocalServiceError("本機 Ollama 回傳格式不是 JSON"); }
  const content = result?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("模型沒有回傳 JSON 文字");
  try { return JSON.parse(content); } catch { throw new Error("模型輸出不是有效 JSON"); }
}

function validateSuggestion(value, sourceText, scopeMatches, knownType) {
  const reasons = [];
  if (!value || typeof value !== "object") return { ok: false, reasons: ["模型輸出不是物件"] };
  if (!RECORD_TYPES.includes(value.recordType)) reasons.push("recordType 不在允許清單");
  if (knownType && value.recordType !== knownType) reasons.push("分類與官方文件標題的類型不一致");
  const topics = Array.isArray(value.topicTags) ? value.topicTags : [];
  const audiences = Array.isArray(value.audienceTags) ? value.audienceTags : [];
  if (!Array.isArray(value.topicTags) || topics.some((tag) => !TOPIC_TAGS.includes(tag))) reasons.push("topicTags 含未知標籤");
  if (!Array.isArray(value.audienceTags) || audiences.some((tag) => !supportedAudiences(scopeMatches).includes(tag))) reasons.push("audienceTags 含不相關標籤");
  if (!Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) reasons.push("confidence 欄位無效");

  const summary = typeof value.summary === "string" ? value.summary.trim() : "";
  const summaryLength = Array.from(summary).length;
  if (summaryLength < 1 || summaryLength > 30) reasons.push(`摘要長度不符合 1–30 字限制（目前 ${summaryLength} 字）`);
  const headline = typeof value.headline === "string" ? value.headline.trim() : "";
  const headlineLength = Array.from(headline).length;
  if (headlineLength < 8 || headlineLength > 28) reasons.push(`短標題長度不符合 8–28 字限制（目前 ${headlineLength} 字）`);

  const quote = typeof value.evidence_quote === "string" ? value.evidence_quote.trim() : "";
  if (quote.length < 6 || !sourceText.includes(quote)) reasons.push("找不到逐字相符的來源依據句");
  for (const { pattern, term } of requiredDraftTerms(sourceText)) {
    if ([summary, headline].some((draft) => !pattern.test(draft))) reasons.push(`草稿沒有保留原文範圍：${term}`);
  }
  if (!topics.length || topics.some((tag) => !scopeMatches.includes(tag))) reasons.push("模型分類未完全對應自動檢查命中的議題");
  if (new Set(topics).size !== topics.length) reasons.push("topicTags 有重複值");
  if (new Set(audiences).size !== audiences.length) reasons.push("audienceTags 有重複值");
  return { ok: reasons.length === 0, reasons };
}

async function saveCandidate({ rawDocumentId, candidateStatus, sourceCheck, suggestion, reviewReason }) {
  const payload = {
    raw_document_id: rawDocumentId,
    candidate_status: candidateStatus,
    source_check: sourceCheck,
    suggested_record_type: RECORD_TYPES.includes(suggestion?.recordType) ? suggestion.recordType : null,
    suggested_topic_tags: Array.isArray(suggestion?.topicTags) ? suggestion.topicTags.filter((tag) => TOPIC_TAGS.includes(tag)) : [],
    suggested_audience_tags: Array.isArray(suggestion?.audienceTags) ? suggestion.audienceTags.filter((tag) => AUDIENCE_TAGS.includes(tag)) : [],
    summary_draft: typeof suggestion?.summary === "string" ? suggestion.summary.trim() || null : null,
    headline_draft: typeof suggestion?.headline === "string" ? suggestion.headline.trim() || null : null,
    evidence_quote: typeof suggestion?.evidence_quote === "string" ? suggestion.evidence_quote.trim() || null : null,
    confidence: Number.isFinite(suggestion?.confidence) && suggestion.confidence >= 0 && suggestion.confidence <= 1 ? suggestion.confidence : null,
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
