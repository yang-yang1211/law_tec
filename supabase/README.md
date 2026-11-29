# Supabase 資料庫

這個目錄保存法訊雷達的資料庫 migration。migration 尚未套用到任何 Supabase 專案。

## 套用前

1. 確認 Supabase 專案已建立，並先檢視 `migrations/20261129000100_law_radar_core.sql`。
2. 此 migration 會啟用 `pgvector` 的 `vector` extension。
3. 官方來源已先登錄，但 `fetch_enabled` 全部預設為 `false`。確認實際 API／RSS／頁面、使用條件及頻率後，才逐筆啟用。
4. 尚未選定本機 Embedding 模型，因此 `news_chunks.embedding` 暫不固定維度，也未建立向量索引；模型確定後再建立相同維度的 HNSW 索引。

## 資料流

- `source_registry`：核准來源與允許主機；不等於已啟用收集。
- `raw_documents`：原始抓取內容和來源證據，僅伺服器端可讀寫。
- `news_candidates`：自動檢查／AI 分類草稿與複核狀態，僅伺服器端可讀寫。
- `review_tasks`、`review_events`：維護者待辦和審查紀錄，不公開給瀏覽器。
- `news_items`：人工核對後的正式資料；摘要限制 30 字。瀏覽器只能讀取有 HTTPS 來源的 `verified` 記錄。
- `news_chunks`：正式資料的引用片段與向量，供 `match_news_chunks` 檢索。
- `user_preferences`：使用者自己的議題／身分標籤；RLS 限制只能讀寫自己的資料。

`match_news_chunks` 的相似度定義為 `1 - cosine_distance`，預設門檻 `0.75`。這是起始值，需用中文租屋／學生／勞工問句校準。檢索端必須把沒有結果當成「查無相關資料」，不可改成呼叫 LLM 補答。

沒有 embedding 時可先呼叫 `search_news_text`：它使用 PostgreSQL `simple` 全文索引，並用片語子字串比對補足未分詞的中文查詢。此函式同樣只回傳有來源且已核對的文章片段。`raw_documents.raw_storage_path` 可選填 Supabase private Storage 中原始 PDF 的路徑；原始檔不可放入公開 bucket。

人工複核 CLI 透過 `publish_reviewed_candidate` RPC 原子發布：它會鎖定候選與原始文件，要求候選通過來源檢查、來源目前已啟用且條款確認完成、登錄端點和抓取網址完全相同，再檢查摘要不超過 30 字和引用欄位完整，最後寫入正式文章／片段、解決待辦並留審查紀錄。此 RPC 只授權 `service_role` 呼叫。`chunks_payload` 可傳入片段陣列；若沒有片段，必須提供 `item_payload.sourceExcerpt` 作為單一片段。

## 憑證

`service_role` 只能放在伺服器端 Secret，不可放進網頁程式、Git 或公開紀錄。前端只可使用受 RLS 保護的使用者登入憑證。這個 migration 不包含任何 API 金鑰。
