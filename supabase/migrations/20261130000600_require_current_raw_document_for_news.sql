begin;

create or replace function public.require_current_raw_document_for_news_item()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.raw_document_id is null then
    return new;
  end if;

  if not exists (
    select 1
    from public.raw_documents as document
    where document.id = new.raw_document_id
      and document.is_current is true
  ) then
    raise exception 'news_items may only reference a current raw document version'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke all on function public.require_current_raw_document_for_news_item() from public, anon, authenticated;
grant execute on function public.require_current_raw_document_for_news_item() to service_role;

drop trigger if exists news_items_require_current_raw_document on public.news_items;
create trigger news_items_require_current_raw_document
  before insert or update of raw_document_id on public.news_items
  for each row
  execute function public.require_current_raw_document_for_news_item();

comment on function public.require_current_raw_document_for_news_item() is
  'Rejects news item inserts or raw_document_id updates that reference a historical raw version.';

commit;
