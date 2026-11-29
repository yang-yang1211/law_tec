-- Law Radar MVP database foundation.
-- Run only after reviewing the source terms and configuring Supabase credentials.

create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;

create table if not exists public.source_registry (
  source_id text primary key,
  organization text not null,
  base_url text not null,
  allowed_hosts text[] not null check (cardinality(allowed_hosts) > 0),
  endpoint_url text,
  fetch_strategy text not null default 'manual',
  source_tier text not null check (source_tier in ('A', 'B')),
  topic_tags text[] not null default '{}',
  fetch_enabled boolean not null default false,
  terms_checked_at timestamptz,
  terms_notes text,
  last_success_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (base_url ~ '^https://'),
  check (endpoint_url is null or endpoint_url ~ '^https://')
);

-- These are known official source origins. Collection stays disabled until the
-- exact API/feed/page and its usage conditions have been checked.
insert into public.source_registry
  (source_id, organization, base_url, allowed_hosts, fetch_strategy, source_tier, topic_tags, terms_notes)
values
  ('moj_law', '法務部全國法規資料庫', 'https://law.moj.gov.tw/', array['law.moj.gov.tw', 'data.gov.tw'], 'open_data_or_registered_endpoint', 'A', array['租屋權益', '學生打工', '勞動保障'], '確認法規資料檔格式、來源授權與更新方式後才啟用。'),
  ('executive_yuan_gazette', '行政院公報資訊網', 'https://gazette.nat.gov.tw/', array['gazette.nat.gov.tw'], 'registered_endpoint', 'A', array['租屋權益', '學生打工', '勞動保障'], '確認可用的公報查詢／下載方式及抓取頻率後才啟用。'),
  ('legislative_yuan_open_data', '立法院開放資料服務平台', 'https://data.ly.gov.tw/', array['data.ly.gov.tw'], 'open_data_api', 'A', array['租屋權益', '學生打工', '勞動保障'], '確認目標資料集 API、授權條件及更新方式後才啟用。'),
  ('nlma', '內政部國土管理署', 'https://www.nlma.gov.tw/', array['nlma.gov.tw', 'www.nlma.gov.tw'], 'registered_endpoint', 'A', array['租屋權益'], '確認正式公告／法規資料入口及使用條件後才啟用。'),
  ('moi_pip', '內政部不動產資訊平台', 'https://pip.moi.gov.tw/', array['pip.moi.gov.tw'], 'registered_endpoint', 'B', array['租屋權益'], '確認租金補貼資料頁更新方式及使用條件後才啟用。'),
  ('mol', '勞動部', 'https://www.mol.gov.tw/', array['mol.gov.tw', 'www.mol.gov.tw'], 'registered_endpoint', 'B', array['學生打工', '勞動保障'], '確認工讀生／部分工時資料入口及使用條件後才啟用。'),
  ('mof', '財政部', 'https://www.mof.gov.tw/', array['mof.gov.tw', 'www.mof.gov.tw', 'dot.gov.tw', 'www.dot.gov.tw'], 'registered_endpoint', 'B', array['租屋權益'], '確認租屋稅務說明資料入口及使用條件後才啟用。')
on conflict (source_id) do nothing;

create table if not exists public.raw_documents (
  id uuid primary key default gen_random_uuid(),
  source_id text not null references public.source_registry(source_id),
  source_url text not null,
  canonical_url text not null,
  source_record_id text,
  official_title text,
  published_at timestamptz,
  published_date date,
  source_updated_at timestamptz,
  fetched_at timestamptz not null default now(),
  content_type text,
  raw_text text,
  raw_storage_path text,
  content_hash text not null,
  etag text,
  last_modified text,
  processing_status text not null default 'fetched'
    check (processing_status in ('fetched', 'source_checked', 'needs_review', 'rejected', 'classified', 'published', 'fetch_error')),
  check_result jsonb not null default '{}'::jsonb,
  error_message text,
  created_at timestamptz not null default now(),
  check (source_url is not null and source_url ~ '^https://'),
  check (canonical_url ~ '^https://'),
  unique (source_id, canonical_url, content_hash)
);

create index if not exists raw_documents_status_fetched_idx
  on public.raw_documents (processing_status, fetched_at);
create index if not exists raw_documents_source_id_idx
  on public.raw_documents (source_id, source_record_id);

