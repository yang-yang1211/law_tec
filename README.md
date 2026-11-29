# 法訊雷達

**法訊雷達**是以網頁為主的個人化法律資訊服務。使用者選擇關注身分與議題後，首頁會依相關程度與法律進度整理法訊；重要更新可透過 LINE 官方帳號通知，並能向有來源依據的聊天機器人詢問。

## 線上入口

[法訊雷達網站](https://law-tec.yang20041211.workers.dev/)

目前階段：**MVP 串接骨架已完成，尚未連接正式服務**。資料庫 migration、原始資料收集 Worker、本機分類器和首頁／聊天 API 已備妥；來源仍停用，現有網站要填入 Supabase 與 API 設定後才會讀正式資料。

## 專案文件

- [計畫書草案](docs/計畫書草案.md)：競賽提案、產品構想、AI 使用方式、資料與風險控管、時程。
- [共用資料契約 v1.0.1](docs/資料契約.md)：NewsItem 欄位、法律狀態、來源核對與問答／通知使用規則。
- [自動收集與首頁投遞規格](docs/資料收集與首頁投遞規格.md)：官方來源篩選、類型與標籤建議、首頁短標題和人工核對閘門。
- [Supabase migration 與資料庫設定](supabase/README.md)：資料表、RLS、全文／向量檢索與人工核對發布。
- [原始資料收集 Worker](services/collector/README.md)：Cloudflare Cron、來源白名單與抓取設定；正式來源預設停用。
- [本機分類與摘要處理器](services/local-processor/README.md)：以本機 Ollama 產生待複核草稿，不會自動發布。
- [人工複核 CLI](services/reviewer/README.md)：檢視候選並由維護者明確核對後發布。
- [個人化首頁 Feed API](services/feed-api/README.md)：登入後依使用者偏好和排序規則回傳資料。
- [聊天 API](services/chat-api/README.md)：只檢索已核對資料；無結果時不呼叫模型。
- [團隊分工與 GitHub 協作](docs/團隊分工與GitHub協作.md)：A–E 分工、共用資料格式、Issue 順序、驗收方式與每日同步規則。
- [互動式原型 Demo](prototype/index.html)：可直接開啟的個人化資訊流與示意操作。
- [模組化頁面骨架](prototype/layout.html)：後續功能模組的導覽與版面骨架。
- [開工通知草稿](docs/開工通知.md)：可直接轉發給組員的開工訊息與 Issue 一覽。
- [競賽簡章](NextWave_AI法創黑客松_簡章.pdf)：競賽規則、時程與評分標準。

## 核心功能

1. 個人化法訊首頁與推薦理由。
2. 立法院議程、會議與法案進度整理。
3. 使用者將網站帳號與 LINE 帳號連結後，依關注議題接收通知。
4. 以官方資料為依據、附來源與日期的法律資訊問答。

## 原型目前範圍

- 首頁可切換「為你推薦／我追蹤的／最新消息」、搜尋法訊並刷新推薦；每則卡片顯示推薦理由與資料來源欄位。
- 可切換立法院情報、問法訊、收藏、通知中心與個人設定等頁面。
- 關注標籤與收藏會保存在目前瀏覽器；LINE 連結按鈕只切換示意狀態。
- 法案、議程、通知及聊天回答都是介面示意資料，沒有連接立法院、法規資料庫或 LINE API，不應視為最新法律資訊。

## 後端骨架目前狀態

- Supabase migration 尚未套用到專案；目前沒有已核對文章可供正式 feed 或問答使用。
- 官方來源已登錄，但收集器和資料庫的 `fetch_enabled` 都預設關閉。先確認 API／RSS／文件端點、使用條款和頻率，再逐一啟用。
- 本機處理器建議先使用已安裝的 `qwen3:4b`；模型尚未執行品質驗收。分類和 30 字重點只會寫入待複核候選。
- `prototype/config.js` 只放網站可公開的 Supabase anon key 與 Worker URL；不可放 service-role key。
- 所有服務都尚未部署或連接帳號。各資料夾 README 有獨立設定步驟；本次沒有更動根目錄 Cloudflare 部署設定。

## GitHub 工作方式

目前以 [GitHub Issues 任務列表](https://github.com/yang-yang1211/law_tec/issues)追蹤 P-01–P-10。Issue 內標明負責成員、交付物、截止日與驗收條件；成員帳號確認後再加上實際 assignee。PR 和日常同步規則見 [團隊分工與 GitHub 協作](docs/團隊分工與GitHub協作.md)。


