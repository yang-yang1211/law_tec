# 網站註冊 Email 驗證連結

註冊流程使用 Supabase 預設的確認信連結。使用者點擊後，Supabase 驗證 Email，將瀏覽器導回正式網站；網站讀取回傳的登入工作階段，清除網址中的驗證 token，並登入帳號。

## Supabase 設定

在 **Authentication → URL Configuration** 將 **Site URL** 設為：

```text
https://law-tec.yang20041211.workers.dev
```

此設定已在正式 Supabase 專案儲存。網站註冊請求沒有指定 `emailRedirectTo`，所以 Supabase 會使用 Site URL 作為驗證後的返回位置。若日後在程式加入自訂導向網址，還要把該網址加入 Redirect URLs allow list。

維持 **Authentication → Emails → Confirm sign up** 的預設連結範本即可，不必設定自訂 SMTP 或更改範本。

## 使用方式

1. 使用者在「我的法訊」輸入 Email 和密碼，按「建立帳號」。
2. Supabase 寄出確認信；網站提示使用者查看信箱，也提供重新寄送驗證信的按鈕。
3. 使用者點信中的連結。Supabase 驗證 Email 後將瀏覽器導回網站；網站接收登入工作階段、清除網址中的 token，並登入帳號、載入個人偏好與首頁資料。
4. 若自動登入沒有完成，使用者可回到網站，以註冊時的 Email 和密碼登入；已驗證的帳號即可登入。

Site URL 只會影響之後寄出的信，已收到的舊信仍可能指向 `localhost:3000`，需要重新寄送一封確認信。郵件安全系統若預先開啟驗證連結，連結仍可能被提前使用；遇到失效時可重新寄信。Supabase 對容易掃描連結的信箱建議改用 OTP 驗證碼。
