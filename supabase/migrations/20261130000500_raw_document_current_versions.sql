begin;

alter table public.raw_documents
  add column if not exists is_current boolean not null default true;

-- Keep every fetched version for audit, but designate exactly the latest
-- fetched row for each source endpoint as current.
with ranked_versions as (
  select
    id,
    row_number() over (
      partition by source_id, canonical_url
      order by fetched_at desc, created_at desc, id desc
    ) as version_rank
  from public.raw_documents
)
update public.raw_documents as document
set is_current = (ranked.version_rank = 1)
from ranked_versions as ranked
where document.id = ranked.id
  and document.is_current is distinct from (ranked.version_rank = 1);

create unique index if not exists raw_documents_one_current_per_endpoint_idx
  on public.raw_documents (source_id, canonical_url)
  where is_current;

create index if not exists raw_documents_current_status_fetched_idx
  on public.raw_documents (is_current, processing_status, fetched_at desc);

comment on column public.raw_documents.is_current is
  'True only for the latest fetched content version for this source_id and canonical_url. Older rows remain as audit history.';

-- Existing open tasks for older versions are retained and dismissed with an
-- explicit superseded audit event. The original reason remains on the task.
do $$
declare
  stale_task record;
begin
  for stale_task in
    select
      task.id as task_id,
      task.raw_document_id,
      task.candidate_id,
      task.reason as task_reason,
      task.status as previous_status,
      newer.id as current_raw_document_id
    from public.review_tasks as task
    join public.raw_documents as old_document
      on old_document.id = task.raw_document_id
    join public.raw_documents as newer
      on newer.source_id = old_document.source_id
     and newer.canonical_url = old_document.canonical_url
     and newer.is_current is true
    where old_document.is_current is false
      and task.status in ('open', 'in_progress')
    order by task.created_at, task.id
    for update of task
  loop
    update public.review_tasks as task
    set status = 'dismissed',
        resolved_at = coalesce(task.resolved_at, now()),
        resolved_by = 'system:collector-latest-version',
        updated_at = now()
    where task.id = stale_task.task_id;

    insert into public.review_events (
      raw_document_id, candidate_id, review_task_id, actor, action, reason, details
    ) values (
      stale_task.raw_document_id,
      stale_task.candidate_id,
      stale_task.task_id,
      'system:collector-latest-version',
      'superseded',
      'A newer raw document version is current; the older task remains in history.',
      jsonb_build_object(
        'superseded_by_raw_document_id', stale_task.current_raw_document_id,
        'previous_task_status', stale_task.previous_status,
        'original_task_reason', stale_task.task_reason
      )
    );
  end loop;
end;
$$;

create or replace function public.upsert_latest_raw_document(document_payload jsonb)
returns table (outcome text, raw_document_id uuid, content_hash text)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_source_id text := nullif(trim(document_payload ->> 'source_id'), '');
  v_source_url text := nullif(trim(document_payload ->> 'source_url'), '');
  v_canonical_url text := nullif(trim(document_payload ->> 'canonical_url'), '');
  v_content_hash text := lower(nullif(trim(document_payload ->> 'content_hash'), ''));
  v_fetched_at timestamptz := coalesce(nullif(document_payload ->> 'fetched_at', '')::timestamptz, now());
  v_existing_id uuid;
  v_current_id uuid;
  v_outcome text;
  v_task record;
