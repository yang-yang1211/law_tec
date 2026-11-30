begin;

create or replace function public.prune_superseded_raw_documents(
  p_source_id text,
  p_canonical_url text
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_current_id uuid;
  v_old record;
  v_candidate jsonb;
  v_tasks jsonb;
  v_pruned integer := 0;
begin
  if p_source_id not in ('moj_rental_deposit', 'moj_labor_work_hours') then
    return 0;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_source_id || E'\n' || p_canonical_url, 0));

  select document.id
    into v_current_id
  from public.raw_documents as document
  where document.source_id = p_source_id
    and document.canonical_url = p_canonical_url
    and document.is_current is true
  for update;

  if v_current_id is null then
    return 0;
  end if;

  for v_old in
    select document.*
    from public.raw_documents as document
    where document.source_id = p_source_id
      and document.canonical_url = p_canonical_url
      and document.is_current is false
      and document.raw_storage_path is null
      and document.id <> v_current_id
    order by document.fetched_at desc, document.id
    for update
  loop
    -- Never delete source material cited by a published item or a published
    -- candidate, even if a collector endpoint later changes its content.
    if exists (
      select 1 from public.news_items as item where item.raw_document_id = v_old.id
    ) or exists (
      select 1 from public.news_candidates as candidate
      where candidate.raw_document_id = v_old.id
        and candidate.candidate_status = 'published'
    ) then
      continue;
    end if;

    select to_jsonb(candidate)
      into v_candidate
    from public.news_candidates as candidate
    where candidate.raw_document_id = v_old.id;

    select coalesce(jsonb_agg(to_jsonb(task) order by task.created_at, task.id), '[]'::jsonb)
      into v_tasks
    from public.review_tasks as task
    where task.raw_document_id = v_old.id;

    insert into public.review_events (
      raw_document_id, candidate_id, review_task_id, actor, action, reason, details
    ) values (
      v_old.id,
      nullif(v_candidate ->> 'id', '')::uuid,
      null,
      'system:collector-latest-version',
      'raw_version_pruned',
      'A non-current, unpublished raw version was removed after article-text deduplication.',
      jsonb_build_object(
        'deleted_raw_document_id', v_old.id,
        'kept_current_raw_document_id', v_current_id,
        'source_id', v_old.source_id,
        'source_url', v_old.source_url,
        'content_hash', v_old.content_hash,
        'fetched_at', v_old.fetched_at,
        'processing_status', v_old.processing_status,
        'candidate_snapshot', coalesce(v_candidate, 'null'::jsonb),
        'review_task_snapshots', v_tasks,
        'raw_text_retained', false
      )
    );

    -- Candidate and task rows cascade with the obsolete raw row. Their
    -- review state is preserved in the event snapshot above; the current row
    -- is queued for a fresh classification if it has not been published.
    delete from public.raw_documents as document
    where document.id = v_old.id;
    v_pruned := v_pruned + 1;
  end loop;

  if v_pruned > 0
    and not exists (
      select 1 from public.news_items as item where item.raw_document_id = v_current_id
    )
    and not exists (
      select 1 from public.news_candidates as candidate where candidate.raw_document_id = v_current_id
    )
  then
    update public.raw_documents as document
    set processing_status = 'fetched',
        check_result = coalesce(document.check_result, '{}'::jsonb)
          || jsonb_build_object('queued_after_raw_deduplication', true)
    where document.id = v_current_id;
  end if;

  return v_pruned;
end;
$$;

revoke all on function public.prune_superseded_raw_documents(text, text) from public, anon, authenticated;
grant execute on function public.prune_superseded_raw_documents(text, text) to service_role;

comment on function public.prune_superseded_raw_documents(text, text) is
  'Prunes superseded, unpublished HTML versions for the two law article endpoints after the collector has saved the current normalized-article fingerprint. Audit metadata is retained in review_events; source material referenced by published news is preserved.';

do $$
declare
  current_endpoint record;
begin
  for current_endpoint in
    select distinct source_id, canonical_url
    from public.raw_documents
    where is_current is true
      and source_id in ('moj_rental_deposit', 'moj_labor_work_hours')
  loop
    perform public.prune_superseded_raw_documents(current_endpoint.source_id, current_endpoint.canonical_url);
  end loop;
end;
$$;

commit;
