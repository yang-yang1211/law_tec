# 本機資料分類與摘要處理器

這個工具會從 Supabase 讀取 `raw_documents.processing_status = fetched` 的原始資料，先做固定規則檢查，再呼叫本機 Ollama 相容服務產生分類與 30 字內重點草稿。它只會寫入 `news_candidates` 和待人工核對任務；**不會建立正式 `news_items`，也不會把任何資料標成 `verified`。**

## 執行方式

需求：Node.js 18 或更新版本、已啟動的本機 Ollama 相容服務、Supabase 專案與下方資料表。此電腦已有 `qwen3:4b`（約 2.5 GB）和 `qwen3:8b`（約 5.2 GB）；建議先用 `qwen3:4b` 做分類草稿，若想比較較高資源模型且硬體可負擔，再改成 `qwen3:8b`。目前沒有替這兩個模型執行推論或品質測試，選擇仍需依速度和實際摘要品質評估。

1. 複製 `.env.example` 為 `.env`，填入 Supabase URL 和 server-side Secret key（`sb_secret_...`）。若只提供舊版 `service_role` JWT，也可填入 `SUPABASE_SERVICE_ROLE_KEY`。
2. 先保留範例的 `OLLAMA_MODEL=qwen3:4b`；要比較時再改成 `qwen3:8b`。模型必須已在本機 Ollama 中可用。
3. 執行：

```powershell
node services/local-processor/processor.mjs
```

每次最多處理 `PROCESS_LIMIT` 筆資料；預設 10 筆。再執行一次可接著處理下一批。

## 自動檢查與人工複核

- 來源網址必須是 HTTPS，主機名稱須同時符合 `ALLOWED_SOURCE_HOSTS` 和 `source_registry.allowed_hosts`；來源還必須已啟用、設定精確相同的 `endpoint_url`，並有 `terms_checked_at`。任一設定未完成都會標為 `needs_review`，不會呼叫本機模型。
- 原始內容需可讀、格式可處理，並命中租屋、學生打工或勞工權益範圍詞彙。
- 以原始 `content_hash`（沒有時用文字計算 SHA-256）檢查重複。
- 模型輸出必須符合受控標籤、合法資料類型、來源逐字依據和摘要長度限制。
- 信心不足、摘要超過 30 個 Unicode 字元或引文找不到原文，都會進 `needs_review`。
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

寫入 `news_candidates`：`raw_document_id, candidate_status, source_check, suggested_record_type, suggested_topic_tags, suggested_audience_tags, summary_draft, evidence_quote, confidence, review_reason, model_name, processed_at`。

更新原始資料的 `processing_status`；通過的候選、來源檢查未通過的候選和分類待核資料都會建立 `review_tasks`，欄位為 `raw_document_id, candidate_id, reason, status=open`。資料表定義由 `supabase/migrations/` 管理。
