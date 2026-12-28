#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# 台中新建案 Meta 付費廣告追蹤系統 — macOS launchd 排程執行腳本
# 特色：
# - 預先建立日誌檔 + 安全解析 .env（避免特殊字元造成背景 bash 中斷）
# - 補齊背景 launchd 所需的 HOME / PATH / SSH Keychain / Git 身分與憑證環境
# - PID Lockfile 防重複執行 + 5MB Log 自動輪替
# - 自動 git commit + pull --rebase + push 更新 GitHub Pages
# ==============================================================================

export TZ="Asia/Taipei"
export GIT_TERMINAL_PROMPT=0
export GIT_HTTP_LOW_SPEED_LIMIT=1000
export GIT_HTTP_LOW_SPEED_TIME=30

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

# 確保背景環境具備完整 HOME 與常用工具 PATH
if [[ -z "${HOME:-}" ]]; then
  HOME="$(cd ~ && pwd)"
  export HOME
fi
export PATH="${PATH}:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

AUDIT_ONLY=false
HEAL_MEDIA=false
for arg in "$@"; do
  case "${arg}" in
    --audit-only)
      AUDIT_ONLY=true
      ;;
    --heal-media)
      HEAL_MEDIA=true
      ;;
  esac
done

LOG_DIR="${PROJECT_DIR}/logs"
CACHE_DIR="${PROJECT_DIR}/.cache"
CRAWLER_PID_FILE="${CACHE_DIR}/crawler.pid"
AUDITOR_PID_FILE="${CACHE_DIR}/auditor.pid"
HEALER_PID_FILE="${CACHE_DIR}/healer.pid"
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
      local old_logs
      old_logs=$(ls -1t "${target_log}".* 2>/dev/null | tail -n +$((MAX_LOG_BACKUPS + 1)) || true)
      if [[ -n "${old_logs}" ]]; then
        echo "${old_logs}" | xargs rm -f
      fi
    fi
  fi
}

if [[ "${HEAL_MEDIA}" == "true" ]]; then
  PID_FILE="${HEALER_PID_FILE}"
  MAIN_LOG="${LOG_DIR}/healer.log"
  rotate_log_if_needed "${MAIN_LOG}"
  rotate_log_if_needed "${LOG_DIR}/healer.stdout.log"
  rotate_log_if_needed "${LOG_DIR}/healer.stderr.log"
  touch "${MAIN_LOG}" "${LOG_DIR}/healer.stdout.log" "${LOG_DIR}/healer.stderr.log"
elif [[ "${AUDIT_ONLY}" == "true" ]]; then
  PID_FILE="${AUDITOR_PID_FILE}"
  MAIN_LOG="${LOG_DIR}/auditor.log"
  rotate_log_if_needed "${MAIN_LOG}"
  rotate_log_if_needed "${LOG_DIR}/auditor.stdout.log"
  rotate_log_if_needed "${LOG_DIR}/auditor.stderr.log"
  touch "${MAIN_LOG}" "${LOG_DIR}/auditor.stdout.log" "${LOG_DIR}/auditor.stderr.log"
else
  PID_FILE="${CRAWLER_PID_FILE}"
  MAIN_LOG="${LOG_DIR}/crawler.log"
  rotate_log_if_needed "${MAIN_LOG}"
  rotate_log_if_needed "${LOG_DIR}/launchd.stdout.log"
  rotate_log_if_needed "${LOG_DIR}/launchd.stderr.log"
  touch "${MAIN_LOG}" "${LOG_DIR}/launchd.stdout.log" "${LOG_DIR}/launchd.stderr.log"
fi

log() {
  echo "[$(date "+%Y-%m-%d %H:%M:%S +08:00")] $*" | tee -a "${MAIN_LOG}"
}

