create or replace function public.search_news_article(document_title text, article_number integer)
returns table (news_item_id text, source_url text, content text, citation_locator text)
language sql
stable
security definer
set search_path = pg_catalog, public, extensions
as $$
  select n.id, n.source_url, c.content,
    coalesce(nullif(trim(c.citation_locator), ''), nullif(trim(n.citation_locator), ''))
  from public.news_items as n
  join public.news_chunks as c on c.news_item_id = n.id
  where article_number between 1 and 9999
    and n.verification_status = 'verified'
    and n.source_url like 'https://%'
    and regexp_replace(coalesce(nullif(n.source ->> 'documentTitle', ''), n.title), '\s+', '', 'g') = document_title
    and regexp_replace(coalesce(nullif(trim(c.citation_locator), ''), n.citation_locator), '\s+', '', 'g')
      ~ ('第' || article_number || '條(?!之|[-－])')
  order by n.id, c.chunk_index
  limit 50;
$$;

revoke all on function public.search_news_article(text, integer) from public, anon;
grant execute on function public.search_news_article(text, integer) to authenticated, service_role;
