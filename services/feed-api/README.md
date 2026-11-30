# 個人化首頁 Feed API

這是獨立部署的 Cloudflare Worker，不會改動根目錄網站的部署設定。它只讀 Supabase 中經核對、帶有官方來源的 `news_items`，依登入者的 `user_preferences` 和 `docs/ranking-rules.md` 產生首頁排序。

## 路由

- `GET /health`：檢查 Worker 是否有回應，不需登入。
- `GET /feed?view=for-you|following|latest&search=關鍵字`：讀取已登入者的偏好和已核對資料，回傳 `{view, items:[{item, score, reasons}]}`。
- `GET /preferences`：讀取目前登入者偏好；尚未建立偏好時回傳預設標籤。
- `PUT /preferences`：儲存 `{"topicTags":[...],"audienceTags":[...]}`。只接受資料契約中的受控標籤，並由 Supabase RLS 再次檢查 `user_id` 所有權。

所有資料路由都要求 Supabase 使用者 access token。Worker 以 Supabase publishable key（或舊版 anon key，環境變數名仍為 `SUPABASE_ANON_KEY`）和同一個使用者 token 呼叫 Supabase；不使用 Secret/service-role key，也不把候選、原始資料或待核內容傳給前端。Feed 仍會在 Worker 再檢查 HTTPS 來源和引用依據。

## 排序

`src/ranking.js` 照 `docs/ranking-rules.md` 計分：議題 +40、身分 +30、近 7 日 +20、8–30 日 +10，已核對的重要資料 +10；同分依有效日期和 `id` 排序，前五則套用主題分散。受控身分標籤為「租屋族、學生、勞工」；尚未設定偏好時，預設議題為「租屋權益、學生打工、消費者保護」，身分為「租屋族、學生」。Feed API 執行排名的時間是首頁呼叫 `/feed` 時，不是爬蟲抓取時。

## 本機開發與部署

在專案根目錄執行：

```powershell
Copy-Item services/feed-api/.dev.vars.example services/feed-api/.dev.vars
npx wrangler dev --config services/feed-api/wrangler.jsonc
```

先在 `services/feed-api/.dev.vars` 填入 Supabase project URL、publishable key（或舊版 anon key）和本機網站來源。`.dev.vars` 已列入 `.gitignore`。

設定 Worker secrets／變數：

```powershell
npx wrangler secret put SUPABASE_URL --config services/feed-api/wrangler.jsonc
npx wrangler secret put SUPABASE_ANON_KEY --config services/feed-api/wrangler.jsonc
npx wrangler secret put ALLOWED_ORIGINS --config services/feed-api/wrangler.jsonc
```

`ALLOWED_ORIGINS` 是逗號分隔的網站完整來源，例如 `https://law-tec.yang20041211.workers.dev`。`SUPABASE_ANON_KEY` 可填 Dashboard 的 publishable key（`sb_publishable_...`）或舊版 anon key。部署前必須先套用 `supabase/migrations/`、啟用 Supabase Auth，並為前端配置 project URL、publishable key 和此 API 的 URL。不要把 Secret/service-role key 放入這個 Worker、前端或 Git。

## 目前狀態與限制

此 Worker 已部署並連線 Supabase；網站原型可透過 Supabase Auth 登入後呼叫 Feed。沒有有效 access token 時，`/feed` 會拒絕要求。正式資料庫目前沒有已核對的 `news_items`，所以 Feed 回傳空清單。此 Worker 不發送 LINE、瀏覽器或 Email 推播；LINE 串接另有尚未部署的 mock 範例，並未接到這個 Worker。
