# 新資料人工審核 SOP

## 目的與原則

本流程讓維護者確認 Collector 與本機分類器產生的候選，決定是否能成為正式文章。未經人工核對的資料不得進首頁或問答資料庫；模型信心分數只是參考，不能代替來源核實或審核決定。

審核結果分為：

- **核准發布**：來源、條文／文件、日期、引用、分類、摘要和狀態都可由官方資料支持，依下列流程建立正式 NewsItem。
- **暫緩複核**：資料不足、來源改版、日期或法律狀態不清、標籤／摘要需要再查。保留待辦，不發布。
- **排除**：來源不合格、離題、無法定位或確認為無新內容的重複項。現有 CLI 沒有排除或關閉待辦的命令；先記錄在團隊工作紀錄並交由維護者補上排除流程，不要直接刪除資料或手改資料庫狀態。

## 開始前

1. 在 `services/reviewer/` 準備 `.env`：將 `.env.example` 複製為 `.env`，填入 Supabase Project URL 和僅供本機 CLI 使用的 Secret key。不要把 Secret key 貼到聊天、前端或 Git。
2. 確認資料庫 migration 已套用，並有 `publish_reviewed_candidate` RPC。若候選包含首頁短標題，還需有 `publish_reviewed_candidate_with_headline` RPC。
3. 審核者準備官方來源頁面，並記下實際核對時間及自己的團隊代號 A–E。

## 查看待辦與原始資料

在專案根目錄執行：

```powershell
node services/reviewer/review.mjs list
```

清單會顯示任務 ID、候選 ID、來源 ID、正式標題、來源網址、待審原因，以及可用的摘要／標題草稿與模型信心。若任務顯示「尚未建立」候選，先不要發布；請先處理資料分類流程或交工程維護者檢查。

取得候選 ID 後，查看候選和原始文件：

```powershell
node services/reviewer/review.mjs show --candidate-id <候選 UUID>
```

輸出包含候選欄位、來源登錄及最多前 4,000 字的 `raw_text`。原文若超出這個長度，請直接開啟輸出的官方來源網址核對完整文件；不要把截斷內容當成完整法規或公告。

也可在 Supabase SQL Editor 用下列唯讀查詢查看待辦：

```sql
select
  t.id as task_id,
  t.candidate_id,
  t.raw_document_id,
  t.reason,
  t.status,
  t.priority,
  t.created_at,
  r.source_id,
  r.official_title,
  r.source_url,
  r.published_at,
  r.published_date,
  r.source_updated_at,
  r.fetched_at,
  r.is_current,
  c.candidate_status,
  c.suggested_record_type,
  c.suggested_topic_tags,
  c.suggested_audience_tags,
  c.summary_draft,
  c.headline_draft,
  c.evidence_quote,
  c.confidence,
  c.review_reason
from public.review_tasks t
join public.raw_documents r on r.id = t.raw_document_id
left join public.news_candidates c on c.id = t.candidate_id
where t.status in ('open', 'in_progress')
order by t.created_at asc;
```

此查詢只讀取資料，不會變更審核狀態。

只審查 `is_current = true` 的原始資料。新版本取代舊版本時，Collector 會先把候選與待辦快照存入 `review_events`，再移除未發布且未被正式文章引用的舊 raw；已發布文章引用的 raw 保留。舊候選不會改綁到新 raw，也不能直接發布；請對最新 current 重新執行分類後再審查。

## 逐筆核對清單

逐項核對官方原始頁面、`show` 輸出及候選草稿：

