import { followingNewsItems, latestNewsItems, matchesQuery, rankNewsItems } from "./ranking.js";

const TOPIC_TAGS = new Set(["租屋權益", "學生打工", "勞動保障", "消費者保護"]);
const AUDIENCE_TAGS = new Set(["租屋族", "學生", "勞工"]);
const DEFAULT_PREFERENCES = { topic_tags: ["租屋權益", "學生打工", "消費者保護"], audience_tags: ["租屋族", "學生"] };
const MAX_FEED_ITEMS = 500;

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, service: "law-radar-feed-api" }, 200, cors);
      }

      const config = getConfig(env);
      const token = bearerToken(request);
      await authenticate(config, token);

      if (request.method === "GET" && url.pathname === "/feed") {
        const result = await getFeed(config, token, url);
        return json(result, 200, cors);
      }
      if (url.pathname === "/preferences" && request.method === "GET") {
        const preferences = await getPreferences(config, token);
        return json(toPublicPreferences(preferences), 200, cors);
      }
      if (url.pathname === "/preferences" && request.method === "PUT") {
        const preferences = await updatePreferences(config, token, request);
        return json(toPublicPreferences(preferences), 200, cors);
      }

      return json({ error: "not_found" }, 404, cors);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) console.error(JSON.stringify({ event: "feed_api_error", message: safeMessage(error) }));
      return json({ error: status >= 500 ? "service_error" : error.message }, status, cors);
    }
  },
};

async function getFeed(config, token, url) {
  const view = url.searchParams.get("view") || "for-you";
  if (!["for-you", "following", "latest"].includes(view)) {
    throw httpError(400, "view 必須是 for-you、following 或 latest");
  }
  const query = (url.searchParams.get("search") || "").trim();
  if (query.length > 160) throw httpError(400, "搜尋字數不可超過 160 字");

  const [preferences, rows] = await Promise.all([
    getPreferences(config, token),
    supabaseRequest(config, token, "news_items", {
      select: "id,record_type,title,feed_title,summary,topic_tags,audience_tags,bill_stage,legal_effect,source_status_text,meeting_status,published_at,updated_at,meeting_date,source,source_excerpt,verification_status,notification_level",
      verification_status: "eq.verified",
      order: "updated_at.desc.nullslast,published_at.desc.nullslast,id.asc",
      limit: String(MAX_FEED_ITEMS),
    }),
  ]);
  const profile = {
    topicTags: preferences.topic_tags || [],
    audienceTags: preferences.audience_tags || [],
  };
  const items = rows.map(toNewsItem).filter(isSafePublicItem);
  const now = new Date().toISOString();
  let entries;
  if (view === "following") entries = followingNewsItems(items, profile);
  else if (view === "latest") entries = latestNewsItems(items);
  else entries = rankNewsItems(items, profile, now);
  entries = entries.filter(({ item }) => matchesQuery(item, query));

  return {
    view,
    generatedAt: now,
    preferences: toPublicPreferences(preferences),
    count: entries.length,
    items: entries.map(({ item, score, reasons }) => ({
      item,
      ...(Number.isFinite(score) ? { score } : {}),
      reasons: reasons || [],
    })),
  };
}

async function getPreferences(config, token) {
  const rows = await supabaseRequest(config, token, "user_preferences", {
    select: "topic_tags,audience_tags",
    limit: "1",
  });
  return rows[0] || DEFAULT_PREFERENCES;
}

async function updatePreferences(config, token, request) {
  let body;
  try { body = await request.json(); }
  catch { throw httpError(400, "請提供 JSON 格式的偏好設定"); }
  const topicTags = normalizeTags(body?.topicTags, TOPIC_TAGS, "topicTags");
  const audienceTags = normalizeTags(body?.audienceTags, AUDIENCE_TAGS, "audienceTags");
  const user = await supabaseAuthUser(config, token);
  const rows = await supabaseRequest(config, token, "user_preferences", {
    select: "user_id,topic_tags,audience_tags",
    on_conflict: "user_id",
  }, {
    method: "POST",
    body: { user_id: user.id, topic_tags: topicTags, audience_tags: audienceTags },
    prefer: "resolution=merge-duplicates,return=representation",
  });
  return rows[0] || { topic_tags: topicTags, audience_tags: audienceTags };
}

