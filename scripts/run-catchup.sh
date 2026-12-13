#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# 台中新建案 Meta 付費廣告追蹤系統 — 一鍵完整補抓與待審佇列排空腳本 (Catchup)
# 用法：
#   bash scripts/run-catchup.sh             執行完整補抓、排空 pending.json、升級雙排程並推送 GitHub Pages
#   bash scripts/run-catchup.sh --no-push   執行上述全部流程但不 commit / push 遠端
# ==============================================================================

export TZ="Asia/Taipei"
export GIT_TERMINAL_PROMPT=0

NO_PUSH=false
for arg in "$@"; do
  case "${arg}" in
    --no-push)
      NO_PUSH=true
      ;;
    --help|-h)
      echo "用法：bash scripts/run-catchup.sh [--no-push]"
      exit 0
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

if [[ -z "${HOME:-}" ]]; then
  HOME="$(cd ~ && pwd)"
  export HOME
fi
export PATH="${PATH}:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

LOG_DIR="${PROJECT_DIR}/logs"
CACHE_DIR="${PROJECT_DIR}/.cache"
CRAWLER_PID_FILE="${CACHE_DIR}/crawler.pid"
AUDITOR_PID_FILE="${CACHE_DIR}/auditor.pid"
mkdir -p "${LOG_DIR}" "${CACHE_DIR}"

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

# --- 防與背景 launchd 排程衝突 ---
for active_lock in "${CRAWLER_PID_FILE}" "${AUDITOR_PID_FILE}"; do
  if [[ -f "${active_lock}" ]]; then
    EXISTING_PID=$(cat "${active_lock}" 2>/dev/null || true)
    if [[ -n "${EXISTING_PID}" ]] && kill -0 "${EXISTING_PID}" 2>/dev/null; then
      echo "✗ 偵測到背景排程仍在執行中 (${active_lock}, PID=${EXISTING_PID})，請等待完成後再執行 catchup。" >&2
      exit 1
    else
      rm -f "${active_lock}"
    fi
  fi
done

echo $$ > "${CRAWLER_PID_FILE}"
cleanup() {
  rm -f "${CRAWLER_PID_FILE}"
}
trap cleanup EXIT INT TERM

GIT_BRANCH="$(read_env_var GIT_BRANCH main)"
AUTO_PUSH="$(read_env_var AUTO_GIT_PUSH true)"

echo "=============================================================="
echo " 台中新建案 Meta 廣告追蹤系統 — 一鍵完整補抓與排空作業"
echo "=============================================================="

echo ""
echo "[1/9] 檢查工作區並同步最新遠端程式碼 (git pull --rebase)..."
if [[ -z "$(git status --porcelain 2>/dev/null || true)" ]]; then
  if git remote get-url origin >/dev/null 2>&1; then
    if git pull --rebase origin "${GIT_BRANCH}"; then
      echo "  ✓ 已同步 origin/${GIT_BRANCH}"
    else
      git rebase --abort >/dev/null 2>&1 || true
      echo "  ⚠ git pull --rebase 無法完成（可能處於離線或分支分歧），略過並繼續執行"
    fi
  else
    echo "  （未設定 origin 遠端，略過 git pull）"
  fi
else
  echo "  ⚠ 工作區有未提交變更，安全略過 git pull --rebase"
fi

echo ""
echo "[2/9] 檢查 npm 相依套件 (node_modules)..."
if [[ ! -d "${PROJECT_DIR}/node_modules" ]]; then
  echo "  未偵測到 node_modules，正在執行 npm ci..."
  npm ci
  echo "  ✓ npm ci 安裝完成"
else
  echo "  ✓ node_modules 已存在"
fi

echo ""
echo "[3/9] 同步內政部預售屋備查清冊 (MOI)..."
if [[ -f "${PROJECT_DIR}/src/cli/sync-moi.js" ]]; then
  node src/cli/sync-moi.js --optional
  echo "  ✓ MOI 同步檢查完成"
else
  echo "  （未偵測到 src/cli/sync-moi.js，安全略過）"
