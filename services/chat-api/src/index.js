import { answerQuestion, planQuestion, refuseQuestion } from "../../../prototype/qa.js";

const DEFAULT_MATCH_THRESHOLD = 0.75;
const DEFAULT_RESULT_LIMIT = 8;
const MAX_QUESTION_CHARS = 1200;
const REQUEST_TIMEOUT_MS = 15000;

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (!cors.allowed) return json({ error: "origin_not_allowed" }, 403);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors.headers });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "law-radar-chat-api" }, 200, cors.headers);
    }
    if (request.method !== "POST" || url.pathname !== "/chat") {
      return json({ error: "not_found" }, 404, cors.headers);
    }

    const token = bearerToken(request);
    if (!token) return json({ error: "authentication_required" }, 401, cors.headers);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "request_body_must_be_json" }, 400, cors.headers);
    }

    const question = typeof body?.question === "string" ? body.question.trim() : "";
    const questionLength = Array.from(question).length;
    if (!question || questionLength > MAX_QUESTION_CHARS) {
      return json({ error: `question_must_be_1_to_${MAX_QUESTION_CHARS}_characters` }, 400, cors.headers);
    }

    try {
      const supabase = getSupabaseConfig(env);
      const user = await validateUser(supabase, token);
      if (!user) return json({ error: "invalid_session" }, 401, cors.headers);
      const plan = planQuestion(question);
      if (plan.blocked) return json(refuseQuestion("outside_scope"), 200, cors.headers);

      // Text search is always available and runs first. The SQL RPC returns only
      // verified items that have both a usable source and a citable passage.
      const terms = [...new Set([question, ...plan.terms])].slice(0, 10);
      const textRows = plan.article
        ? await searchArticle(supabase, token, plan.article)
        : (await Promise.all(terms.map((queryText) => callRpc(supabase, token, "search_news_text", {
          query_text: queryText,
          result_limit: DEFAULT_RESULT_LIMIT,
        })))).flat();
      let hits = textRows.map(normalizeHit).filter(Boolean);

      // Vector search is optional. It is skipped unless an embedding model and
      // a configured Ollama-compatible service are both available.
      if (!plan.article && hasEmbeddingConfig(env)) {
        try {
          const vector = await embedQuestion(env, question);
          const vectorRows = await callRpc(supabase, token, "match_news_chunks", {
            query_embedding: vector,
            match_threshold: thresholdFrom(env),
            match_count: DEFAULT_RESULT_LIMIT,
          });
          hits = mergeHits(hits, vectorRows.map(normalizeHit).filter(Boolean));
        } catch (error) {
          // A vector service failure must not create an answer. Continue only
          // with the independently retrieved, verified text-search evidence.
          console.warn(JSON.stringify({ event: "vector_retrieval_unavailable", message: safeMessage(error) }));
        }
      }

      if (!hits.length) return json(refuseQuestion(), 200, cors.headers);
      const items = await loadVerifiedItems(supabase, token, hits);
      const answer = await answerWithEvidence(env, question, items);
      return json(answer, 200, cors.headers);
    } catch (error) {
      console.error(JSON.stringify({ event: "chat_request_failed", message: safeMessage(error) }));
      return json({ error: "資料檢索暫時無法使用，請稍後再試" }, 503, cors.headers);
    }
  },
};

