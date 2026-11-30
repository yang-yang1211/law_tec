import { SOURCES, getSource } from "./sources.js";
import { fingerprintSourceContent } from "./article-content.mjs";

const MAX_REDIRECTS = 4;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TEXTUAL_TYPES = ["text/", "application/json", "application/xml", "text/xml", "+xml"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "law-radar-raw-collector" });
    }

    if (request.method === "POST" && url.pathname === "/collect") {
      if (!authorized(request, env.INGEST_CRON_TOKEN)) {
        return json({ error: "unauthorized" }, 401);
      }

      let body = {};
      try {
        body = await request.json();
      } catch {
        return json({ error: "request body must be JSON" }, 400);
      }

      if (body.sourceIds !== undefined && (!Array.isArray(body.sourceIds) || body.sourceIds.some((id) => typeof id !== "string"))) {
        return json({ error: "sourceIds must be an array of source IDs" }, 400);
      }

      const result = await collectRawDocuments(env, body.sourceIds);
      return json(result, result.ok ? 200 : 503);
    }

    return json({ error: "not found" }, 404);
  },

  async scheduled(controller, env, context) {
    context.waitUntil(
      collectRawDocuments(env).then((result) => {
        console.log(JSON.stringify({ event: "scheduled_collection_finished", cron: controller.cron, ...result }));
      }).catch((error) => {
        console.error(JSON.stringify({ event: "scheduled_collection_failed", cron: controller.cron, error: safeError(error) }));
      }),
    );
  },
};

export async function collectRawDocuments(env, sourceIds) {
  const selected = sourceIds?.length
    ? sourceIds.map((id) => getSource(id))
    : SOURCES;
  const results = [];

  for (let index = 0; index < selected.length; index += 1) {
    const source = selected[index];
    if (!source) {
      results.push({ status: "rejected", reason: "unknown_source_id" });
      continue;
    }
    if (!source.enabled || !source.endpoint) {
      results.push({ sourceId: source.id, status: "skipped", reason: source.disabledReason });
      continue;
    }

    try {
      assertEndpointAllowed(source, source.endpoint);
      const supabase = getSupabaseConfig(env);
      const registration = await getApprovedRegistration(supabase, source);
      if (!registration.allowed) {
        results.push({ sourceId: source.id, status: "skipped", reason: registration.reason });
        continue;
      }
      const result = await fetchAndStoreRaw(source, registration.endpoint, registration.allowedHosts, supabase, env);
      results.push({ sourceId: source.id, ...result });
    } catch (error) {
      const entry = { sourceId: source.id, status: "error", reason: safeError(error) };
      results.push(entry);
      console.error(JSON.stringify({ event: "source_collection_error", ...entry }));
    }
  }

  const ok = results.every((result) => !["error", "rejected"].includes(result.status));
  return { ok, attempted: results.length, results };
}

async function getApprovedRegistration(supabase, source) {
  const endpoint = new URL("/rest/v1/source_registry", supabase.url);
  endpoint.search = new URLSearchParams({
    select: "source_id,fetch_enabled,endpoint_url,allowed_hosts,terms_checked_at",
    source_id: `eq.${source.id}`,
    limit: "1",
  });
  const response = await fetch(endpoint, { headers: supabaseHeaders(supabase) });
  if (!response.ok) throw new Error(`Supabase source registry lookup failed with HTTP ${response.status}`);
  const rows = await response.json();
  const registered = rows[0];
  if (!registered) return { allowed: false, reason: "source_not_registered_in_supabase" };
  if (registered.fetch_enabled !== true) return { allowed: false, reason: "source_registry_fetch_disabled" };
  if (!source.endpoint || registered.endpoint_url !== source.endpoint) {
    return { allowed: false, reason: "registered_endpoint_does_not_exactly_match_worker_configuration" };
  }
  if (!registered.terms_checked_at) return { allowed: false, reason: "source_terms_not_confirmed" };

  const allowedHosts = Array.isArray(registered.allowed_hosts) ? registered.allowed_hosts : [];
  try {
    assertEndpointAllowed(source, source.endpoint, allowedHosts);
  } catch (error) {
    return { allowed: false, reason: safeError(error) };
  }
  return { allowed: true, endpoint: canonicalize(source.endpoint), allowedHosts };
}