fi

echo ""
echo "[4/9] 執行前置資料清理與完整性稽核 (npm run audit -- --fix)..."
if npm run audit -- --fix; then
  echo "  ✓ 前置稽核通過"
else
  echo "  ⚠ 前置稽核回報異常（將繼續執行補抓與排空流程）"
fi

echo ""
echo "[5/9] 優先補抓指定建案粉專：寶唐植未來 (595175873683310)..."
node src/cli/crawl.js --page 595175873683310

echo ""
echo "[6/9] 循環排空 data/pending.json 待審佇列至 0..."
node src/cli/crawl.js --audit-only --drain-all

echo ""
echo "[7/9] 執行最終資料完整性稽核與 meta.json 更新 (npm run audit -- --fix)..."
if npm run audit -- --fix; then
  echo "  ✓ 最終稽核通過"
else
  echo "  ⚠ 最終稽核仍有異常項目，請查看上方輸出"
fi

echo ""
echo "[8/9] 安裝並重載新版雙 launchd 排程 (每日全量 + 4x/日佇列排空)..."
bash "${PROJECT_DIR}/scripts/install-launchd.sh"

echo ""
echo "[9/9] 檢查資料變更並推送至 GitHub Pages..."
if [[ "${NO_PUSH}" == "true" ]]; then
  echo "  [GIT] 已指定 --no-push，保留變更於本機（未執行 commit / push）。"
elif [[ "${AUTO_PUSH}" != "true" ]]; then
  echo "  [GIT] AUTO_GIT_PUSH=${AUTO_PUSH}（非 true），略過自動 commit / push。"
else
  ENV_GH_TOKEN="$(read_env_var GH_TOKEN "")"
  if [[ -z "${ENV_GH_TOKEN}" ]]; then
    ENV_GH_TOKEN="$(read_env_var GITHUB_TOKEN "")"
  fi
  if [[ -n "${ENV_GH_TOKEN}" ]]; then
    export GH_TOKEN="${ENV_GH_TOKEN}"
    export GITHUB_TOKEN="${ENV_GH_TOKEN}"
  fi

  if [[ -z "${SSH_AUTH_SOCK:-}" ]] && command -v launchctl >/dev/null 2>&1; then
    LAUNCHD_SOCK="$(launchctl getenv SSH_AUTH_SOCK 2>/dev/null || true)"
    if [[ -n "${LAUNCHD_SOCK}" ]]; then
      export SSH_AUTH_SOCK="${LAUNCHD_SOCK}"
    fi
  fi
  if command -v ssh-add >/dev/null 2>&1; then
    ssh-add --apple-load-keychain >/dev/null 2>&1 || true
  fi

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
    echo "  [GIT] 無新資料變更，略過 commit / push。"
  else
    COMMIT_TS=$(date "+%Y-%m-%d %H:%M +08:00")
    git commit -m "chore(data): catchup sync & pending drain (${COMMIT_TS})"

    if ! git pull --rebase --autostash -X ours origin "${GIT_BRANCH}"; then
      echo "  [WARN] git pull --rebase 發生衝突或網路異常，嘗試中止 rebase 後直接推送..."
      git rebase --abort >/dev/null 2>&1 || true
    fi

    PUSH_OK=false
    if git push origin "${GIT_BRANCH}"; then
      PUSH_OK=true
    elif command -v gh >/dev/null 2>&1 && git -c "credential.helper=!$(command -v gh) auth git-credential" push origin "${GIT_BRANCH}"; then
      PUSH_OK=true
    fi

    if [[ "${PUSH_OK}" == "true" ]]; then
      echo "  ✓ 已成功推送至 origin/${GIT_BRANCH}，GitHub Actions 約 1 分鐘內完成儀表板更新。"
    else
      echo "  ✗ git push 失敗，請確認 GitHub 憑證或網路連線。" >&2
      exit 1
    fi
  fi
fi

echo ""
echo "=== 一鍵 Catchup 全部完成 ==="
