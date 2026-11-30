# 人工複核與發布 CLI

這個工具提供維護者查看候選資料、檢查原始文件，並在**明確人工決定發布**後，透過單一 Supabase RPC 寫入正式資料。分類器本身沒有呼叫此 CLI 的功能，也不能把資料自動標成 `verified`。只有 `raw_documents.is_current = true` 的最新版本可以發布；未發布的舊 raw 由 Collector 清除，候選／待辦狀態快照留在 `review_events`；已發布文章引用的 raw 會保留。

## 設定

需求：Node.js 18 或更新版本、已套用 `supabase/migrations/`，以及有權限管理員的 Supabase 專案。

1. 將 `.env.example` 複製成 `.env`。
2. 填入 `SUPABASE_URL` 和 server-side Secret key `SUPABASE_SECRET_KEY`（`sb_secret_...`）。舊版 `SUPABASE_SERVICE_ROLE_KEY` JWT 也受支援。金鑰只供本機 CLI 使用，不要貼到聊天、前端或 Git。
3. 確認資料庫已建立 `publish_reviewed_candidate` RPC。它必須使用交易完成發布，並限制只能發布 `source_checked`、`classified` 或 `needs_review` 候選。

## 指令

列出待複核任務：

```powershell
node services/reviewer/review.mjs list
```

查看單筆候選及原始資料：

```powershell
node services/reviewer/review.mjs show --candidate-id <候選 UUID>
```

準備完整資料 payload（欄位格式參考 `review-payload.example.json`），人工核對後才發布：

```powershell
node services/reviewer/review.mjs publish --candidate-id <候選 UUID> --reviewer <核對者代號> --payload <NewsItem JSON 檔> --note <複核紀錄> --confirm
```

`publish` 需要明確加上 `--confirm` 才會進行正式資料寫入。它會先從 Supabase 重新讀取候選、原始文件與來源登錄，確認來源網址、標題、機關、公布日期、引用原文、受控標籤及摘要長度，再呼叫資料庫交易 RPC。RPC 負責建立 `news_items`、`news_chunks`、標記候選與原始資料狀態、關閉待辦並寫入稽核事件。若 RPC 不存在或其檢查失敗，指令會停止，不會改用多步驟寫入。

## 發布檢查

- `title` 與原始資料正式標題一致，`source.url` 必須完全等於該筆 `raw_documents.source_url`。
- `source.organization` 必須符合 Supabase 來源登錄；只接受 HTTPS 且主機在該來源白名單內。
- `publishedAt`、`publishedDate`、`updatedAt` 必須沿用原始欄位；未知值維持 `null`，不以抓取時間代替公布時間。
- `sourceExcerpt` 和每個 `chunk.content` 必須能在保存的原文中逐字找到；沒有可定位的引用就不能發布。
- `summary` 長度為 1–30 個 Unicode 字元；分類和身分標籤只能使用資料契約的受控詞彙。
- 提供經複核的 `feedTitle` 時，長度為 8–28 個 Unicode 字元。發布會透過 `publish_reviewed_candidate_with_headline` 在同一交易保存短標題，首頁卡片顯示短標題，詳情顯示官方標題。需要先套用 `20261130000200_reviewed_feed_titles.sql`。
- `verified_at` 由資料庫 RPC 寫入；`verified_by` 來自 `--reviewer`。模型的信心分數不會取代人工核對。

本 CLI 不會寄 Email 或 LINE 通知，也不會呼叫 LLM。尚未建立 Supabase 專案、套用 migration 或設定金鑰時，不要執行 `publish`。
