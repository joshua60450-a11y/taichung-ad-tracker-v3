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
echo "[5] 最近 25 行執行日誌 (logs/crawler.log)："
if [[ -f "${MAIN_LOG}" ]] && [[ -s "${MAIN_LOG}" ]]; then
  tail -n 25 "${MAIN_LOG}"
else
  echo "  （尚無爬蟲日誌輸出）"
fi

if [[ -f "${ERR_LOG}" ]] && [[ -s "${ERR_LOG}" ]]; then
  echo ""
  echo "[6] launchd 背景錯誤日誌 (logs/launchd.stderr.log)："
  tail -n 20 "${ERR_LOG}"
fi
