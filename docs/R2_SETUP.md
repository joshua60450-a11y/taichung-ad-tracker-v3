# Cloudflare R2 物件儲存設定與一鍵無痛搬遷指南

本專案採用**雙模媒體儲存設計**：
- **預設本機模式（免註冊 R2 即可立即使用）**：未設定 R2 環境變數時，審核通過的圖片與影片會自動存放在 `web/media/<ad_id>/`，並透過 GitHub Pages 直接提供存取。
- **Cloudflare R2 模式（日後大量素材擴充推薦）**：免費額度高達每月 **10 GB 儲存空間 + 無限免費流量（Egress $0）**，避免 Git Repo 體積膨脹；本專案內建零相依 **原生 AWS Signature V4 (`node:crypto`)** 上傳引擎。

---

## 一、建立 Cloudflare R2 Bucket

1. 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左側選單選擇 **R2 Object Storage**。
2. 點選 **Create bucket**，名稱例如 `taichung-ad-media`，區域選 **Automatic (APAC)**。
3. 進入該 Bucket 的 **Settings** 分頁：
   - 開啟 **Public Development URL**（格式為 `https://pub-xxxxxxxxxxxx.r2.dev`），或綁定自訂網域（例如 `https://media.yourdomain.com`）。
   - 若要支援前端影片/圖片跨網域載入，於 **CORS Policy** 加入：
     ```json
     [
       {
         "AllowedOrigins": ["*"],
         "AllowedMethods": ["GET", "HEAD"],
         "AllowedHeaders": ["*"],
         "MaxAgeSeconds": 86400
       }
     ]
     ```

## 二、建立 R2 API Token

1. 回到 R2 首頁右側點選 **Manage R2 API Tokens** → **Create API token**。
2. Permissions 勾選 **Object Read & Write**，Specify bucket 選擇剛建立的 `taichung-ad-media`。
3. 建立後記下以下 3 個值（只會顯示一次）：
   - **Account ID**（可從 R2 總覽頁或網址列複製）
   - **Access Key ID**
   - **Secret Access Key**

## 三、填入 `.env`

編輯專案根目錄的 `.env`（若尚未建立，請先執行 `cp .env.example .env`）：

```env
R2_ACCOUNT_ID=你的32碼AccountID
R2_ACCESS_KEY_ID=你的AccessKeyId
R2_SECRET_ACCESS_KEY=你的SecretAccessKey
R2_BUCKET=taichung-ad-media
R2_PUBLIC_URL=https://pub-xxxxxxxxxxxxxxxx.r2.dev
```

## 四、一鍵搬遷既有的 `web/media/` 至 R2

設定完成後，先執行 `--dry-run` 預覽：

```bash
npm run migrate-r2 -- --dry-run
```

確認無誤後正式搬遷（可加上 `--clean-local` 於上傳驗證成功後自動刪除本機 `web/media/` 舊檔，幫 Git Repo 瘦身）：

```bash
npm run migrate-r2 -- --clean-local
```

搬遷腳本會自動：
1. 掃描 `web/data/ads.json` 中所有 `media/<ad_id>/...` 本機媒體路徑。
2. 使用原生 AWS SigV4 逐一上傳至 `ads/<ad_id>/<filename>`。
3. 原子寫入更新 `web/data/ads.json` 內的圖片、封面與影片網址為 R2 公開網址，並將 `web/data/meta.json` 狀態切換為 `r2`。
4. 日後執行 `npm run crawl` 將自動直接上傳新素材至 R2，不再寫入 `web/media/`。