create table if not exists public.news_candidates (
  id uuid primary key default gen_random_uuid(),
  raw_document_id uuid not null unique references public.raw_documents(id) on delete cascade,
  candidate_status text not null default 'fetched'
    check (candidate_status in ('fetched', 'source_checked', 'classified', 'needs_review', 'rejected', 'published')),
  source_check jsonb not null default '{}'::jsonb,
  suggested_record_type text check (suggested_record_type is null or suggested_record_type in ('bill', 'meeting', 'regulation', 'official_notice')),
  suggested_topic_tags text[] not null default '{}',
  suggested_audience_tags text[] not null default '{}',
  summary_draft text,
  evidence_quote text,
  confidence numeric(5,4) check (confidence is null or (confidence >= 0 and confidence <= 1)),
  review_reason text,
  model_name text,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists news_candidates_status_created_idx
  on public.news_candidates (candidate_status, created_at desc);

create table if not exists public.news_items (
  id text primary key,
  raw_document_id uuid unique references public.raw_documents(id) on delete set null,
  record_type text not null check (record_type in ('bill', 'meeting', 'regulation', 'official_notice')),
  title text not null check (length(trim(title)) > 0),
  summary text not null check (char_length(summary) between 1 and 30),
  topic_tags text[] not null default '{}',
  audience_tags text[] not null default '{}',
  bill_stage text check (bill_stage is null or bill_stage in (
    'proposed', 'first_reading', 'committee_review', 'party_negotiation',
    'second_reading', 'third_reading_passed', 'executive_reconsideration',
    'legislative_reconsideration', 'rejected', 'withdrawn', 'unknown'
  )),
  legal_effect text check (legal_effect is null or legal_effect in (
    'not_promulgated', 'promulgated_effective_date_pending', 'effective',
    'repealed_or_expired', 'unknown', 'not_applicable'
  )),
  source_status_text text,
  meeting_status text check (meeting_status is null or meeting_status in ('scheduled', 'held', 'postponed', 'cancelled', 'unknown')),
  published_at timestamptz,
  updated_at timestamptz,
  meeting_date date,
  source jsonb not null,
  source_url text generated always as (source ->> 'url') stored,
  citation_locator text generated always as (source ->> 'citationLocator') stored,
  source_excerpt text,
  search_vector tsvector generated always as (
    to_tsvector('simple'::regconfig, title || ' ' || summary || ' ' || coalesce(source_excerpt, ''))
  ) stored,
  verification_status text not null default 'verified' check (verification_status = 'verified'),
  verified_at timestamptz not null,
  verified_by text not null,
  notification_level text not null default 'none' check (notification_level in ('none', 'important')),
  created_at timestamptz not null default now(),
  updated_row_at timestamptz not null default now(),
  check (source_url is not null and source_url ~ '^https://'),
  check (nullif(trim(source ->> 'organization'), '') is not null),
  check (nullif(trim(source ->> 'accessedAt'), '') is not null),
  check (nullif(trim(source_excerpt), '') is not null or nullif(trim(citation_locator), '') is not null)
);

create index if not exists news_items_topic_tags_gin_idx on public.news_items using gin (topic_tags);
create index if not exists news_items_audience_tags_gin_idx on public.news_items using gin (audience_tags);
create index if not exists news_items_search_vector_gin_idx on public.news_items using gin (search_vector);
create index if not exists news_items_title_trgm_gin_idx on public.news_items using gin (title extensions.gin_trgm_ops);
create index if not exists news_items_summary_trgm_gin_idx on public.news_items using gin (summary extensions.gin_trgm_ops);
create index if not exists news_items_updated_at_idx on public.news_items (updated_at desc nulls last);
create index if not exists news_items_published_at_idx on public.news_items (published_at desc nulls last);

create table if not exists public.news_chunks (
  id uuid primary key default gen_random_uuid(),
  news_item_id text not null references public.news_items(id) on delete cascade,
  chunk_index integer not null check (chunk_index >= 0),
  content text not null check (length(trim(content)) > 0),
  search_vector tsvector generated always as (to_tsvector('simple'::regconfig, content)) stored,
  citation_locator text,
  embedding extensions.vector,
  embedding_model text,
  created_at timestamptz not null default now(),
  unique (news_item_id, chunk_index)
);

create index if not exists news_chunks_news_item_idx on public.news_chunks (news_item_id, chunk_index);
create index if not exists news_chunks_search_vector_gin_idx
  on public.news_chunks using gin (search_vector);
create index if not exists news_chunks_content_trgm_gin_idx
  on public.news_chunks using gin (content extensions.gin_trgm_ops);

create table if not exists public.user_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  topic_tags text[] not null default '{}',
  audience_tags text[] not null default '{}',
  updated_at timestamptz not null default now()
);

