# 法訊雷達原始資料收集 Worker

這是和網站 Worker 分開部署的 Cloudflare Worker。它只負責取得核准來源的原始回應、保存來源資訊與抓取時間，然後寫進 Supabase `raw_documents`。它不會分類、摘要或核准法訊。

## 目前來源狀態

`src/sources.js` 登錄了法務部、行政院公報、立法院開放資料、國土管理署、不動產資訊平台、勞動部和財政部。**目前全部停用**：只有官方目錄或首頁，尚未逐一確認可排程讀取的 API／RSS／文件端點、使用條款和更新頻率。Cron 因此只會記錄 `skipped`，不會抓取網站。確認並審核某來源後，才在來源登錄檔補上精確端點及 allowedHosts，並啟用它；不可把任意使用者網址當成抓取目標。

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

排程設為每天 01:00 UTC（台灣時間 09:00）。要手動執行，對 `/collect` 發送帶有 `Authorization: Bearer <INGEST_CRON_TOKEN>` 的 POST JSON；可帶 `{"sourceIds":["moj_law"]}`，不能傳入 URL。`GET /health` 僅回報服務狀態。

## 寫入與防護

- 只接受 HTTPS，主機必須與來源登錄的完整 hostname 相符；每次重新導向都重新檢查 hostname，最多四次。
- 目前上限為每個回應 4 MiB。HTML／JSON／XML／純文字原樣解碼存 `raw_text`；PDF 原始位元組存私有 Storage。
- 每筆記錄保存 `source_url`、最終 `canonical_url`、`fetched_at`、HTTP ETag／Last-Modified、內容類型和 SHA-256。`published_at`、`published_date` 在尚未由官方資料欄位確認前保持 `null`；不把抓取時間偽裝成公布時間。
- HTTP 304 不新增資料。其他重複內容以 `(source_id, canonical_url, content_hash)` upsert；Supabase migration 需要對這三欄建立 unique constraint。
- 金鑰只由 Worker secrets 讀取，不寫入程式碼或回傳給瀏覽器。原始內容不輸出到 Worker logs。

## 限制

目前沒有啟用來源，也沒有任何部署或 Supabase 連線設定。這是原始資料收集器骨架；各來源的端點和格式核實後，仍需為它們加入明確 adapter，才能定期發現新資料。後續審查、分類、30 字摘要與人工通知由獨立處理流程負責。
