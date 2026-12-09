#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# 台中新建案 Meta 付費廣告追蹤系統 — macOS launchd 排程執行腳本
# 特色：PID Lockfile 防重複執行 + Log 自動輪替 + 台灣時間 + 可選自動 git push
# ==============================================================================

export TZ="Asia/Taipei"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

# 載入 .env（若存在）
if [[ -f "${PROJECT_DIR}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${PROJECT_DIR}/.env"
  set +a
fi

LOG_DIR="${PROJECT_DIR}/logs"
CACHE_DIR="${PROJECT_DIR}/.cache"
PID_FILE="${CACHE_DIR}/crawler.pid"
MAIN_LOG="${LOG_DIR}/crawler.log"
MAX_LOG_BYTES=$((5 * 1024 * 1024)) # 5 MB 輪替上限
MAX_LOG_BACKUPS=14                 # 保留最近 14 份歷史 Log

mkdir -p "${LOG_DIR}" "${CACHE_DIR}"

# --- Log 自動輪替 ---
rotate_log_if_needed() {
  local target_log="$1"
  if [[ -f "${target_log}" ]]; then
    local size
    size=$(wc -c < "${target_log}" | tr -d ' ')
    if [[ "${size}" -ge "${MAX_LOG_BYTES}" ]]; then
      local ts
      ts=$(date "+%Y%m%d-%H%M%S")
      mv "${target_log}" "${target_log}.${ts}"
      # 清理超出保留數量的舊 Log
      local old_logs
      old_logs=$(ls -1t "${target_log}".* 2>/dev/null | tail -n +$((MAX_LOG_BACKUPS + 1)) || true)
      if [[ -n "${old_logs}" ]]; then
        echo "${old_logs}" | xargs rm -f
      fi
    fi
  fi
}

rotate_log_if_needed "${MAIN_LOG}"
rotate_log_if_needed "${LOG_DIR}/launchd.stdout.log"
rotate_log_if_needed "${LOG_DIR}/launchd.stderr.log"

log() {
  echo "[$(date "+%Y-%m-%d %H:%M:%S +08:00")] $*" | tee -a "${MAIN_LOG}"
}

# --- PID Lockfile 防重複執行 ---
if [[ -f "${PID_FILE}" ]]; then
  EXISTING_PID=$(cat "${PID_FILE}" 2>/dev/null || true)
  if [[ -n "${EXISTING_PID}" ]] && kill -0 "${EXISTING_PID}" 2>/dev/null; then
    log "[SKIP] 上一次排程仍在執行中 (PID=${EXISTING_PID})，本次安全跳過。"
    exit 0
  else
    log "[WARN] 偵測到過期鎖檔 (PID=${EXISTING_PID:-empty})，自動清除後繼續執行。"
    rm -f "${PID_FILE}"
  fi
fi

echo $$ > "${PID_FILE}"
cleanup() {
  rm -f "${PID_FILE}"
}
trap cleanup EXIT INT TERM

log "=== 排程開始執行 (PID=$$) ==="

# 1. 執行三層爬蟲 + Gemini 強制多模態審核
if npm run crawl >> "${MAIN_LOG}" 2>&1; then
  log "✓ npm run crawl 執行成功"
else
  log "✗ npm run crawl 發生錯誤，請檢查 ${MAIN_LOG}"
  exit 1
fi

# 2. 更新覆蓋率與完整性稽核資訊至 web/data/meta.json
if npm run audit >> "${MAIN_LOG}" 2>&1; then
  log "✓ npm run audit 稽核通過"
else
  log "⚠ npm run audit 發現異常（仍保留資料並於 Log 紀錄）"
fi

# 3. 選配：自動 git commit & push 更新 GitHub Pages
AUTO_PUSH="${AUTO_GIT_PUSH:-false}"
GIT_BRANCH="${GIT_BRANCH:-main}"

if [[ "${AUTO_PUSH}" == "true" ]]; then
  log "[GIT] AUTO_GIT_PUSH=true，檢查資料變更..."
  git add web/data/ web/media/ data/pages.json data/pending.json data/rejected-ads.json data/discovery-state.json 2>/dev/null || true
  if git diff --cached --quiet; then
    log "[GIT] 無新資料變更，略過 commit / push。"
  else
    COMMIT_TS=$(date "+%Y-%m-%d %H:%M +08:00")
    git commit -m "chore(data): scheduled Taichung ad sync (${COMMIT_TS})" >> "${MAIN_LOG}" 2>&1
    git push origin "${GIT_BRANCH}" >> "${MAIN_LOG}" 2>&1
    log "✓ 已自動推送至 origin/${GIT_BRANCH}，GitHub Actions 將自動更新儀表板。"
  fi
else
  log "[GIT] AUTO_GIT_PUSH 未啟用（預設 false），如需自動推送請於 .env 設定 AUTO_GIT_PUSH=true。"
fi

log "=== 排程執行結束 ==="
