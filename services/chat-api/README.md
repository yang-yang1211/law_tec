# 法訊雷達聊天 API

這個獨立 Cloudflare Worker 只會檢索 Supabase 中**已核對且有來源依據**的內容。沒有符合條件的資料時，固定回傳「資料庫中查無相關資料」，並且不呼叫模型。找到資料但沒有可連線的推論服務時，直接回傳資料庫摘錄。

## 執行流程

1. `/chat` 要求 `Authorization: Bearer <Supabase access token>`，並向 Supabase Auth 驗證登入狀態。
2. 先呼叫 `search_news_text` 全文／關鍵字檢索 RPC。
3. 若設定 embedding 模型和推論服務，再呼叫 embedding 端點，並以 `match_news_chunks` 執行向量檢索；RPC 的預設相似度門檻為 `0.75`。
4. 合併結果時再次檢查來源網址為 HTTPS；零結果時直接拒答，不呼叫聊天模型。
5. 有結果時，若聊天模型未設定或回傳無效引用，就退回原始摘錄。模型提示只帶入檢索結果；回傳的來源 ID 也會限制在實際命中的項目中。

## 設定

1. 複製 `.dev.vars.example` 為 `.dev.vars`，填入 Supabase URL、公開 publishable key（或舊版 anon key）和正式網站來源網址。不要放入 Secret/service role key。
2. 在此資料夾執行 `npx wrangler dev`。根目錄網站的部署設定不受影響。
3. 部署前在 Worker secrets 設定 `SUPABASE_URL`、`SUPABASE_ANON_KEY`；以 Worker vars 設定 `ALLOWED_ORIGINS`。只有確定有安全、可由 Worker 連線的模型服務時，才設定 `INFERENCE_SERVICE_URL`、`INFERENCE_SERVICE_TOKEN`、`OLLAMA_MODEL`。

## 本機模型限制

`http://127.0.0.1:11434` 只代表執行 `wrangler dev` 的那台電腦。部署到 Cloudflare 後，Worker 的 `127.0.0.1` 不會指向你的電腦。正式環境若要用本機模型，必須先提供受驗證且可連線的私有推論服務；不要直接把 Ollama 連接埠公開到網際網路。未設定此服務時，API 仍可用資料庫摘錄回答，但不會生成答案。

## 回應格式

找不到資料：

```json
{"noData":true,"answer":"資料庫中查無相關資料","sources":[]}
```

找到資料時回傳 `noData: false`、`answer` 和 `sources`；每筆來源有 `newsItemId`、`title`、`sourceUrl`、`citationLocator`、`excerpt` 和 `similarity`。若未設定聊天模型，`answer` 由資料庫摘錄組成，不會補入資料庫外的法律資訊。