function toNewsItem(row) {
  return {
    id: row.id,
    recordType: row.record_type,
    title: row.title,
    feedTitle: row.feed_title ?? null,
    summary: row.summary,
    topicTags: row.topic_tags || [],
    audienceTags: row.audience_tags || [],
    billStage: row.bill_stage,
    legalEffect: row.legal_effect,
    sourceStatusText: row.source_status_text,
    meetingStatus: row.meeting_status,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    meetingDate: row.meeting_date,
    source: row.source || {},
    sourceExcerpt: row.source_excerpt,
    verificationStatus: row.verification_status,
    notificationLevel: row.notification_level,
  };
}

function isSafePublicItem(item) {
  const sourceUrl = item.source?.url;
  if (item.verificationStatus !== "verified" || typeof sourceUrl !== "string") return false;
  if (!item.summary?.trim() || Array.from(item.summary).length > 30) return false;
  try {
    const parsed = new URL(sourceUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  } catch { return false; }
  return Boolean(item.sourceExcerpt?.trim() || item.source?.citationLocator?.trim());
}

function toPublicPreferences(row) {
  return {
    topicTags: row.topic_tags || [],
    audienceTags: row.audience_tags || [],
  };
}

function normalizeTags(value, allowed, field) {
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== "string" || !allowed.has(tag))) {
    throw httpError(400, `${field} 含不支援的標籤`);
  }
  return [...new Set(value)];
}

function getConfig(env) {
  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const anonKey = String(env.SUPABASE_ANON_KEY || "");
  if (!url || !anonKey) throw httpError(503, "feed_api_not_configured");
  let parsed;
  try { parsed = new URL(url); }
  catch { throw httpError(503, "supabase_url_invalid"); }
  if (parsed.protocol !== "https:") throw httpError(503, "supabase_url_must_use_https");
  return { url, anonKey };
}

function bearerToken(request) {
  const value = request.headers.get("authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  if (!match) throw httpError(401, "需要登入後使用個人化首頁");
  return match[1].trim();
}

async function authenticate(config, token) {
  await supabaseAuthUser(config, token);
}

async function supabaseAuthUser(config, token) {
  const response = await fetch(`${config.url}/auth/v1/user`, {
    headers: { apikey: config.anonKey, authorization: `Bearer ${token}` },
  });
  if (response.status === 401 || response.status === 403) throw httpError(401, "登入已失效，請重新登入");
  if (!response.ok) throw httpError(502, "無法確認登入狀態");
  const user = await response.json();
  if (!user?.id) throw httpError(401, "登入狀態無效");
  return user;
}

async function supabaseRequest(config, token, table, query, options = {}) {
  const endpoint = new URL(`/rest/v1/${table}`, config.url);
  endpoint.search = new URLSearchParams(query).toString();
  const headers = {
    apikey: config.anonKey,
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.prefer) headers.prefer = options.prefer;
  const response = await fetch(endpoint, {
    method: options.method || "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  if (response.status === 401 || response.status === 403) throw httpError(401, "資料權限不足，請重新登入");
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 240);
    console.error(JSON.stringify({ event: "supabase_request_failed", table, status: response.status, detail }));
    throw httpError(502, "讀取資料庫失敗");
  }
  if (response.status === 204) return [];
  const text = await response.text();
  return text ? JSON.parse(text) : [];
}

function corsHeaders(request, env) {
  const origin = request.headers.get("origin");
  const allowed = new Set(String(env.ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean));
  const headers = new Headers({
    vary: "Origin",
    "access-control-allow-methods": "GET, PUT, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "86400",
  });
  if (origin && allowed.has(origin)) headers.set("access-control-allow-origin", origin);
  return headers;
}

function json(value, status, headers) {
  const outputHeaders = new Headers(headers);
  outputHeaders.set("content-type", "application/json; charset=utf-8");
  outputHeaders.set("cache-control", "private, no-store");
  return new Response(JSON.stringify(value), { status, headers: outputHeaders });
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function safeMessage(error) {
  return String(error?.message || error).replace(/[\r\n]/g, " ").slice(0, 240);
}
