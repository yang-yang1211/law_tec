# 本機資料分類與摘要處理器

工具從 Supabase 讀取 `raw_documents.processing_status = fetched` 且 `is_current = true` 的最新原始資料，完成來源與範圍規則檢查後，呼叫本機 Ollama 產生分類、逐字引文、30 字內摘要與 8–28 字短標題。未發布舊 raw 會由 Collector retention RPC 移除，相關候選／待辦快照保存於 `review_events`；正式文章引用的 raw 保留。草稿存入 `news_candidates`，由人工複核後發布。

## 執行方式

批次模式需要 Node.js 18 以上、本機 Ollama 和已套用 `supabase/migrations` 的 Supabase 專案。首選 `qwen3:1.7b`：本機預覽曾產生可通過格式與逐字引文檢查的草稿，但信心分數為 0.80、低於 0.85 門檻，仍須人工複核。`qwen3:4b` 可作比較；一次預覽沒有提供可核對的引文，因此也正確留在待複核。這些是少量樣本結果，不能代表模型已通過正式品質驗收。

1. 複製 `.env.example` 為 `.env`，填入 Supabase URL 和 server-side Secret key（`sb_secret_...`）。若只提供舊版 `service_role` JWT，也可填入 `SUPABASE_SERVICE_ROLE_KEY`。
2. 先保留範例的 `OLLAMA_MODEL=qwen3:1.7b`；需要比較時再改成 `qwen3:4b`。模型必須已在本機 Ollama 中可用。
3. 執行：

```powershell
node services/local-processor/processor.mjs
```

要在不寫入資料庫的情況下預覽已核對 fixture：

```powershell
node services/local-processor/processor.mjs --preview law-tw-land-act-art-099-deposit-cap
```

要預覽 Supabase 中單筆原始資料並測試其來源檢查、HTML 擷取與 Ollama 草稿，也可執行 `node services/local-processor/processor.mjs --preview-raw <raw_document_uuid>`。此模式只讀資料庫與呼叫本機模型，不會建立候選、變更狀態或寄通知。可在 PowerShell 當次覆寫 `OLLAMA_MODEL` 比較模型；不必改 `.env`。

每次最多處理 `PROCESS_LIMIT` 筆資料；預設 10 筆。再執行一次可接著處理下一批。

## 本機樣本預覽

`--preview` 直接將共用 fixture 的一筆已核對引文交給本機模型，用相同規則驗證並印出結果。預覽無需設定 Supabase。

```powershell
$env:OLLAMA_MODEL='qwen3:1.7b'
$env:OLLAMA_NUM_CTX='1024'
$env:OLLAMA_NUM_BATCH='32'
node services/local-processor/processor.mjs --preview law-tw-land-act-art-099-deposit-cap
```

## 自動檢查與人工複核

- 來源網址必須是 HTTPS，主機名稱須同時符合 `ALLOWED_SOURCE_HOSTS` 和 `source_registry.allowed_hosts`；來源還必須已啟用、設定精確相同的 `endpoint_url`，並有 `terms_checked_at`。任一設定未完成都會標為 `needs_review`，不會呼叫本機模型。
- 只對法務部全國法規資料庫的單條文 HTML 使用嚴格抽取：依來源識別的條號擷取正文，要求頁面有明確條文區段與頁尾邊界，並排除導覽；其他 HTML 或無法定位的頁面直接進 `needs_review`，不把整頁 HTML 傳給模型。
- 原始內容需可讀、格式可處理，並命中租屋、學生打工或勞工權益範圍詞彙。
- 公布日期只沿用 Collector 從來源明確標示的日期；HTTP `Last-Modified` 或來源明確的修正／更新日期另存為來源更新時間。抓取時間不會代替公布時間。
- 以原始 `content_hash`（沒有時用文字計算 SHA-256）檢查重複。
- 模型輸出必須符合受控標籤、合法資料類型、來源逐字依據和摘要長度限制。`audienceTags` 目前包含租屋族、學生、勞工；分類器只會依命中的租屋、學生打工、勞動保障議題提供相應身分標籤。
- 信心不足、引文無法逐字回查、摘要或短標題字數超限，以及草稿遺漏原文限制時，會進 `needs_review`。
- 通過分類檢查的候選狀態是 `classified`，仍需人工核對並由有權限的流程發布。
- 不合格資料與需要人工複核的資料都會新增 `review_tasks`；可選擇用 Resend 寄 Email。只有 `REVIEW_EMAIL_TO`、`REVIEW_EMAIL_FROM`、`RESEND_API_KEY` 三項都已設定時才會呼叫 Resend，缺任一項就只記錄 no-op 日誌。此適配器尚未實際寄出任何通知。
- 不會傳送 LINE 訊息。

## 安全界線

- `.env` 不可提交到 Git；service role key 只供本機伺服器端腳本使用。
- 模型呼叫只連到 `OLLAMA_BASE_URL`；沒有雲端模型 fallback。
- Email 憑證和收件人預設留白；不要把 `.env` 或 Resend API key 提交到 Git。
- 網址主機檢查是第二道防線；來源仍需先存在核准的來源清單中，且抓取方式與使用條款要先確認。
- 原始文件太長時會交人工複核，不會只截斷部分法規文字後自動產生可發布摘要。

## Supabase 欄位介面

讀取 `raw_documents`：`id, source_id, source_url, official_title, raw_text, content_type, content_hash, fetched_at, processing_status`。

寫入 `news_candidates`：`raw_document_id, candidate_status, source_check, suggested_record_type, suggested_topic_tags, suggested_audience_tags, summary_draft, headline_draft, evidence_quote, confidence, review_reason, model_name, processed_at`。

更新原始資料的 `processing_status`；通過的候選、來源檢查未通過的候選和分類待核資料都會建立 `review_tasks`，欄位為 `raw_document_id, candidate_id, reason, status=open`。資料表定義由 `supabase/migrations/` 管理。
