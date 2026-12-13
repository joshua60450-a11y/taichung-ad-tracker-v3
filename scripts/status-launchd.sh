#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# 一鍵檢查排程狀態、背景執行中 PID、最新更新時間與最近日誌 (`npm run schedule:status`)
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

LABEL="com.taichung.adtracker"
PLIST_DEST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
PID_FILE="${PROJECT_DIR}/.cache/crawler.pid"
MAIN_LOG="${PROJECT_DIR}/logs/crawler.log"
ERR_LOG="${PROJECT_DIR}/logs/launchd.stderr.log"

echo "=============================================================="
echo " 台中新建案 Meta 廣告追蹤系統 — 排程與自動更新狀態檢查"
echo "=============================================================="

echo "[1] .env 自動推送設定："
if [[ -f "${PROJECT_DIR}/.env" ]]; then
  grep -E '^[[:space:]]*(AUTO_GIT_PUSH|GIT_BRANCH)=' "${PROJECT_DIR}/.env" || echo "  未明確設定（run-scheduled.sh 預設 AUTO_GIT_PUSH=true）"
else
  echo "  ✗ 尚未建立 .env"
fi

echo ""
echo "[2] macOS launchd 排程載入狀態："
if [[ "$(uname -s)" == "Darwin" ]]; then
  if [[ -f "${PLIST_DEST}" ]]; then
    echo "  ✓ Plist 檔案存在：${PLIST_DEST}"
  else
    echo "  ✗ Plist 檔案不存在（請執行 npm run setup-schedule）"
  fi
  LAUNCH_ROW="$(launchctl list 2>/dev/null | grep "${LABEL}" || true)"
  if [[ -n "${LAUNCH_ROW}" ]]; then
    echo "  ✓ launchctl 已載入：${LAUNCH_ROW}  （第1欄為執行中PID或-，第2欄為上次結束碼 0=正常）"
  else
    echo "  ✗ launchctl 尚未載入此排程（請執行 npm run setup-schedule）"
  fi
else
  echo "  （目前非 macOS 系統）"
fi

echo ""
echo "[3] 目前是否有爬蟲正在背景執行："
if [[ -f "${PID_FILE}" ]]; then
  CUR_PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
  if [[ -n "${CUR_PID}" ]] && kill -0 "${CUR_PID}" 2>/dev/null; then
    echo "  ▶ 正在執行中！(PID=${CUR_PID})"
    ps -p "${CUR_PID}" -o pid,etime,command || true
  else
    echo "  目前未在執行（偵測到舊 PID 檔 ${CUR_PID}，下次啟動時會自動清理）"
  fi
else
  echo "  目前未在執行（等待下次 11:00 / 17:30 排程，或可執行 npm run schedule:run-now 立即跑一次）"
fi

echo ""
echo "[4] 本機 web/data/meta.json 最新更新紀錄："
if [[ -f "${PROJECT_DIR}/web/data/meta.json" ]]; then
  node -e "
    import fs from 'node:fs';
    const m = JSON.parse(fs.readFileSync('web/data/meta.json', 'utf8'));
    console.log('  最後更新時間（台灣）：', m.last_updated || '無');
    console.log('  投放中廣告：', m.counts?.active_ads ?? 0, '組 | 待審佇列：', m.counts?.pending_queue ?? 0, '筆 | 追蹤粉專：', m.counts?.pages?.total_tracked ?? 0);
    if (m.last_run) {
      console.log('  上次執行區間：', m.last_run.started_at, '→', m.last_run.finished_at);
    }
  "
fi