async function validateUser(supabase, token) {
  const response = await fetchWithTimeout(`${supabase.url}/auth/v1/user`, {
    headers: {
      apikey: supabase.anonKey,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) return null;
  const user = await response.json();
  return typeof user?.id === "string" ? user : null;
}

async function callRpc(supabase, token, name, args) {
  const response = await fetchWithTimeout(`${supabase.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: supabase.anonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) {
    throw new Error(`${name} RPC returned HTTP ${response.status}`);
  }
  const rows = await response.json();
  return Array.isArray(rows) ? rows : [];
}

async function searchArticle(supabase, token, { law, number }) {
  const matches = await callRpc(supabase, token, "search_news_article", { document_title: law, article_number: number });
  if (matches.length) return matches;
  return callRpc(supabase, token, "search_news_text", { query_text: `${law}第${number}條`, result_limit: DEFAULT_RESULT_LIMIT });
}

function normalizeHit(row) {
  if (!row || typeof row !== "object") return null;
  const id = String(row.news_item_id || "");
  const sourceUrl = String(row.source_url || "");
  const content = String(row.content || "").trim();
  let parsed;
  try { parsed = new URL(sourceUrl); } catch { return null; }
  if (!id || parsed.protocol !== "https:" || parsed.username || parsed.password || !content) return null;
  const locator = typeof row.citation_locator === "string" ? row.citation_locator.trim() : "";
  return {
    id,
    content,
    sourceUrl: parsed.href,
    citationLocator: locator || null,
    similarity: Number.isFinite(row.similarity) ? row.similarity : null,
  };
}

function mergeHits(first, second) {
  const merged = [];
  const keys = new Set();
  for (const hit of [...first, ...second]) {
    const key = `${hit.id}\n${hit.citationLocator || hit.sourceUrl}\n${hit.content}`;
    if (keys.has(key)) continue;
    keys.add(key);
    merged.push(hit);
  }
  return merged;
}

async function loadVerifiedItems(supabase, token, hits) {
  const ids = [...new Set(hits.map(({ id }) => id))];
  const url = new URL(`${supabase.url}/rest/v1/news_items`);
  url.searchParams.set("select", "id,title,record_type,summary,source,source_excerpt,bill_stage,legal_effect,published_at,updated_at,verification_status");
  url.searchParams.set("id", `in.(${ids.map((id) => JSON.stringify(id)).join(",")})`);
  url.searchParams.set("verification_status", "eq.verified");
  const response = await fetchWithTimeout(url.href, { headers: { apikey: supabase.anonKey, Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`verified evidence returned HTTP ${response.status}`);
  const rows = await response.json();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return hits.flatMap((hit) => {
    const row = byId.get(hit.id);
    if (!row || row.verification_status !== "verified" || !sameSource(row.source?.url, hit.sourceUrl)) return [];
    const source = { ...row.source, citationLocator: hit.citationLocator || row.source?.citationLocator };
    return [{ id: row.id, title: row.title, recordType: row.record_type, summary: row.summary, source,
      sourceExcerpt: hit.content, billStage: row.bill_stage, legalEffect: row.legal_effect,
      publishedAt: row.published_at, updatedAt: row.updated_at, verificationStatus: row.verification_status, similarity: hit.similarity }];
  });
}

function sameSource(sourceUrl, hitUrl) {
  try { return new URL(sourceUrl).href === hitUrl; } catch { return false; }
}

export async function answerWithEvidence(env, question, items) {
  const result = answerQuestion(question, items);
  const service = inferenceService(env);
  if (result.noData || planQuestion(question).status || !service || !env.OLLAMA_MODEL?.trim()) return result;

  const approved = result.answer.split("\n").map((line) => line.replace(/ \[\d+\]$/, ""));
  try {
    const allowedText = [...new Set([...approved, ...result.references.map(({ excerpt }) => excerpt)])];
    const schema = {
      type: "object",
      required: ["answers"],
      properties: {
        answers: { type: "array", items: { type: "string", enum: allowedText }, minItems: approved.length, maxItems: approved.length },
      },
      additionalProperties: false,
    };
    const response = await fetchWithTimeout(`${service.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(service.token ? { Authorization: `Bearer ${service.token}` } : {}),
      },
      body: JSON.stringify({
        model: env.OLLAMA_MODEL.trim(),
        stream: false,
        ...(/^qwen3(?:[:.-]|$)/i.test(env.OLLAMA_MODEL.trim()) ? { think: false } : {}),
        format: schema,
        options: { temperature: 0, num_predict: 384,
          ...(Number(env.OLLAMA_NUM_CTX) >= 256 ? { num_ctx: Number(env.OLLAMA_NUM_CTX) } : {}),
          ...(Number(env.OLLAMA_NUM_BATCH) >= 1 ? { num_batch: Number(env.OLLAMA_NUM_BATCH) } : {}),
        },
        messages: [
          {
            role: "system",
            content: "按資料順序為每個來源選擇一個答案，照抄經核對的白話摘要或與問題直接相關的一段連續原文。保留限制條件，不補充新內容。回答只輸出 JSON。",
          },
          {
            role: "user",
            content: JSON.stringify({ question, evidence: result.references.map((ref, i) => ({ title: ref.title, summary: approved[i], excerpt: ref.excerpt })) }),
          },
        ],
      }),
    }, REQUEST_TIMEOUT_MS);
    if (!response.ok) throw new Error(`inference service returned HTTP ${response.status}`);
    const payload = await response.json();
    const content = payload?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error("model response is empty");
    const answers = JSON.parse(content).answers;
    if (!Array.isArray(answers) || answers.length !== approved.length || answers.some((text, i) => text !== approved[i] && text !== result.references[i].excerpt)) {
      throw new Error("model response does not match a complete reviewed summary or source excerpt");
    }
    return { ...result, answer: answers.map((text, i) => `${text} [${i + 1}]`).join("\n"), modelUsed: true };
  } catch (error) {
    console.warn(JSON.stringify({ event: "generation_fell_back_to_excerpts", message: safeMessage(error) }));
    return result;
  }
}

