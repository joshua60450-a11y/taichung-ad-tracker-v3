# 台中新建案 Meta 付費廣告追蹤儀表板（FB / IG / Threads）v3

專為**台中市 29 行政區新建案（預售屋、新成屋、建商／代銷推案）**打造的公開 Meta Ad Library 付費廣告追蹤與多模態 AI 情報系統。

- **嚴格地理範圍**：僅追蹤實體建築基地位於台中市 29 行政區之新建案；零容忍排除外縣市（含「15分鐘到台中高鐵」之彰化/南投/苗栗/竹北/青埔）、中古屋與個人房仲、海外房產說明會（含於台中李方艾美/林酒店舉辦者）及非建案產業。
- **嚴謹三層架構**：Node.js 22 ESM + Playwright + `@google/genai >= 3.5.0`（Interactions API）+ 免建置純靜態 RWD 前端（GitHub Pages）。

---

## 系統架構

| 層級 | 檔案 / 模組 | 職責 |
|---|---|---|
| **Layer 1 粉專主庫** | `data/pages.json` | 以真實 `view_all_page_id` 為主鍵，分 `taichung_project` / `multi_city_developer` / `manual_watchlist` / `rejected` 四類；支援 `profile.php?id=615...` 自動反查轉換；已知 `taichung_project` 捲到底全抓（含 0 字純圖影前導廣告）。 |
| **Layer 2 四軌 Discovery** | `src/discovery/` + `src/crawler/` | (A) 內政部臺中市預售屋備查清冊對帳；(B) 台中建商與代銷母體名錄輪巡；(C) 台中重劃區 × `04-2`/`04-3` 市話 × 全 29 區輪巡；(D) `npm run add-page` 手動加入。完整攔截 SSR JSON + `/api/graphql`，驗證 `reachedEnd === true` 才標記下架 `ended`。 |
| **Layer 3 強制 Gemini 把關** | `data/pending.json` + `src/ai/gemini-auditor.js` | 絕不讓未審廣告寫入 `web/data/ads.json`。主模型 `gemini-3.5-flash-lite` 自動備援 `gemini-3.1-flash-lite`；429 額度用盡時先將媒體暫存 `.cache/media/` 並安全保留於 `pending.json` 下次優先消化；已排除廣告終身記入 `data/rejected-ads.json`。 |
| **雙模媒體儲存** | `src/storage/` + `docs/R2_SETUP.md` | 未設定 R2 金鑰前自動以本機 `web/media/` 運作；日後填妥 `.env` 後執行 `npm run migrate-r2` 一鍵搬上 Cloudflare R2（原生 AWS SigV4）。 |
| **純靜態儀表板** | `web/` + `.github/workflows/pages.yml` | KPI 總覽、訴求／29 區／平台／長青 Top 5 互動聯動圖表、`?project=...&page_id=...` 可分享建案頁、`object-fit: contain` 不裁切、`0 流量` 影片點擊載入、原圖大視窗、收藏與個人筆記、UTF-8 BOM CSV 匯出。 |

---

## 快速開始

### 1. 安裝環境（macOS / Linux，需 Node.js 22+）

```bash
npm install
npx playwright install chromium
cp .env.example .env
```

編輯 `.env` 填入 `GEMINI_API_KEY`（R2 欄位可留空，系統將自動使用本機 `web/media/` 模式）。

### 2. 常用指令