echo ""
echo "[5] 全台中四軌廣告搜尋進度 (data/discovery-state.json)："
node -e "
  import fs from 'node:fs';
  import { getConfig, loadDotEnv } from './src/config/env.js';
  import { inspectStorageStateFile } from './src/crawler/fb-auth.js';
  import { TAICHUNG_DISTRICTS } from './src/config/constants.js';
  import { buildFullTrackCPool } from './src/discovery/track-c-geo.js';
  import { findUnboundMoiProjects, loadMoiTaichungProjects } from './src/discovery/track-a-moi.js';
  import { loadDeveloperRoster } from './src/discovery/track-b-developers.js';

  loadDotEnv();
  const read = (p, fb) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fb);
  const disc = read('data/discovery-state.json', {});
  const pages = read('data/pages.json', { pages: {} });
  const pending = read('data/pending.json', { items: {} });
  const ads = read('web/data/ads.json', []);

  const moi = loadMoiTaichungProjects('data/seeds');
  const { bound, unbound } = findUnboundMoiProjects(moi, pages);
  const roster = loadDeveloperRoster('data/seeds');
  const trackCPool = buildFullTrackCPool();

  const curA = disc.track_a_cursor ?? 0;
  const curB = disc.track_b_cursor ?? 0;
  const curC = disc.track_c_cursor ?? 0;
  const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

  const nextDevs = [];
  for (let i = 0; i < Math.min(5, roster.length); i++) {
    nextDevs.push(roster[(curB + i) % roster.length].name);
  }

  const knownIds = new Set(Object.keys(pages.pages || {}));
  const pendingItems = Object.values(pending.items || {});
  const pendingPageIds = new Set(pendingItems.map((x) => String(x.page_id || '')).filter(Boolean));
  const brandNewPages = [...pendingPageIds].filter((id) => !knownIds.has(id)).length;

  const coveredSet = new Set(
    ads.filter((a) => a.status === 'active' && TAICHUNG_DISTRICTS.includes(a.district)).map((a) => a.district),
  );
  const missingDistricts = TAICHUNG_DISTRICTS.filter((d) => !coveredSet.has(d));

  const fbCfg = getConfig().crawler.fbAuth;
  const fbStat = inspectStorageStateFile(fbCfg.storageStatePath);
  const reqAuthCount = Object.values(pages.pages || {}).filter((p) => p.category !== 'rejected' && p.requires_auth === true).length;
  const fbLabel = fbStat.valid ? '✓ 已就緒' : (fbStat.expired ? '⚠ 已過期' : '尚未設定');

  console.log('  上次搜尋時間（台灣）：', disc.last_discovery_at || '尚未執行');
  console.log('  Track A（內政部新案對帳）：已綁定 ' + bound.length + '/' + moi.length + ' 案 | 未綁定游標 ' + curA + '/' + unbound.length);
  console.log('  Track B（台中建商／代銷）：游標 ' + curB + '/' + roster.length + ' 家 (' + pct(curB, roster.length) + '%) | 下批將搜：' + nextDevs.join('、'));
  console.log('  Track C（重劃區×市話×29區）：游標 ' + curC + '/' + trackCPool.length + ' 組 (' + pct(curC, trackCPool.length) + '%)');
  console.log('  待審佇列：' + pendingItems.length + ' 筆（涵蓋 ' + pendingPageIds.size + ' 個粉專，其中 ' + brandNewPages + ' 個為全新待收編粉專）');
  console.log('  台中 29 區投放中覆蓋：' + coveredSet.size + '/29 區' + (missingDistricts.length ? ' | 尚無廣告：' + missingDistricts.join('、') : '（全覆蓋！）'));
  console.log('  FB 受限粉專登入 (' + fbCfg.mode + ')：憑證 ' + fbLabel + ' | 受限粉專 ' + reqAuthCount + ' 個');
"

echo ""
echo "[6] 最近 25 行執行日誌 (logs/crawler.log)："
if [[ -f "${MAIN_LOG}" ]] && [[ -s "${MAIN_LOG}" ]]; then
  tail -n 25 "${MAIN_LOG}"
else
  echo "  （尚無爬蟲日誌輸出）"
fi

if [[ -f "${ERR_LOG}" ]] && [[ -s "${ERR_LOG}" ]]; then
  echo ""
  echo "[7] launchd 背景錯誤日誌 (logs/launchd.stderr.log)："
  tail -n 20 "${ERR_LOG}"
fi
