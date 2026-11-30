-- Enable one officially published rental-housing law compilation after
-- confirming its exact CSV endpoint, annual update frequency, and open-data
-- license. The collector stores the CSV index as raw source material only.
insert into public.source_registry (
  source_id,
  organization,
  base_url,
  allowed_hosts,
  endpoint_url,
  fetch_strategy,
  source_tier,
  topic_tags,
  fetch_enabled,
  terms_checked_at,
  terms_notes
) values (
  'moi_rental_law',
  '內政部地政司（政府資料開放平臺）',
  'https://data.gov.tw/dataset/178763',
  array['opdadm.moi.gov.tw'],
  'https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/E5A38C6D-C598-4CAE-B707-BDE7FB2AE8A9/resource/1D4253B1-2159-42ED-BCED-0CC4705C91CB/download',
  'registered_endpoint',
  'A',
  array['租屋權益'],
  true,
  now(),
  '政府資料開放平臺資料集 178763；頁面標示政府資料開放授權條款第 1 版、每年更新。Collector 僅保存 CSV 索引原始內容；需標示提供機關並遵守開放授權。核對日期：2026-11-30。'
)
on conflict (source_id) do update set
  organization = excluded.organization,
  base_url = excluded.base_url,
  allowed_hosts = excluded.allowed_hosts,
  endpoint_url = excluded.endpoint_url,
  fetch_strategy = excluded.fetch_strategy,
  source_tier = excluded.source_tier,
  topic_tags = excluded.topic_tags,
  fetch_enabled = excluded.fetch_enabled,
  terms_checked_at = excluded.terms_checked_at,
  terms_notes = excluded.terms_notes,
  updated_at = now();