```bash
# 執行完整單元測試（node:test）
npm test

# Track D（一鍵追蹤）：自動解析 Page ID、寫入 pages.json、學習建商並立即執行爬蟲＋Gemini 審核（支援 --push / --no-crawl）
npm run track -- "https://www.facebook.com/profile.php?id=61551234567890" \
  --project "惠宇MY PARK" --developer "惠宇建設" --district "南屯區"

# Track D（僅登錄不立即爬蟲）：手動新增粉專（支援 view_all_page_id、Meta 檔案庫網址、FB 粉專網址或 profile.php?id=615...）
npm run add-page -- "https://www.facebook.com/profile.php?id=61551234567890" \
  --category taichung_project --project "惠宇MY PARK" --district "南屯區"

# （選用）受限粉專安全登入：針對未登入會隱藏廣告之粉專（如華固建設）在本機留存登入憑證
# 建議使用備用 FB 帳號，預設 FB_AUTH_MODE=gated_only 僅對受限粉專啟用登入（其餘粉專維持未登入降低風控）
npm run fb-login

# 僅針對指定粉專立即抓取＋優先 Gemini 審核（例如測試華固建設或寶唐植未來）
npm run crawl -- --page 595175873683310

# 執行完整三層爬蟲 + 四軌 Discovery + Gemini 多模態審核（加 --drain-all 可持續循環清空 pending.json）
npm run crawl -- --drain-all

# 同步內政部臺中市預售屋備查清冊（自動擴充種子與建商名單，支援 --csv <path>；排程預設每 7 天自動執行一次 --optional）
npm run sync-moi -- --optional

# 全台中深度掃描（一次掃完全部 302 家建商/代銷 + 全 29 區與透天/別墅組合 + MOI，建議加 --drain-all）
npm run discover:sweep -- --drain-all

# 僅消化 data/pending.json（單批；改用 audit-ai:all 可自動循環清空至 0 筆）
npm run audit-ai
npm run audit-ai:all

# 一鍵完整補抓＋排空 pending.json 至 0＋升級雙 launchd 排程＋推送 GitHub Pages
npm run catchup

# 覆蓋率與資料完整性稽核（同時更新儀表板監控狀態；加 -- --fix 自動清理雜訊與表單殘留）
npm run audit -- --fix

# 日後一鍵無痛搬遷 web/media/ 至 Cloudflare R2（詳見 docs/R2_SETUP.md）
npm run migrate-r2

# 免重跑 Gemini，一鍵將既有 web/data/ads.json 舊訴求分類升級為 11 項標準訴求
npm run migrate-appeals

# 本機預覽純靜態前端
npm run preview
```

### 3. 一鍵設定自動推送＋安裝 macOS `launchd` 雙定時排程（爬蟲 11:00/17:30/21:30 ＋ 審核清倉 10:30/14:00/17:00/20:00）

```bash
# 一鍵開啟 AUTO_GIT_PUSH=true、檢測背景 Git/Playwright 憑證權限、安裝雙排程並立即背景啟動一次
npm run setup-schedule

# 隨時檢查雙排程狀態、是否正在背景執行、最新更新時間與日誌
npm run schedule:status

# 即時觀看背景爬蟲進度（按 Ctrl+C 僅離開觀看，不會中斷背景爬蟲）
npm run schedule:logs
```

排程腳本 `scripts/run-scheduled.sh` 內建：
- **雙排程互斥鎖**：`com.taichung.adtracker`（`.cache/crawler.pid`，每日 11:00 / 17:30 / 21:30 全抓＋自動清倉）與 `com.taichung.adtracker.auditor`（`.cache/auditor.pid`，每日 10:30 / 14:00 / 17:00 / 20:00 專責清空待審佇列），彼此安全互斥、絕不重複撞檔
- **每週自動 MOI 同步**：全量爬蟲排程每 7 天自動執行一次非阻塞 `node src/cli/sync-moi.js --optional`（可由 `.env` 的 `AUTO_SYNC_MOI` 與 `MOI_SYNC_INTERVAL_DAYS` 控制，並記錄於 `.cache/last-moi-sync-at.txt`）
- **安全 `.env` 讀取與完整背景環境變數**（自動補齊 `HOME`、`PATH`、`SSH Keychain`、`gh` Git 憑證與 `GIT_TERMINAL_PROMPT=0`）
- **Log 自動輪替**（超過 5 MB 自動切檔，保留最近 14 份）
- **強制台灣時間 `Asia/Taipei`**
- **自動 `git pull --rebase` + `git push`**：每次抓完或清倉完成自動同步並推送更新 GitHub Pages

如需解除排程：
```bash
./scripts/uninstall-launchd.sh
```