begin
  if coalesce(jsonb_typeof(document_payload), 'null') <> 'object' then
    raise exception 'document_payload must be a JSON object' using errcode = '22023';
  end if;
  if v_source_id is null or v_source_url is null or v_canonical_url is null then
    raise exception 'source_id, source_url, and canonical_url are required' using errcode = '22023';
  end if;
  if v_content_hash is null or v_content_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'content_hash must be a SHA-256 hex digest' using errcode = '22023';
  end if;
  if v_source_url !~ '^https://' or v_canonical_url !~ '^https://' then
    raise exception 'source_url and canonical_url must use HTTPS' using errcode = '22023';
  end if;
  if not exists (
    select 1
    from public.source_registry as source
    where source.source_id = v_source_id
      and source.fetch_enabled is true
      and source.terms_checked_at is not null
      and source.endpoint_url = v_source_url
      and lower(regexp_replace(v_source_url, '^https://([^/:?#]+).*$', '\1')) = any(source.allowed_hosts)
      and lower(regexp_replace(v_canonical_url, '^https://([^/:?#]+).*$', '\1')) = any(source.allowed_hosts)
  ) then
    raise exception 'source is disabled, unconfirmed, or does not match the approved HTTPS endpoint' using errcode = '55000';
  end if;

  -- Serialize collectors for the same source endpoint so the partial unique
  -- index always sees one atomic current-version transition.
  perform pg_advisory_xact_lock(hashtextextended(v_source_id || E'\n' || v_canonical_url, 0));

  select document.id
    into v_existing_id
  from public.raw_documents as document
  where document.source_id = v_source_id
    and document.canonical_url = v_canonical_url
    and document.content_hash = v_content_hash
  for update;

  if v_existing_id is null then
    update public.raw_documents as document
    set is_current = false
    where document.source_id = v_source_id
      and document.canonical_url = v_canonical_url
      and document.is_current is true;

    insert into public.raw_documents (
      source_id, source_url, canonical_url, source_record_id, official_title,
      published_at, published_date, source_updated_at, fetched_at, content_type,
      raw_text, raw_storage_path, content_hash, etag, last_modified,
      processing_status, check_result, error_message, is_current
    ) values (
      v_source_id,
      v_source_url,
      v_canonical_url,
      nullif(document_payload ->> 'source_record_id', ''),
      nullif(document_payload ->> 'official_title', ''),
      nullif(document_payload ->> 'published_at', '')::timestamptz,
      nullif(document_payload ->> 'published_date', '')::date,
      nullif(document_payload ->> 'source_updated_at', '')::timestamptz,
      v_fetched_at,
      nullif(document_payload ->> 'content_type', ''),
      document_payload ->> 'raw_text',
      nullif(document_payload ->> 'raw_storage_path', ''),
      v_content_hash,
      nullif(document_payload ->> 'etag', ''),
      nullif(document_payload ->> 'last_modified', ''),
      'fetched',
      coalesce(document_payload -> 'check_result', '{}'::jsonb),
      nullif(document_payload ->> 'error_message', ''),
      true
    ) returning id into v_current_id;

    v_outcome := 'new_version';
  else
    update public.raw_documents as document
    set is_current = false
    where document.source_id = v_source_id
      and document.canonical_url = v_canonical_url
      and document.is_current is true
      and document.id <> v_existing_id;

    -- Reuse the existing content row. Preserve its processing status and
    -- candidate/review history; only refresh fetch metadata and current flag.
    update public.raw_documents as document
    set source_url = v_source_url,
        source_record_id = nullif(document_payload ->> 'source_record_id', ''),
        official_title = nullif(document_payload ->> 'official_title', ''),
        published_at = nullif(document_payload ->> 'published_at', '')::timestamptz,
        published_date = nullif(document_payload ->> 'published_date', '')::date,
        source_updated_at = nullif(document_payload ->> 'source_updated_at', '')::timestamptz,
        fetched_at = v_fetched_at,
        content_type = nullif(document_payload ->> 'content_type', ''),
        raw_text = document_payload ->> 'raw_text',
        raw_storage_path = nullif(document_payload ->> 'raw_storage_path', ''),
        etag = nullif(document_payload ->> 'etag', ''),
        last_modified = nullif(document_payload ->> 'last_modified', ''),
        check_result = coalesce(document_payload -> 'check_result', '{}'::jsonb),
        error_message = nullif(document_payload ->> 'error_message', ''),
        is_current = true
    where document.id = v_existing_id;

    v_current_id := v_existing_id;
    v_outcome := 'same_content';
  end if;

  -- Mark all pending work on superseded versions as dismissed and retain a
  -- machine-readable event that names the replacement raw row.
  for v_task in
    select
      task.id as task_id,
      task.raw_document_id,
      task.candidate_id,
      task.reason as task_reason,
      task.status as previous_status
    from public.review_tasks as task
    join public.raw_documents as old_document
      on old_document.id = task.raw_document_id
    where old_document.source_id = v_source_id
      and old_document.canonical_url = v_canonical_url
      and old_document.id <> v_current_id
      and old_document.is_current is false
      and task.status in ('open', 'in_progress')
    order by task.created_at, task.id
    for update of task
  loop
    update public.review_tasks as task
    set status = 'dismissed',
        resolved_at = coalesce(task.resolved_at, now()),
        resolved_by = 'system:collector-latest-version',
        updated_at = now()
    where task.id = v_task.task_id;

    insert into public.review_events (
      raw_document_id, candidate_id, review_task_id, actor, action, reason, details
    ) values (
      v_task.raw_document_id,
      v_task.candidate_id,
      v_task.task_id,
      'system:collector-latest-version',
      'superseded',
      'A newer raw document version is current; the older task remains in history.',
      jsonb_build_object(
        'superseded_by_raw_document_id', v_current_id,
        'previous_task_status', v_task.previous_status,
        'original_task_reason', v_task.task_reason
      )
    );
  end loop;

  return query select v_outcome, v_current_id, v_content_hash;
end;
$$;

revoke all on function public.upsert_latest_raw_document(jsonb) from public, anon, authenticated;
grant execute on function public.upsert_latest_raw_document(jsonb) to service_role;

comment on function public.upsert_latest_raw_document(jsonb) is
  'Collector-only atomic upsert for the latest raw content per source endpoint. Reuses same-hash rows, retains older versions, and supersedes open tasks with audit events.';

commit;
