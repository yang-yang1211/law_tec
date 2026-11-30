const LAW_SINGLE_ARTICLE_SOURCE_IDS = new Set([
  "moj_rental_deposit",
  "moj_labor_work_hours",
]);

const ARTICLE_STOP_MARKERS = [
  "最新訊息",
  "中央法規",
  "司法解釋",
  "條約協定",
  "兩岸協議",
  "訂閱電子報",
  "本網站係提供法規",
];

/**
 * Fingerprint a law article's meaningful text, ignoring unrelated page chrome.
 * Raw HTML is still stored unchanged; this hash only controls duplicate reuse.
 */
export async function fingerprintSourceContent(source, rawText, rawBytesHash, _pageUpdatedDate = null) {
  if (!LAW_SINGLE_ARTICLE_SOURCE_IDS.has(source?.id) || typeof rawText !== "string") {
    return { contentHash: rawBytesHash, basis: "raw_bytes_sha256" };
  }

  const articleText = extractLawArticleText(rawText, source.sourceRecordId);
  if (!articleText) return { contentHash: rawBytesHash, basis: "raw_bytes_sha256_fallback" };

  const normalizedText = articleText.replace(/\s+/g, " ").trim();
  const fingerprint = [
    "law_moj_single_article_text_v1",
    source.id,
    source.sourceRecordId || "",
    source.officialTitle || "",
    normalizedText,
  ].join("\n");

  return {
    contentHash: await sha256Hex(new TextEncoder().encode(fingerprint)),
    basis: "law_article_text_v1",
  };
}

export function extractLawArticleText(rawHtml, sourceRecordId) {
  const visibleText = htmlToVisibleText(rawHtml);
  const headingIndex = visibleText.indexOf("條文內容");
  const articleNumber = String(sourceRecordId || "").match(/#(\d+)(?:$|\b)/)?.[1];
  if (headingIndex < 0 || !articleNumber) return null;

  const section = visibleText.slice(headingIndex + "條文內容".length);
  const articleMatch = new RegExp(`第\\s*${articleNumber}\\s*條`).exec(section);
  if (!articleMatch) return null;

  const stopPositions = ARTICLE_STOP_MARKERS
    .map((marker) => section.indexOf(marker, articleMatch.index + articleMatch[0].length))
    .filter((index) => index >= 0);
  if (!stopPositions.length) return null;

  const end = Math.min(...stopPositions);
  const articleText = section.slice(articleMatch.index, end)
    .replace(/(?:\s*[＊*•·]\s*){2,}$/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
  if (articleText.length < 40 || /整合查詢|熱門詞彙|加入資料夾|訂閱電子報|瀏覽人次|網站使用說明/.test(articleText)) {
    return null;
  }
  return articleText;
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
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : " ";
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