1. **來源可信**：來源機關和網址符合已核准的 `source_registry`；使用 HTTPS；最後網址不是搜尋結果、非官方轉載或無法定位的索引頁。確認來源條款允許目前使用方式。
2. **文件可定位**：正式標題、法規／公告名稱、條號、公告文號或資料列 ID 能對應原始頁。若是法規，另查法規沿革、現行版本及施行狀態。
3. **日期正確**：分開核對公布／發布日期、修正／更新日期和生效日期。沿用來源明確提供的日期；查不到就留 `null`，不可用 `fetched_at` 代替公布日期，也不可自行推測。
4. **原文引用逐字相符**：`evidence_quote`、`sourceExcerpt` 和每個 chunk 都必須能在保存的原始文字找到完全相同的連續文字，並有條號／段落等定位。摘要所述每個事實都要有引用支持。
5. **法律或政策狀態**：分清提案、公布、生效、失效；不確定時填 `unknown`，不把「三讀」寫成「已生效」，不自行判斷個人資格或個案結果。
6. **類型與標籤**：`recordType` 按文件性質選 `regulation`、`official_notice`、`bill` 或 `meeting`。`topicTags` 和 `audienceTags` 必須使用系統接受的受控詞彙，並由原文支持；標籤只表示可能相關，不代表法律適用或申請資格。
7. **摘要與短標題**：正式標題保持與官方資料一致。`summary` 為 1–30 個 Unicode 字元；`feedTitle` 若使用，須為 8–28 個 Unicode 字元。避免省略重要限制、誇大權益或承諾資格。
8. **重複檢查**：確認同一官方文件／條文沒有已發布的重複 NewsItem；若是新版本，需確認內容確有更新並保留版本及日期。
9. **通知等級**：一般核准預設 `notificationLevel: "none"`。只有資料確屬重要更新且團隊另行確認通知條件時，才設為 `important`；發布不代表 LINE 訊息已設定或送出。

目前 reviewer CLI 的身分標籤白名單包含「租屋族」「學生」「勞工」。只有來源內容足以支持該身分標籤時才填入；例如勞動保障資料可標記「勞工」，若來源也明確涉及學生打工，才再加上「學生」。

## 核准發布

只有逐項核對通過後才發布。將 `services/reviewer/review-payload.example.json` 複製為審核用 JSON，建議放在 Git 工作目錄之外，再填入正式資料。日期欄位要和原始資料一致；來源未提供的日期填 `null`。短標題、摘要、引用片段和標籤都由審核者修訂後填入，不要直接照抄未核對的模型草稿。

發布命令（將尖括號佔位值換成實際值；`--reviewer` 只接受 A–E）：

```powershell
node services/reviewer/review.mjs publish `
  --candidate-id <候選 UUID> `
  --reviewer A `
  --payload "<審核用 JSON 路徑>" `
  --note "已核對官方來源、日期、引用、分類與摘要" `
  --confirm
```

`--confirm` 會執行正式寫入。CLI 會再次讀取候選、原始文件和來源登錄，檢查標題、網址、機關、日期、引用、標籤和字數，再以單一資料庫 RPC 寫入 `news_items`／`news_chunks`、將候選標成 `published`、關閉待辦並記錄審核事件。若驗證失敗，停止並依錯誤修正；不要繞過驗證直接寫入資料庫。

## 暫緩或排除

- **暫緩**：不要執行 `publish`。記錄缺少的官方依據或待確認問題，保留原始資料和待辦，等補齊資料後再審。
- **排除**：現有 `services/reviewer/review.mjs` 只支援 `list`、`show`、`publish`，沒有 reject、dismiss、reopen 或編輯待辦指令。不得假造命令，也不要用 SQL 手改 `candidate_status` 或 `review_tasks.status`。把待辦 ID、排除理由交給系統維護者，待新增受控操作和稽核紀錄流程後再關閉。

## 發布後驗證

CLI 顯示「已人工核對並發布」後，重新列出待辦，確認該任務已不在 open/in_progress 清單：

```powershell
node services/reviewer/review.mjs list
```

再用 Supabase SQL Editor 執行唯讀查詢，確認正式資料、核對者和時間：

```sql
select id, title, feed_title, verification_status, verified_at,
       verified_by, source, source_excerpt
from public.news_items
where id = '<NewsItem ID>';
```

應只有一筆結果，`verification_status` 為 `verified`，來源和引用可回查，`verified_by` 是本次審核者。之後以測試帳號登入網站，檢查符合標籤的文章是否出現在 Feed、推薦理由和日期是否正確；再用文章條文提問，確認 Chat 引用同一來源。若任何一步不符，記下 item ID 和現象交由維護者處理，不要用未核准候選補資料。

## 不可跳過的界線

- 不以模型信心分數作為核准理由；高分仍須逐項人工查證。
- 不把 `pending`、`needs_review`、`rejected` 或來源不明資料發布到首頁／問答。
- 不將抓取時間當公布時間，不為了補齊欄位而猜日期或法規效力。
- 不在瀏覽器、公開文件或 Git 放 Supabase Secret key。
- CLI 不寄 Email 或 LINE，也不呼叫 LLM；發布與通知是不同流程。
