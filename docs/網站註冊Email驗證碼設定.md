# 網站註冊 Email 驗證碼設定

本機程式的註冊流程已改為：Supabase 寄出 6 位數驗證碼，使用者回到網站輸入後完成驗證並登入。要在正式網站啟用，還須更新 Supabase 郵件範本並部署網站。驗證碼不會保存到瀏覽器；等待驗證時只暫存 Email。

## Supabase 必要設定

目前網站程式不能替 Supabase Dashboard 修改郵件範本。請在 Supabase 專案的 **Authentication → Email Templates → Confirm signup**，將內文改為包含 `{{ .Token }}` 的驗證碼信，例如：

**Subject**

```text
問法訊帳號驗證碼
```

**Body**

```html
<h2>驗證你的電子郵件</h2>
<p>請返回問法訊網站，輸入以下 6 位數驗證碼完成註冊：</p>
<p style="font-size: 28px; font-weight: bold; letter-spacing: 6px">{{ .Token }}</p>
<p>如果不是你提出這項要求，請忽略這封信。</p>
```

不要在這個範本使用 `{{ .ConfirmationURL }}`。郵件安全掃描器可能會預先開啟確認連結，導致使用者點擊時連結失效；輸入驗證碼可避開這個問題。

## 網站操作方式

1. 使用者在「我的法訊」填 Email 和密碼，按「建立帳號」。
2. Supabase 寄出驗證碼；網站顯示輸入欄，並提供 60 秒後可重寄的按鈕。
3. 使用者輸入 6 位數驗證碼，網站呼叫 Supabase Auth 驗證；成功後建立登入工作階段並載入個人偏好。
4. 若使用者重新整理頁面，網站只保留待驗證 Email，不保存密碼或驗證碼。

Supabase 內建郵件服務有寄送速率限制；正式上線前應在 Supabase 設定自有 SMTP。若郵件範本尚未改成 `{{ .Token }}`，使用者仍可能收到連結信，網站的數字驗證流程就無法完成。