async function embedQuestion(env, question) {
  const service = inferenceService(env);
  if (!service) throw new Error("embedding service is not configured");
  const model = env.OLLAMA_EMBEDDING_MODEL?.trim();
  if (!model) throw new Error("embedding model is not configured");
  const response = await fetchWithTimeout(`${service.baseUrl}/api/embed`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(service.token ? { Authorization: `Bearer ${service.token}` } : {}),
    },
    body: JSON.stringify({ model, input: question }),
  }, REQUEST_TIMEOUT_MS);
  if (!response.ok) throw new Error(`embedding service returned HTTP ${response.status}`);
  const payload = await response.json();
  const vector = payload?.embeddings?.[0];
  if (!Array.isArray(vector) || vector.length === 0 || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("embedding response is not a numeric vector");
  }
  return vector;
}

function hasEmbeddingConfig(env) {
  return Boolean(env.OLLAMA_EMBEDDING_MODEL?.trim() && inferenceService(env));
}

function inferenceService(env) {
  const raw = env.INFERENCE_SERVICE_URL?.trim();
  if (!raw) return null;
  let base;
  try { base = new URL(raw); } catch { return null; }
  if (!new Set(["https:", "http:"]).has(base.protocol) || base.username || base.password) return null;
  if (base.protocol === "http:" && !["127.0.0.1", "localhost", "::1"].includes(base.hostname)) return null;
  return { baseUrl: base.href.replace(/\/$/, ""), token: env.INFERENCE_SERVICE_TOKEN?.trim() || "" };
}

function getSupabaseConfig(env) {
  const rawUrl = env.SUPABASE_URL?.trim();
  const anonKey = env.SUPABASE_ANON_KEY?.trim();
  if (!rawUrl || !anonKey) throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY are required");
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("SUPABASE_URL must be a credential-free HTTPS URL");
  return { url: url.href.replace(/\/$/, ""), anonKey };
}

function thresholdFrom(env) {
  const value = Number(env.VECTOR_MATCH_THRESHOLD ?? DEFAULT_MATCH_THRESHOLD);
  return Number.isFinite(value) && value >= -1 && value <= 1 ? value : DEFAULT_MATCH_THRESHOLD;
}

function bearerToken(request) {
  const match = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || "";
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = new Set((env.ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean));
  if (origin && !allowed.has(origin)) return { allowed: false, headers: {} };
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return { allowed: true, headers };
}

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
  });
}

async function fetchWithTimeout(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("request timeout"), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function safeMessage(error) {
  return String(error?.message || error).replace(/[\r\n]+/g, " ").slice(0, 300);
}