create table if not exists public.review_tasks (
  id uuid primary key default gen_random_uuid(),
  raw_document_id uuid not null references public.raw_documents(id) on delete cascade,
  candidate_id uuid references public.news_candidates(id) on delete cascade,
  reason text not null,
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved', 'dismissed')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high')),
  notified_at timestamptz,
  resolved_at timestamptz,
  resolved_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists review_tasks_open_created_idx
  on public.review_tasks (status, created_at desc);
create unique index if not exists review_tasks_open_raw_reason_idx
  on public.review_tasks (raw_document_id, reason)
  where status in ('open', 'in_progress');

create table if not exists public.review_events (
  id uuid primary key default gen_random_uuid(),
  raw_document_id uuid references public.raw_documents(id) on delete set null,
  candidate_id uuid references public.news_candidates(id) on delete set null,
  review_task_id uuid references public.review_tasks(id) on delete set null,
  actor text not null,
  action text not null,
  reason text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Internal pipeline tables are inaccessible to browser roles. Server-side
-- workers use the service_role key, which must never be sent to the browser.
alter table public.source_registry enable row level security;
alter table public.raw_documents enable row level security;
alter table public.news_candidates enable row level security;
alter table public.news_items enable row level security;
alter table public.news_chunks enable row level security;
alter table public.user_preferences enable row level security;
alter table public.review_tasks enable row level security;
alter table public.review_events enable row level security;

revoke all on public.source_registry, public.raw_documents, public.news_candidates,
  public.news_chunks, public.review_tasks, public.review_events
  from anon, authenticated;
grant all on public.source_registry, public.raw_documents, public.news_candidates,
  public.news_chunks, public.review_tasks, public.review_events
  to service_role;

revoke all on public.news_items from anon, authenticated;
grant select on public.news_items to anon, authenticated;
grant all on public.news_items to service_role;
drop policy if exists news_items_verified_read on public.news_items;
create policy news_items_verified_read on public.news_items
  for select to anon, authenticated
  using (verification_status = 'verified' and source_url is not null and source_url <> '');

revoke all on public.user_preferences from anon, authenticated;
grant select, insert, update, delete on public.user_preferences to authenticated;
grant all on public.user_preferences to service_role;
drop policy if exists user_preferences_select_own on public.user_preferences;
create policy user_preferences_select_own on public.user_preferences
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists user_preferences_insert_own on public.user_preferences;
create policy user_preferences_insert_own on public.user_preferences
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists user_preferences_update_own on public.user_preferences;
create policy user_preferences_update_own on public.user_preferences
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
drop policy if exists user_preferences_delete_own on public.user_preferences;
create policy user_preferences_delete_own on public.user_preferences
  for delete to authenticated using (user_id = (select auth.uid()));

-- Only verified article chunks with source citation data can be retrieved.
-- Keep the vector dimension flexible until the local embedding model is selected;
-- add a dimension-specific HNSW index after that decision.
create or replace function public.match_news_chunks(
  query_embedding extensions.vector,
  match_threshold double precision default 0.75,
  match_count integer default 8
)
returns table (
  news_item_id text,
  title text,
  summary text,
  content text,
  source_url text,
  citation_locator text,
  similarity double precision
)
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  select
    c.news_item_id,
    n.title,
    n.summary,
    c.content,
    n.source_url,
    coalesce(nullif(c.citation_locator, ''), nullif(n.citation_locator, '')) as citation_locator,
    (1 - (c.embedding <=> query_embedding))::double precision as similarity
  from public.news_chunks as c
  join public.news_items as n on n.id = c.news_item_id
  where n.verification_status = 'verified'
    and n.source_url is not null
    and n.source_url <> ''
    and (
      nullif(c.citation_locator, '') is not null
      or nullif(n.citation_locator, '') is not null
      or nullif(n.source_excerpt, '') is not null
    )
    and c.embedding is not null
    and (1 - (c.embedding <=> query_embedding)) >= greatest(-1.0, least(1.0, match_threshold))
  order by c.embedding <=> query_embedding
  limit greatest(1, least(50, match_count));
$$;

revoke all on function public.match_news_chunks(extensions.vector, double precision, integer) from public, anon;
grant execute on function public.match_news_chunks(extensions.vector, double precision, integer) to authenticated, service_role;

-- Keyword/full-text fallback for installations where embeddings are not yet
-- configured. `simple` text search is useful for separated terms; substring
-- matching also handles common unsegmented Chinese queries. Only verified,
-- citable content is eligible.
create or replace function public.search_news_text(
  query_text text,
  result_limit integer default 8
)
returns table (
  news_item_id text,
  title text,
  summary text,
  content text,
  source_url text,
  citation_locator text,
  rank real
)
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  with input as (
    select
      lower(trim(query_text)) as search_text,
      websearch_to_tsquery('simple'::regconfig, trim(query_text)) as search_query
    where nullif(trim(query_text), '') is not null
  ), matches as (
    select
      n.id as news_item_id,
      n.title,
      n.summary,
      c.content,
      n.source_url,
      coalesce(nullif(c.citation_locator, ''), nullif(n.citation_locator, '')) as citation_locator,
      case
        when position(i.search_text in lower(n.title || ' ' || n.summary || ' ' || coalesce(n.source_excerpt, '') || ' ' || c.content)) > 0 then 1.0::real
        else greatest(
          ts_rank(n.search_vector, i.search_query),
          ts_rank(c.search_vector, i.search_query)
        )
      end as rank
    from input as i
    join public.news_items as n on true
    join public.news_chunks as c on c.news_item_id = n.id
    where n.verification_status = 'verified'
      and n.source_url is not null
      and n.source_url <> ''
      and (
        nullif(c.citation_locator, '') is not null
        or nullif(n.citation_locator, '') is not null
        or nullif(n.source_excerpt, '') is not null
      )
      and (
        n.search_vector @@ i.search_query
        or c.search_vector @@ i.search_query
        or position(i.search_text in lower(n.title || ' ' || n.summary || ' ' || coalesce(n.source_excerpt, '') || ' ' || c.content)) > 0
      )
  )
  select *
  from matches
  order by rank desc, news_item_id, citation_locator
  limit greatest(1, least(50, coalesce(result_limit, 8)));
$$;

revoke all on function public.search_news_text(text, integer) from public, anon;
grant execute on function public.search_news_text(text, integer) to authenticated, service_role;

comment on table public.raw_documents is 'Immutable fetched source material; not readable by public clients.';
comment on table public.news_candidates is 'Source and model suggestions awaiting human verification; never a public feed.';
comment on table public.news_items is 'Canonical manually verified NewsItems. The public read policy exposes only verified records with an HTTPS source.';
comment on table public.news_chunks is 'Citable chunks from verified records only. Choose embedding dimension/model before creating a vector index.';
comment on function public.match_news_chunks(extensions.vector, double precision, integer) is 'pgvector retrieval with a similarity threshold; returns only verified records with usable source citations.';
comment on function public.search_news_text(text, integer) is 'Verified-only SQL full-text and substring fallback for retrieval before embeddings are configured.';

-- Publish is a single database transaction when called through PostgREST RPC:
-- any validation or insert failure rolls back the item, chunks, status changes,
-- task resolution, and audit event together.
create or replace function public.publish_reviewed_candidate(
  candidate_id uuid,
  reviewer text,
  item_payload jsonb,
  chunks_payload jsonb,
  review_note text default null
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_candidate_id uuid := candidate_id;
  v_reviewer text := nullif(trim(reviewer), '');
  v_item_payload jsonb := item_payload;
  v_chunks_payload jsonb := chunks_payload;
  v_review_note text := nullif(trim(review_note), '');
  v_raw_document_id uuid;
  v_raw_source_url text;
  v_candidate_status text;
  v_source_check jsonb;
  v_item_id text;
  v_summary text;
  v_source jsonb;
  v_source_excerpt text;
  v_topic_tags text[];
  v_audience_tags text[];
  v_chunk_count integer := 0;
  v_chunk jsonb;
  v_chunk_content text;
  v_chunk_citation text;
  v_chunk_embedding extensions.vector;
  v_chunk_embedding_model text;
  v_chunk_index integer;
  v_ordinality bigint;
begin
  if v_reviewer is null then
    raise exception 'reviewer must be provided' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(v_item_payload), 'null') <> 'object' then
    raise exception 'item_payload must be a JSON object' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(v_item_payload -> 'source'), 'null') <> 'object' then
    raise exception 'item_payload.source must be a JSON object' using errcode = '22023';
  end if;
  if v_item_payload ? 'topicTags' and jsonb_typeof(v_item_payload -> 'topicTags') <> 'array' then
    raise exception 'item_payload.topicTags must be a JSON array' using errcode = '22023';
  end if;
  if v_item_payload ? 'audienceTags' and jsonb_typeof(v_item_payload -> 'audienceTags') <> 'array' then
    raise exception 'item_payload.audienceTags must be a JSON array' using errcode = '22023';
  end if;

  select c.raw_document_id, r.source_url, c.candidate_status, c.source_check
    into v_raw_document_id, v_raw_source_url, v_candidate_status, v_source_check
  from public.news_candidates as c
  join public.raw_documents as r on r.id = c.raw_document_id
  where c.id = v_candidate_id
  for update of c, r;

  if not found then
    raise exception 'candidate or raw document not found' using errcode = 'P0002';
  end if;
  if v_candidate_status not in ('source_checked', 'classified', 'needs_review') then
    raise exception 'candidate status % is not publishable', v_candidate_status using errcode = '55000';
  end if;
  if coalesce(v_source_check ->> 'passed', 'false') <> 'true'
     or coalesce(v_source_check ->> 'source_configuration_ready', 'false') <> 'true' then
    raise exception 'candidate has not passed the deterministic source checks' using errcode = '55000';
  end if;
  if not exists (
    select 1
    from public.raw_documents as r
    join public.source_registry as s on s.source_id = r.source_id
    where r.id = v_raw_document_id
      and s.fetch_enabled is true
      and s.terms_checked_at is not null
      and s.endpoint_url = r.source_url
      and lower(regexp_replace(r.source_url, '^https://([^/:?#]+).*$', '\1')) = any(s.allowed_hosts)
  ) then
    raise exception 'source registry is disabled, unconfirmed, or does not match the original endpoint' using errcode = '55000';
  end if;

  v_item_id := nullif(trim(v_item_payload ->> 'id'), '');
  v_summary := nullif(trim(v_item_payload ->> 'summary'), '');
  v_source := v_item_payload -> 'source';
  v_source_excerpt := nullif(trim(v_item_payload ->> 'sourceExcerpt'), '');

  if v_item_id is null then
    raise exception 'item_payload.id is required' using errcode = '22023';
  end if;
  if v_summary is null or char_length(v_summary) > 30 then
    raise exception 'summary must contain 1 to 30 characters' using errcode = '22023';
  end if;
  if nullif(trim(v_item_payload ->> 'title'), '') is null then
    raise exception 'item_payload.title is required' using errcode = '22023';
  end if;
  if coalesce(v_source ->> 'url', '') !~ '^https://' or v_source ->> 'url' <> v_raw_source_url then
    raise exception 'source.url must be HTTPS and exactly match raw_documents.source_url' using errcode = '22023';
  end if;
  if nullif(trim(v_source ->> 'organization'), '') is null then
    raise exception 'source.organization is required' using errcode = '22023';
  end if;
  if nullif(trim(v_source ->> 'accessedAt'), '') is null then
    raise exception 'source.accessedAt is required' using errcode = '22023';
  end if;
  if v_source_excerpt is null and nullif(trim(v_source ->> 'citationLocator'), '') is null then
    raise exception 'a source excerpt or citation locator is required' using errcode = '22023';
  end if;

  v_topic_tags := coalesce(array(select jsonb_array_elements_text(v_item_payload -> 'topicTags')), '{}'::text[]);
  v_audience_tags := coalesce(array(select jsonb_array_elements_text(v_item_payload -> 'audienceTags')), '{}'::text[]);

  insert into public.news_items (
    id, raw_document_id, record_type, title, summary, topic_tags, audience_tags,
    bill_stage, legal_effect, source_status_text, meeting_status,
    published_at, updated_at, meeting_date, source, source_excerpt,
    verification_status, verified_at, verified_by, notification_level
  ) values (
    v_item_id,
    v_raw_document_id,
    v_item_payload ->> 'recordType',
    trim(v_item_payload ->> 'title'),
    v_summary,
    v_topic_tags,
    v_audience_tags,
    nullif(v_item_payload ->> 'billStage', ''),
    nullif(v_item_payload ->> 'legalEffect', ''),
    nullif(v_item_payload ->> 'sourceStatusText', ''),
    nullif(v_item_payload ->> 'meetingStatus', ''),
    nullif(v_item_payload ->> 'publishedAt', '')::timestamptz,
    nullif(v_item_payload ->> 'updatedAt', '')::timestamptz,
    nullif(v_item_payload ->> 'meetingDate', '')::date,
    v_source,
    v_source_excerpt,
    'verified',
    now(),
    v_reviewer,
    coalesce(nullif(v_item_payload ->> 'notificationLevel', ''), 'none')
  );

  if coalesce(jsonb_typeof(v_chunks_payload), 'null') = 'array' then
    v_chunk_count := jsonb_array_length(v_chunks_payload);
  elsif v_chunks_payload is not null and v_chunks_payload <> 'null'::jsonb then
    raise exception 'chunks_payload must be a JSON array or null' using errcode = '22023';
  end if;

  if v_chunk_count > 0 then
    if exists (
      select 1
      from jsonb_array_elements(v_chunks_payload) as supplied(value)
      where coalesce(jsonb_typeof(supplied.value), 'null') <> 'object'
        or nullif(trim(supplied.value ->> 'content'), '') is null
    ) then
      raise exception 'each chunk must be an object with nonempty content' using errcode = '22023';
    end if;

    for v_chunk, v_ordinality in
      select supplied.value, supplied.ordinality
      from jsonb_array_elements(v_chunks_payload) with ordinality as supplied(value, ordinality)
    loop
      v_chunk_content := trim(v_chunk ->> 'content');
      v_chunk_citation := coalesce(
        nullif(trim(v_chunk ->> 'citation_locator'), ''),
        nullif(trim(v_chunk ->> 'citationLocator'), ''),
        nullif(trim(v_source ->> 'citationLocator'), '')
      );
      v_chunk_embedding := null;
      v_chunk_embedding_model := coalesce(
        nullif(trim(v_chunk ->> 'embedding_model'), ''),
        nullif(trim(v_chunk ->> 'embeddingModel'), '')
      );
      v_chunk_index := coalesce(nullif(v_chunk ->> 'chunk_index', '')::integer, v_ordinality::integer - 1);

      if v_chunk ? 'embedding' and jsonb_typeof(v_chunk -> 'embedding') not in ('array', 'null') then
        raise exception 'chunk embedding must be a numeric JSON array or null' using errcode = '22023';
      end if;
      if jsonb_typeof(v_chunk -> 'embedding') = 'array' then
        if jsonb_array_length(v_chunk -> 'embedding') = 0 then
          raise exception 'chunk embedding cannot be an empty array' using errcode = '22023';
        end if;
        v_chunk_embedding := (v_chunk -> 'embedding')::text::extensions.vector;
        if v_chunk_embedding_model is null then
          raise exception 'embedding_model is required when a chunk embedding is supplied' using errcode = '22023';
        end if;
      end if;

      insert into public.news_chunks (
        news_item_id, chunk_index, content, citation_locator, embedding, embedding_model
      ) values (
        v_item_id, v_chunk_index, v_chunk_content, v_chunk_citation,
        v_chunk_embedding, v_chunk_embedding_model
      );
    end loop;
  else
    if v_source_excerpt is null then
      raise exception 'chunks_payload is empty and item_payload.sourceExcerpt is required for fallback' using errcode = '22023';
    end if;
    insert into public.news_chunks (news_item_id, chunk_index, content, citation_locator)
    values (
      v_item_id,
      0,
      v_source_excerpt,
      nullif(trim(v_source ->> 'citationLocator'), '')
    );
  end if;

  update public.news_candidates as c
  set candidate_status = 'published',
      review_reason = coalesce(v_review_note, c.review_reason),
      updated_at = now()
  where c.id = v_candidate_id;

  update public.raw_documents as r
  set processing_status = 'published'
  where r.id = v_raw_document_id;

  update public.review_tasks as t
  set status = 'resolved',
      resolved_at = now(),
      resolved_by = v_reviewer,
      updated_at = now()
  where t.raw_document_id = v_raw_document_id
    and t.status in ('open', 'in_progress');

  insert into public.review_events (
    raw_document_id, candidate_id, actor, action, reason, details
  ) values (
    v_raw_document_id,
    v_candidate_id,
    v_reviewer,
    'published',
    v_review_note,
    jsonb_build_object('news_item_id', v_item_id, 'chunk_count', greatest(v_chunk_count, 1))
  );

  return v_item_id;
end;
$$;

revoke all on function public.publish_reviewed_candidate(uuid, text, jsonb, jsonb, text) from public, anon, authenticated;
grant execute on function public.publish_reviewed_candidate(uuid, text, jsonb, jsonb, text) to service_role;

comment on function public.publish_reviewed_candidate(uuid, text, jsonb, jsonb, text) is 'Transactional manual-review publication RPC; service_role only. Inserts verified item/chunks, resolves open review tasks, and records the reviewer event.';