async function fetchAndStoreRaw(source, endpoint, registeredAllowedHosts, supabase, env) {
  const previous = await findPreviousRecord(supabase, source.id, endpoint.href);
  const headers = new Headers({
    Accept: "application/json, application/xml, text/xml, text/html, text/plain, application/pdf;q=0.8, */*;q=0.1",
  });
  if (previous?.etag) headers.set("If-None-Match", previous.etag);
  if (previous?.last_modified) headers.set("If-Modified-Since", previous.last_modified);

  const { response, redirectCount, finalUrl } = await fetchAllowedRedirects(endpoint, source, registeredAllowedHosts, { headers });
  if (response.status === 304) {
    return { status: "unchanged", sourceUrl: endpoint.href, httpStatus: 304 };
  }
  if (!response.ok) {
    throw new Error(`source returned HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "application/octet-stream";
  const bytes = await readBodyLimited(response, MAX_BODY_BYTES);
  const rawBytesHash = await sha256Hex(bytes);
  const fetchedAt = new Date().toISOString();
  const isText = TEXTUAL_TYPES.some((type) => type.startsWith("+") ? contentType.endsWith(type) : contentType.startsWith(type));

  let rawText = null;
  let rawStoragePath = null;
  if (isText) {
    rawText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } else if (contentType === "application/pdf" && env.RAW_STORAGE_BUCKET) {
    rawStoragePath = `raw/${source.id}/${rawBytesHash}.pdf`;
    await uploadRawObject(supabase, env.RAW_STORAGE_BUCKET, rawStoragePath, bytes, contentType);
  } else {
    throw new Error(`unsupported content type ${contentType}; PDFs require RAW_STORAGE_BUCKET`);
  }

  const verifiedFinalUrl = canonicalize(finalUrl || response.url || endpoint.href);
  assertEndpointAllowed(source, verifiedFinalUrl.href, registeredAllowedHosts);
  const publishedAt = findLabeledDate(rawText || "", "公布日期|發布日期");
  const pageUpdatedDate = findLabeledDate(rawText || "", "修正日期|更新日期|修訂日期");
  const sourceUpdatedAt = parseHttpDate(response.headers.get("last-modified"))
    || pageUpdatedDate;
  const fingerprint = await fingerprintSourceContent(source, rawText, rawBytesHash, pageUpdatedDate);
  const contentHash = fingerprint.contentHash;
  const row = {
    source_id: source.id,
    source_url: endpoint.href,
    canonical_url: verifiedFinalUrl.href,
    source_record_id: source.sourceRecordId || null,
    official_title: source.officialTitle || null,
    published_at: publishedAt,
    published_date: publishedAt?.slice(0, 10) || null,
    source_updated_at: sourceUpdatedAt,
    fetched_at: fetchedAt,
    content_type: contentType,
    raw_text: rawText,
    raw_storage_path: rawStoragePath,
    content_hash: contentHash,
    etag: response.headers.get("etag"),
    last_modified: response.headers.get("last-modified"),
    processing_status: "fetched",
    check_result: {
      collector: "raw_fetch_only",
      source_tier: "official_source_pending_review",
      http_status: response.status,
      content_length: bytes.byteLength,
      redirect_count: redirectCount,
      content_hash_basis: fingerprint.basis,
      raw_bytes_sha256: rawBytesHash,
    },
    error_message: null,
  };

  const stored = await upsertLatestRawDocument(supabase, row);
  const prunedVersionCount = await pruneSupersededRawDocuments(supabase, source.id, row.canonical_url);
  console.log(JSON.stringify({
    event: "raw_document_upserted",
    sourceId: source.id,
    sourceUrl: row.source_url,
    contentType,
    contentBytes: bytes.byteLength,
    contentHash,
    fetchedAt,
    outcome: stored.outcome,
    rawDocumentId: stored.rawDocumentId,
    prunedVersionCount,
  }));
  return {
    status: stored.outcome === "same_content" ? "unchanged_content" : "fetched",
    rawDocumentId: stored.rawDocumentId,
    contentHash,
    prunedVersionCount,
    fetchedAt,
    contentType,
  };
}

function findLabeledDate(rawText, labels) {
  const text = rawText.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ");
  const match = text.match(new RegExp(`(?:${labels})\\s*[:：]?\\s*(?:民國|民国)?\\s*(\\d{2,4})\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*日`));
  if (!match) return null;
  let year = Number(match[1]);
  if (year < 1911) year += 1911;
  return isoDate(year, Number(match[2]), Number(match[3]));
}

function parseHttpDate(value) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString();
}

async function fetchAllowedRedirects(initialUrl, source, registeredAllowedHosts, options) {
  let current = canonicalize(initialUrl.href);
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    assertEndpointAllowed(source, current.href, registeredAllowedHosts);
    const response = await fetch(current.href, { ...options, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { response, redirectCount, finalUrl: current.href };
    }
    const location = response.headers.get("location");
    if (!location) throw new Error("redirect response had no Location header");
    if (redirectCount === MAX_REDIRECTS) throw new Error("too many redirects");
    current = canonicalize(new URL(location, current).href);
  }
  throw new Error("too many redirects");
}

function assertEndpointAllowed(source, value, registeredAllowedHosts = source.allowedHosts) {
  const url = canonicalize(value);
  if (url.protocol !== "https:") throw new Error("only HTTPS source URLs are allowed");
  if (url.username || url.password) throw new Error("source URLs cannot contain credentials");
  if (!source.allowedHosts.includes(url.hostname.toLowerCase()) || !registeredAllowedHosts.includes(url.hostname.toLowerCase())) {
    throw new Error(`host ${url.hostname} is not allowlisted for ${source.id}`);
  }
  return url;
}

function canonicalize(value) {
  const url = value instanceof URL ? new URL(value.href) : new URL(value);
  url.hash = "";
  return url;
}

async function findPreviousRecord(supabase, sourceId, canonicalUrl) {
  const endpoint = new URL("/rest/v1/raw_documents", supabase.url);
  endpoint.search = new URLSearchParams({
    select: "etag,last_modified,content_hash",
    source_id: `eq.${sourceId}`,
    source_url: `eq.${canonicalUrl}`,
    is_current: "eq.true",
    order: "fetched_at.desc",
    limit: "1",
  });
  const response = await fetch(endpoint, { headers: supabaseHeaders(supabase) });
  if (!response.ok) throw new Error(`Supabase lookup failed with HTTP ${response.status}`);
  const rows = await response.json();
  return rows[0] ?? null;
}

async function upsertLatestRawDocument(supabase, row) {
  const endpoint = new URL("/rest/v1/rpc/upsert_latest_raw_document", supabase.url);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      ...Object.fromEntries(supabaseHeaders(supabase)),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ document_payload: row }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`latest raw document RPC failed with HTTP ${response.status}: ${detail.slice(0, 300)}`);
  }
  const rows = await response.json();
  const result = Array.isArray(rows) ? rows[0] : null;
  if (!result || !["new_version", "same_content"].includes(result.outcome)
    || typeof result.raw_document_id !== "string") {
    throw new Error("latest raw document RPC returned an invalid result");
  }
  return { outcome: result.outcome, rawDocumentId: result.raw_document_id };
}

async function pruneSupersededRawDocuments(supabase, sourceId, canonicalUrl) {
  const endpoint = new URL("/rest/v1/rpc/prune_superseded_raw_documents", supabase.url);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      ...Object.fromEntries(supabaseHeaders(supabase)),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ p_source_id: sourceId, p_canonical_url: canonicalUrl }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`raw version retention RPC failed with HTTP ${response.status}: ${detail.slice(0, 300)}`);
  }
  const count = await response.json();
  if (!Number.isInteger(count) || count < 0) throw new Error("raw version retention RPC returned an invalid count");
  return count;
}

async function uploadRawObject(supabase, bucket, path, bytes, contentType) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const endpoint = new URL(`/storage/v1/object/${encodeURIComponent(bucket)}/${encodedPath}`, supabase.url);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      ...Object.fromEntries(supabaseHeaders(supabase)),
      "Content-Type": contentType,
      "x-upsert": "true",
    },
    body: bytes,
  });
  if (!response.ok) throw new Error(`Supabase Storage upload failed with HTTP ${response.status}`);
}

async function readBodyLimited(response, maxBytes) {
  const announcedLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(announcedLength) && announcedLength > maxBytes) {
    throw new Error(`source body exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel("source body too large");
      throw new Error(`source body exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }

  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function getSupabaseConfig(env) {
  const key = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  if (!env.SUPABASE_URL || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY secrets are required");
  }
  const url = new URL(env.SUPABASE_URL);
  if (url.protocol !== "https:") throw new Error("SUPABASE_URL must use HTTPS");
  return { url, key };
}

function supabaseHeaders(config) {
  const headers = new Headers({ apikey: config.key });
  // New sb_secret keys are opaque API keys, not JWT bearer tokens.
  if (!config.key.startsWith("sb_secret_")) headers.set("Authorization", `Bearer ${config.key}`);
  return headers;
}

function authorized(request, expectedToken) {
  if (!expectedToken) return false;
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const encoder = new TextEncoder();
  const actualBytes = encoder.encode(token);
  const expectedBytes = encoder.encode(expectedToken);
  if (actualBytes.length !== expectedBytes.length || actualBytes.length === 0) return false;
  let mismatch = 0;
  for (let index = 0; index < actualBytes.length; index += 1) mismatch |= actualBytes[index] ^ expectedBytes[index];
  return mismatch === 0;
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
