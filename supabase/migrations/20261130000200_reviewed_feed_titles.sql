alter table public.news_candidates add column if not exists headline_draft text;
alter table public.news_items add column if not exists feed_title text
  check (feed_title is null or char_length(trim(feed_title)) between 8 and 28);

-- The existing publish function locks and validates the source and candidate.
-- Adding the reviewed title in the same transaction keeps publication atomic.
create or replace function public.publish_reviewed_candidate_with_headline(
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
  item_id text;
  reviewed_title text := nullif(trim(item_payload ->> 'feedTitle'), '');
begin
  if jsonb_typeof(item_payload -> 'feedTitle') is distinct from 'string'
    or reviewed_title is null or char_length(reviewed_title) not between 8 and 28 then
    raise exception 'feedTitle must contain 8 to 28 characters' using errcode = '22023';
  end if;
  item_id := public.publish_reviewed_candidate(candidate_id, reviewer, item_payload, chunks_payload, review_note);
  update public.news_items set feed_title = reviewed_title where id = item_id;
  return item_id;
end;
$$;

revoke all on function public.publish_reviewed_candidate_with_headline(uuid, text, jsonb, jsonb, text) from public, anon, authenticated;
grant execute on function public.publish_reviewed_candidate_with_headline(uuid, text, jsonb, jsonb, text) to service_role;
