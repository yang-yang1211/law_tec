# 法訊雷達原始資料收集 Worker

這是和網站 Worker 分開部署的 Cloudflare Worker。它只負責取得核准來源的原始回應、保存來源資訊與抓取時間，然後寫進 Supabase `raw_documents`。它不會分類、摘要或核准法訊。

## 目前來源狀態

`src/sources.js` 登錄了法務部、行政院公報、立法院開放資料、內政部、勞動部和財政部。目前啟用三個精確端點：內政部租賃法令彙編 CSV 索引、法務部全國法規資料庫的租賃住宅市場發展及管理條例第 7 條、勞動基準法第 30 條。兩個法規頁面使用全國法規資料庫單條文網址；法務部網站採政府資料開放授權條款第 1 版，使用時需標示來源。其他來源仍停用，須先核對精確 API／RSS／檔案端點、授權條件和更新頻率；不可把任意使用者網址當成抓取目標。

## 設定

在此資料夾安裝 Wrangler 後，先登入 Cloudflare。若要本機測試，先複製 `.dev.vars.example` 為 `.dev.vars` 並填入 Supabase URL、Secret key 和本機測試用隨機 token；部署時則設定 Worker secrets：

```powershell
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SECRET_KEY
npx wrangler secret put INGEST_CRON_TOKEN
```

`SUPABASE_SECRET_KEY` 請使用 Supabase Dashboard 的 Secret key（`sb_secret_...`）；程式只把它放在 `apikey` header。若專案仍使用舊版 JWT `service_role` key，可改設 `SUPABASE_SERVICE_ROLE_KEY`。任何一種都只能放在 Worker secret，不能放進前端或 Git。

本機 `.dev.vars` 由 Wrangler 載入，範本中的空欄位必須自行填妥；不要將實際 `.dev.vars` 提交到 Git。

若來源需要保存 PDF 原檔，另建立**私有** Supabase Storage bucket，並在 Worker 的 `RAW_STORAGE_BUCKET` 設定 bucket 名稱。沒有設定 bucket 時，PDF 不會轉成文字或寫入資料表，會記錄明確錯誤。

## 執行方式

```powershell
npx wrangler dev
npx wrangler deploy
```

目前已停用 Cloudflare Cron（2026-11-30）；未重新啟用前不會自動排程。要手動執行，對 `/collect` 發送帶有 `Authorization: Bearer <INGEST_CRON_TOKEN>` 的 POST JSON；可帶 `{"sourceIds":["moj_rental_deposit","moj_labor_work_hours"]}`，不能傳入 URL。`GET /health` 僅回報服務狀態。

## 寫入與防護

- 只接受 HTTPS，主機必須與來源登錄的完整 hostname 相符；每次重新導向都重新檢查 hostname，最多四次。
- 目前上限為每個回應 4 MiB。HTML／JSON／XML／純文字原樣解碼存 `raw_text`；PDF 原始位元組存私有 Storage。
- 每筆記錄保存 `source_url`、最終 `canonical_url`、`fetched_at`、HTTP ETag／Last-Modified、內容類型和 SHA-256。CSV 等來源以原始位元組計算 `content_hash`。兩個法務部單條文頁以嚴格擷取出的條文正文、來源條號和法規標題計算去重 hash，忽略整頁導覽、頁面時間和動態 HTML；完整原始 HTML 仍存入 `raw_text`，原始位元組 hash 另記在 `check_result.raw_bytes_sha256`。擷取失敗時回退至原始位元組 hash。設定檔可提供已核對的法規標題與條號；只在原文出現明確「公布日期／發布日期」時填 `published_at`，只有 HTTP Last-Modified 或原文明確修正／更新日期時填 `source_updated_at`。不把抓取時間偽裝成公布時間。
- HTTP 304 不新增資料。每個 `source_id + canonical_url` 只保留一筆 `is_current=true` 的最新原始資料；相同條文正文 hash 沿用同一列並更新原始 HTML 與抓取資訊，新條文正文才建立 current 版本。Collector 隨後呼叫僅限 `service_role` 的 retention RPC，移除未發布且未被正式文章引用的舊原始列，將候選與待辦快照寫進 `review_events`；被已發布文章引用的來源原文則保留。兩個 RPC 均以資料庫鎖保護。
- 金鑰只由 Worker secrets 讀取，不寫入程式碼或回傳給瀏覽器。原始內容不輸出到 Worker logs。

## 限制

Worker 已部署並連線 Supabase；目前 Cron 暫停，收集由維護者手動觸發。`moi_rental_law` CSV 是法令彙編索引，包含年度、名稱、格式和下載網址；Collector 只保存原始內容，沒有官方文件標題的索引列會被本機處理器送人工複核。法務部兩個單條文頁面保存原始 HTML 和登錄的正式標題。每個來源端點只有最新版本會進入本機分類流程；更新版會使舊版未完成待辦自動標記為 dismissed，並留 `superseded` 審計事件。後續品質檢查、分類、30 字摘要與人工通知由獨立處理流程負責。
