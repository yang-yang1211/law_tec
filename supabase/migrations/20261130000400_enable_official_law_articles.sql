-- Enable two narrowly scoped, individually reviewed official law pages.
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
) values
  (
    'moj_rental_deposit',
    '法務部全國法規資料庫（內政部主管法規）',
    'https://data.gov.tw/dataset/18289',
    array['law.moj.gov.tw'],
    'https://law.moj.gov.tw/LawClass/LawSingle.aspx?flno=7&pcode=D0060125',
    'registered_endpoint',
    'A',
    array['租屋權益'],
    true,
    now(),
    '政府資料開放平臺資料集 18289 提供全國法規資料檔、每月更新並採政府資料開放授權條款第 1 版；法務部網站另要求註明出處。僅抓取租賃住宅市場發展及管理條例第 7 條單條文頁。核對日期：2026-11-30。'
  ),
  (
    'moj_labor_work_hours',
    '法務部全國法規資料庫（勞動部主管法規）',
    'https://data.gov.tw/dataset/18289',
    array['law.moj.gov.tw'],
    'https://law.moj.gov.tw/LawClass/LawSingle.aspx?flno=30&pcode=N0030001',
    'registered_endpoint',
    'A',
    array['學生打工', '勞動保障'],
    true,
    now(),
    '政府資料開放平臺資料集 18289 提供全國法規資料檔、每月更新並採政府資料開放授權條款第 1 版；法務部網站另要求註明出處。僅抓取勞動基準法第 30 條單條文頁，適用於勞工工時資訊，學生身分標籤仍須人工確認。核對日期：2026-11-30。'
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
