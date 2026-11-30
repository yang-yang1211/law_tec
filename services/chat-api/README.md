# 法訊雷達聊天 API

這個 Cloudflare Worker 檢索 Supabase 中已核對的官方資料。命中後以經複核的白話摘要或原文回答，並附文件名稱、條文定位、日期與法律狀態。證據不足時回傳 `insufficient_evidence`。

## 執行流程

1. `/chat` 要求 `Authorization: Bearer <Supabase access token>`，並向 Supabase Auth 驗證登入狀態。
2. 條號問題使用 `search_news_article` 精確查找。其他中文問題展開成可檢索的議題用語，再呼叫 `search_news_text`。
3. 若設定 embedding 模型和推論服務，再呼叫 embedding 端點，並以 `match_news_chunks` 執行向量檢索；RPC 的預設相似度門檻為 `0.75`。
4. 讀回已核對項目和來源欄位，檢查引文、條文定位、法案階段及公布與施行狀態。資料不足、狀態衝突或者問題要求判斷個案時拒答。
5. 如有推論服務，模型可按題目選擇一段經複核的摘要或對應原文。輸出須逐字符合已核對內容，否則沿用經複核的摘要。施行日與狀態直接讀取來源欄位。

條號查詢會把阿拉伯數字或中文數字轉成 `search_news_article` 的精確查詢。2026-11-30 已在正式 Supabase 套用該 RPC，並以 24 項自動化測試驗證 Worker 的條號路由；正式資料庫目前沒有已核對文章，因此尚無真實資料命中驗收。

## 設定

1. 複製 `.dev.vars.example` 為 `.dev.vars`，填入 Supabase URL、公開 publishable key（或舊版 anon key）和正式網站來源網址。不要放入 Secret/service role key。
2. 在此資料夾執行 `npx wrangler dev`。根目錄網站的部署設定不受影響。
3. 新環境部署前套用 `20261130000300_citable_article_lookup.sql`。正式專案已套用。在 Worker secrets 設定 `SUPABASE_URL`、`SUPABASE_ANON_KEY`，以 Worker vars 設定 `ALLOWED_ORIGINS`。只有確定有安全、可由 Worker 連線的模型服務時，才設定 `INFERENCE_SERVICE_URL`、`INFERENCE_SERVICE_TOKEN`、`OLLAMA_MODEL`。

## 本機模型限制

`http://127.0.0.1:11434` 只代表執行 `wrangler dev` 的那台電腦。部署到 Cloudflare 後，Worker 的 `127.0.0.1` 不會指向你的電腦。正式環境若要用本機模型，必須先提供受驗證且可連線的私有推論服務；不要直接把 Ollama 連接埠公開到網際網路。未設定此服務時，API 仍可用資料庫摘錄回答，但不會生成答案。

## 回應格式

找不到資料：

```json
{"status":"insufficient_evidence","reason":"insufficient_evidence","noData":true,"answer":"資料庫中查無足夠的已核對資料，無法回答這個問題。","sources":[]}
```

找到足夠資料時回傳 `status: "answered"`、`noData: false`、`answer`、`billStage`、`legalEffect` 和 `sources`。每筆引用含 `newsItemId`、`title`、`sourceUrl`、`citationLocator`、`excerpt`、`publishedAt`、`updatedAt`、`effectiveDate`、`billStage` 和 `legalEffect`。`references` 與 `sources` 使用同一份引用資料。