# 安全讀取 .env 單一欄位（不使用 source，避免特殊字元或空白導致腳本崩潰）
read_env_var() {
  local key="$1"
  local default_val="${2:-}"
  local env_file="${PROJECT_DIR}/.env"
  if [[ ! -f "${env_file}" ]]; then
    echo "${default_val}"
    return
  fi
  local raw
  raw=$(grep -E "^[[:space:]]*${key}=" "${env_file}" | tail -n 1 | cut -d '=' -f 2- | tr -d '\r' || true)
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [[ "${raw}" == \"*\" && "${raw}" == *\" ]]; then
    raw="${raw:1:${#raw}-2}"
  elif [[ "${raw}" == \'*\' && "${raw}" == *\' ]]; then
    raw="${raw:1:${#raw}-2}"
  fi
  if [[ -z "${raw}" ]]; then
    echo "${default_val}"
  else
    echo "${raw}"
  fi
}

skip_if_other_lock_active() {
  local other_label="$1"
  local other_pid_file="$2"
  if [[ -f "${other_pid_file}" ]]; then
    local other_pid
    other_pid=$(cat "${other_pid_file}" 2>/dev/null || true)
    if [[ -n "${other_pid}" ]] && kill -0 "${other_pid}" 2>/dev/null; then
      log "[SKIP] ${other_label}仍在執行中 ($(basename "${other_pid_file}"), PID=${other_pid})，本次安全跳過。"
      exit 0
    fi
  fi
}

# --- 三向避讓檢查：crawler / auditor / healer 不可同時讀寫 JSON 狀態檔或執行 git ---
if [[ "${HEAL_MEDIA}" == "true" ]]; then
  skip_if_other_lock_active "全量爬蟲排程" "${CRAWLER_PID_FILE}"
  skip_if_other_lock_active "佇列排空排程" "${AUDITOR_PID_FILE}"
elif [[ "${AUDIT_ONLY}" == "true" ]]; then
  skip_if_other_lock_active "全量爬蟲排程" "${CRAWLER_PID_FILE}"
  skip_if_other_lock_active "缺圖巡邏排程" "${HEALER_PID_FILE}"
else
  skip_if_other_lock_active "佇列排空排程" "${AUDITOR_PID_FILE}"
  skip_if_other_lock_active "缺圖巡邏排程" "${HEALER_PID_FILE}"
fi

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

# 1. 執行排程爬蟲／佇列排空／缺圖巡邏
if [[ "${HEAL_MEDIA}" == "true" ]]; then
  log "=== 排程開始執行 [--heal-media] (PID=$$, Node=$(node -v 2>/dev/null || echo 'missing')) ==="
  if node src/cli/heal-media.js >> "${MAIN_LOG}" 2>&1; then
    log "✓ node src/cli/heal-media.js 執行成功"
  else
    log "✗ node src/cli/heal-media.js 發生錯誤，請檢查 ${MAIN_LOG}"
    exit 1
  fi
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && [[ -z "$(git status --porcelain web/data/ads.json web/media/ 2>/dev/null || true)" ]]; then
    log "[GIT] 本次缺圖巡邏無新補回媒體，略過稽核刷新與推送。"
    log "=== 排程執行結束 ==="
    exit 0
  fi
elif [[ "${AUDIT_ONLY}" == "true" ]]; then
  PENDING_COUNT="$(node -e "
    import fs from 'node:fs';
    try {
      const p = JSON.parse(fs.readFileSync('data/pending.json', 'utf8'));
      const items = p?.items && typeof p.items === 'object' ? Object.keys(p.items).length : 0;
      process.stdout.write(String(items));
    } catch {
      process.stdout.write('0');
    }
  " 2>/dev/null || echo '0')"
  if [[ "${PENDING_COUNT}" == "0" ]]; then
    log "[SKIP] 待審佇列 (data/pending.json) 目前為空 (0 筆)，略過本次排空與推送。"
    exit 0
  fi
  log "=== 排程開始執行 [--audit-only] (PID=$$, Node=$(node -v 2>/dev/null || echo 'missing'), pending=${PENDING_COUNT}) ==="
  if node src/cli/crawl.js --audit-only --drain-all >> "${MAIN_LOG}" 2>&1; then
    log "✓ node src/cli/crawl.js --audit-only --drain-all 執行成功"
  else
    log "✗ node src/cli/crawl.js --audit-only --drain-all 發生錯誤，請檢查 ${MAIN_LOG}"
    exit 1
  fi
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && [[ -z "$(git status --porcelain web/data/ads.json web/media/ data/pending.json data/pages.json data/rejected-ads.json 2>/dev/null || true)" ]]; then
    log "[GIT] 本次佇列排空無新審核異動，略過稽核刷新與推送。"
    log "=== 排程執行結束 ==="
    exit 0
  fi
else
  DRAIN_ALL_ON_SCHEDULE="$(read_env_var GEMINI_DRAIN_ALL_ON_SCHEDULE true)"
  DRAIN_ALL_LOWER="$(printf '%s' "${DRAIN_ALL_ON_SCHEDULE}" | tr '[:upper:]' '[:lower:]')"
  log "=== 排程開始執行 [full, drain_all=${DRAIN_ALL_LOWER}] (PID=$$, Node=$(node -v 2>/dev/null || echo 'missing')) ==="

  if [[ -z "${AUTO_SYNC_MOI:-}" ]]; then
    AUTO_SYNC_MOI="$(read_env_var AUTO_SYNC_MOI true)"
  fi
  AUTO_SYNC_MOI_LOWER="$(printf '%s' "${AUTO_SYNC_MOI}" | tr '[:upper:]' '[:lower:]')"
  if [[ -z "${MOI_SYNC_INTERVAL_DAYS:-}" ]]; then
    MOI_SYNC_INTERVAL_DAYS="$(read_env_var MOI_SYNC_INTERVAL_DAYS 7)"
  fi
  if ! [[ "${MOI_SYNC_INTERVAL_DAYS}" =~ ^[1-9][0-9]*$ ]]; then
    MOI_SYNC_INTERVAL_DAYS=7
  fi
  FORCE_MOI_SYNC_LOWER="$(printf '%s' "${FORCE_MOI_SYNC:-$(read_env_var FORCE_MOI_SYNC false)}" | tr '[:upper:]' '[:lower:]')"
  MOI_STAMP_FILE="${CACHE_DIR}/last-moi-sync-at.txt"
  if [[ "${AUTO_SYNC_MOI_LOWER}" != "false" ]]; then
    SHOULD_SYNC_MOI=false
    NOW_EPOCH="$(date +%s)"
    if [[ "${FORCE_MOI_SYNC_LOWER}" == "true" ]]; then
      SHOULD_SYNC_MOI=true
    elif [[ ! -f "${MOI_STAMP_FILE}" ]]; then
      SHOULD_SYNC_MOI=true
    else
      LAST_MOI_EPOCH="$(tr -d '[:space:]' < "${MOI_STAMP_FILE}" 2>/dev/null || true)"
      if ! [[ "${LAST_MOI_EPOCH}" =~ ^[0-9]+$ ]]; then
        SHOULD_SYNC_MOI=true
      else
        MOI_INTERVAL_SEC=$((MOI_SYNC_INTERVAL_DAYS * 86400))
        if (( NOW_EPOCH - 10#${LAST_MOI_EPOCH} >= MOI_INTERVAL_SEC )); then
          SHOULD_SYNC_MOI=true
        fi
      fi
    fi

    if [[ "${SHOULD_SYNC_MOI}" == "true" ]]; then
      log "[MOI] 執行每週自動內政部備查清冊同步 (sync-moi)..."
      if node src/cli/sync-moi.js >> "${MAIN_LOG}" 2>&1; then
        date +%s > "${MOI_STAMP_FILE}"
        log "✓ [MOI] 備查清冊同步完成"
      else
        log "⚠ [MOI] 備查清冊同步失敗，將保留上次時間戳於下次排程自動重試"
      fi
    fi
  fi

  if [[ "${DRAIN_ALL_LOWER}" != "false" ]]; then
    if node src/cli/crawl.js --drain-all >> "${MAIN_LOG}" 2>&1; then
      log "✓ node src/cli/crawl.js --drain-all 執行成功"
    else
      log "✗ node src/cli/crawl.js --drain-all 發生錯誤，請檢查 ${MAIN_LOG}"
      exit 1
    fi
  else
    if npm run crawl >> "${MAIN_LOG}" 2>&1; then
      log "✓ npm run crawl 執行成功"
    else
      log "✗ npm run crawl 發生錯誤，請檢查 ${MAIN_LOG}"
      exit 1
    fi
  fi
fi

# 2. 更新覆蓋率與完整性稽核資訊至 web/data/meta.json（含自動清理）
if npm run audit -- --fix >> "${MAIN_LOG}" 2>&1; then
  log "✓ npm run audit -- --fix 稽核通過"
else
  log "⚠ npm run audit -- --fix 發現異常（仍保留資料並於 Log 紀錄）"
fi

# 3. 自動 git commit & push 更新 GitHub Pages
AUTO_PUSH="$(read_env_var AUTO_GIT_PUSH true)"
GIT_BRANCH="$(read_env_var GIT_BRANCH main)"
ENV_GH_TOKEN="$(read_env_var GH_TOKEN "")"
if [[ -z "${ENV_GH_TOKEN}" ]]; then
  ENV_GH_TOKEN="$(read_env_var GITHUB_TOKEN "")"
fi
if [[ -n "${ENV_GH_TOKEN}" ]]; then
  export GH_TOKEN="${ENV_GH_TOKEN}"
  export GITHUB_TOKEN="${ENV_GH_TOKEN}"
fi

if [[ "${AUTO_PUSH}" == "true" ]]; then
  log "[GIT] AUTO_GIT_PUSH=true，檢查資料變更..."

  # 補齊背景 launchd 可能缺少的 SSH_AUTH_SOCK 與 macOS Keychain SSH 金鑰
  if [[ -z "${SSH_AUTH_SOCK:-}" ]] && command -v launchctl >/dev/null 2>&1; then
    LAUNCHD_SOCK="$(launchctl getenv SSH_AUTH_SOCK 2>/dev/null || true)"
    if [[ -n "${LAUNCHD_SOCK}" ]]; then
      export SSH_AUTH_SOCK="${LAUNCHD_SOCK}"
    fi
  fi
  if command -v ssh-add >/dev/null 2>&1; then
    ssh-add --apple-load-keychain >/dev/null 2>&1 || true
  fi

  # 確保背景 git commit 不會因缺少 user.name / user.email 失敗
  if [[ -z "$(git config user.name || true)" ]]; then
    LAST_AUTHOR_NAME="$(git log -1 --format='%an' 2>/dev/null || echo 'Taichung Ad Tracker Bot')"
    git config user.name "${LAST_AUTHOR_NAME:-Taichung Ad Tracker Bot}"
  fi
  if [[ -z "$(git config user.email || true)" ]]; then
    LAST_AUTHOR_EMAIL="$(git log -1 --format='%ae' 2>/dev/null || echo 'bot@users.noreply.github.com')"
    git config user.email "${LAST_AUTHOR_EMAIL:-bot@users.noreply.github.com}"
  fi

  git add web/data/ web/media/ data/pages.json data/pending.json data/rejected-ads.json data/discovery-state.json data/seeds/ 2>/dev/null || true

  if git diff --cached --quiet; then
    log "[GIT] 無新資料變更，略過 commit / push。"
  else
    COMMIT_TS=$(date "+%Y-%m-%d %H:%M +08:00")
    if [[ "${HEAL_MEDIA}" == "true" ]]; then
      COMMIT_MSG="chore(data): scheduled Taichung media heal (${COMMIT_TS})"
    elif [[ "${AUDIT_ONLY}" == "true" ]]; then
      COMMIT_MSG="chore(data): scheduled Taichung pending audit drain (${COMMIT_TS})"
    else
      COMMIT_MSG="chore(data): scheduled Taichung ad sync (${COMMIT_TS})"
    fi
    git commit -m "${COMMIT_MSG}" >> "${MAIN_LOG}" 2>&1

    # 先自動同步遠端最新程式碼，避免 non-fast-forward 推送失敗
    # 注意：git rebase 語意中 -X theirs 會保留本地正在 replay 的 commit 修改
    if ! git pull --rebase --autostash -X theirs origin "${GIT_BRANCH}" >> "${MAIN_LOG}" 2>&1; then
      log "[WARN] git pull --rebase 發生衝突或網路異常，嘗試中止 rebase 後直接推送..."
      git rebase --abort >/dev/null 2>&1 || true
    fi

    # 推送（若已安裝 gh CLI 則自動掛載 gh git-credential 作為備援憑證）
    PUSH_OK=false
    if git push origin "${GIT_BRANCH}" >> "${MAIN_LOG}" 2>&1; then
      PUSH_OK=true
    elif command -v gh >/dev/null 2>&1 && git -c "credential.helper=!$(command -v gh) auth git-credential" push origin "${GIT_BRANCH}" >> "${MAIN_LOG}" 2>&1; then
      PUSH_OK=true
    fi

    if [[ "${PUSH_OK}" == "true" ]]; then
      log "✓ 已自動推送至 origin/${GIT_BRANCH}，GitHub Actions 約 1 分鐘內完成儀表板更新。"
    else
      log "✗ git push 失敗（背景排程缺少 GitHub 推送憑證或網路連線異常）。請執行 npm run setup-schedule 檢測並綁定憑證。"
      exit 1
    fi
  fi
else
  log "[GIT] AUTO_GIT_PUSH=false，已略過自動推送。"
fi

log "=== 排程執行結束 ==="
