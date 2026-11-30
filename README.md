# 法訊雷達

**法訊雷達**是以網頁為主的個人化法律資訊服務。使用者選擇關注身分與議題後，首頁會依相關程度與法律進度整理法訊；重要更新可透過 LINE 官方帳號通知，並能向有來源依據的聊天機器人詢問。

## 線上入口

[法訊雷達網站](https://law-tec.yang20041211.workers.dev/)

目前階段：**正式首頁與引用式問答已上線**。2026-11-30 實測正式 Feed 可讀取 8 筆已核對資料，公開問答使用條文與已核對摘要。登入後可在「我的法訊」的「個人資料」編輯名字，儲存後會出現在頁首。Supabase migrations 已套用至 `20261130000700`，Collector Cron 目前停用。LINE API 已完成測試環境驗證，網站帳號連結與正式推播仍未開放。

## 專案文件

### 本機驗收

使用 Node.js 22 以上，在專案根目錄執行 `node prototype/qa-demo.mjs`，開啟 [本機網站](http://127.0.0.1:8788)。首頁使用共用 fixture 的已核對條文，問法訊會附官方連結、條號及可確認的日期和施行狀態。可以先問「租屋押金有上限嗎？」和「勞基法第30條這個版本何時施行？」。

執行 `node --test prototype/qa.test.mjs` 重跑問答驗收。 [問答測試案例與實測紀錄](docs/問答測試案例.md) · [官方來源查核紀錄](docs/來源查核紀錄.md)

### 服務架構

- [計畫書草案](docs/計畫書草案.md)：競賽提案、產品構想、AI 使用方式、資料與風險控管、時程。
- [共用資料契約 v1.0.2](docs/資料契約.md)：NewsItem 欄位、法律狀態、來源核對與問答／通知使用規則。
- [自動收集與首頁投遞規格](docs/資料收集與首頁投遞規格.md)：官方來源篩選、類型與標籤建議、首頁短標題和人工核對閘門。
- [Supabase migration 與資料庫設定](supabase/README.md)：資料表、RLS、全文／向量檢索與人工核對發布。
- [原始資料收集 Worker](services/collector/README.md)：來源白名單、current 版本和手動抓取設定；Cloudflare Cron 目前停用。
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
3. 使用者將網站帳號與 LINE 帳號連結後，可依關注議題接收通知（功能開發中）。
4. 以官方資料為依據、附來源與日期的法律資訊問答。

## 原型目前範圍

- 首頁可切換「為你推薦／我追蹤的／最新消息」、搜尋法訊並刷新推薦；每則卡片顯示推薦理由與資料來源欄位。
- 可切換立法院情報、問法訊、收藏、通知中心與個人設定等頁面。
- 未登入時關注標籤與收藏保存在目前瀏覽器；登入後關注標籤保存至 Supabase `user_preferences`。LINE API 的測試串接可在測試環境運作，但網站畫面尚未使用登入中的 Supabase 帳號完成連結；正式推播尚未開放。
- 註冊程式支援輸入 Email 驗證碼；正式啟用前須先將 Supabase 的註冊確認信範本改為寄送 `{{ .Token }}`，設定步驟見 [Email 驗證碼設定](docs/網站註冊Email驗證碼設定.md)。
- 法案、議程、通知及聊天回答仍有介面示意資料，不應視為最新法律資訊。LINE 帳號連結頁目前使用測試帳號識別碼及暫時測試環境，並非正式帳號綁定流程。

## 後端目前狀態

- Supabase migrations 已套用；來源表啟用三個精確端點：內政部租屋法令索引、租賃住宅市場發展及管理條例第 7 條、勞動基準法第 30 條。其餘來源仍關閉，待逐一核對端點與授權。
- Collector 透過核准端點將原始回應保存在 `raw_documents`；法規頁公布日期與更新日期未從來源明確取得時保留 `null`，不以抓取時間代替。
- 問答規則與條號查詢的自動化測試為 24/24 通過；精確條號 RPC 已套用且資料庫權限已確認。由於正式資料庫目前沒有已核對 `news_items`，即時檢索仍需等維護者審核並發布資料後才能回答。
- 本機 Ollama 分類草稿須經格式、逐字引文和信心門檻檢查，通過者仍只進候選；只有維護者明確核對後才能發布。
- `prototype/config.js` 只放網站可公開的 Supabase anon key 與 Worker URL；不可放 service-role key。
- Workers 目前以 Wrangler 手動部署；Cloudflare Builds 的 GitHub 自動部署連線仍需另行確認。各資料夾 README 有獨立本機設定步驟。

## GitHub 工作方式

目前以 [GitHub Issues 任務列表](https://github.com/yang-yang1211/law_tec/issues)追蹤 P-01–P-10。Issue 內標明負責成員、交付物、截止日與驗收條件；成員帳號確認後再加上實際 assignee。PR 和日常同步規則見 [團隊分工與 GitHub 協作](docs/團隊分工與GitHub協作.md)。


