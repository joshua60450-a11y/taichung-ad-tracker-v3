#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# 一鍵設定 `.env` (AUTO_GIT_PUSH=true) + 檢測背景憑證/權限 + 安裝 macOS launchd 排程
# 支援參數：
#   --run-now   安裝完成後立即觸發一次背景排程並確認啟動成功
# ==============================================================================

RUN_NOW=false
for arg in "$@"; do
  if [[ "${arg}" == "--run-now" ]]; then
    RUN_NOW=true
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

HOME_DIR="${HOME:-$(cd ~ && pwd)}"
USER_NAME="$(id -un)"
USER_UID="$(id -u)"
LABEL="com.taichung.adtracker"

echo "=== [1/5] 設定 .env 自動推送 (AUTO_GIT_PUSH=true) ==="
ENV_FILE="${PROJECT_DIR}/.env"
if [[ ! -f "${ENV_FILE}" ]]; then
  cp "${PROJECT_DIR}/.env.example" "${ENV_FILE}"
  echo "  已從 .env.example 建立 .env"
fi

upsert_env_key() {
  local key="$1"
  local val="$2"
  if grep -qE "^[[:space:]]*${key}=" "${ENV_FILE}"; then
    # macOS BSD sed 與 GNU sed 相容寫法
    local tmp_env="${ENV_FILE}.tmp.$$"
    sed -E "s|^[[:space:]]*${key}=.*|${key}=${val}|" "${ENV_FILE}" > "${tmp_env}"
    mv "${tmp_env}" "${ENV_FILE}"
  else
    printf "\n%s=%s\n" "${key}" "${val}" >> "${ENV_FILE}"
  fi
}

upsert_env_key "AUTO_GIT_PUSH" "true"
upsert_env_key "GIT_BRANCH" "main"
echo "  ✓ 已確認 .env 內 AUTO_GIT_PUSH=true 與 GIT_BRANCH=main"

GEMINI_VAL="$(grep -E '^[[:space:]]*GEMINI_API_KEY=' "${ENV_FILE}" | tail -n 1 | cut -d '=' -f 2- | tr -d ' "\r' || true)"
if [[ -z "${GEMINI_VAL}" || "${GEMINI_VAL}" == "your_gemini_api_key_here" ]]; then
  echo "  ⚠ 提醒：.env 內的 GEMINI_API_KEY 尚未填入真實金鑰，請記得填寫後才能進行 Layer 3 AI 審核。"
else
  echo "  ✓ 已偵測到 GEMINI_API_KEY"
fi

echo ""
echo "=== [2/5] 檢查並綁定背景 Git 推送憑證與身分 ==="
if [[ -z "$(git config user.name || true)" ]]; then
  LAST_NAME="$(git log -1 --format='%an' 2>/dev/null || echo "${USER_NAME}")"
  git config user.name "${LAST_NAME}"
fi
if [[ -z "$(git config user.email || true)" ]]; then
  LAST_EMAIL="$(git log -1 --format='%ae' 2>/dev/null || echo "${USER_NAME}@users.noreply.github.com")"
  git config user.email "${LAST_EMAIL}"
fi
echo "  ✓ Git 提交身分：$(git config user.name) <$(git config user.email)>"

REMOTE_URL="$(git remote get-url origin 2>/dev/null || true)"
echo "  Git 遠端網址：${REMOTE_URL}"

# 若使用者使用 HTTPS 且裝有已登入的 gh CLI，自動綁定 git credential helper 供背景排程使用
if [[ "${REMOTE_URL}" == https://* ]] && command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then
    gh auth setup-git >/dev/null 2>&1 || true
    echo "  ✓ 已自動綁定 GitHub CLI (gh auth setup-git) 憑證供背景排程使用"
  fi
fi

# 若使用 SSH，嘗試將金鑰載入 macOS Apple Keychain
if [[ "${REMOTE_URL}" == git@* || "${REMOTE_URL}" == ssh://* ]] && command -v ssh-add >/dev/null 2>&1; then
  ssh-add --apple-use-keychain >/dev/null 2>&1 || true
fi

if GIT_TERMINAL_PROMPT=0 git push --dry-run origin main >/dev/null 2>&1; then
  echo "  ✓ 背景免密碼 git push 憑證測試通過！"
else
  echo "  ⚠ 背景免密碼 git push 測試未通過！"
  echo "    請於終端機執行一次以下任一方式儲存憑證到 macOS Keychain："
  echo "    - 方式 A（推薦）：gh auth login && gh auth setup-git"
  echo "    - 方式 B：手動執行一次 git push origin main 並輸入帳號 / Personal Access Token"
fi

echo ""
echo "=== [3/5] 檢查 Playwright Chromium 瀏覽器環境 ==="
if node -e "import('playwright').then(async p => { const fs = await import('node:fs'); process.exit(fs.existsSync(p.chromium.executablePath()) ? 0 : 2); }).catch(() => process.exit(2));" 2>/dev/null; then
  echo "  ✓ Playwright Chromium 已就緒"
else
  echo "  正在自動安裝 Playwright Chromium..."
  npx playwright install chromium
  echo "  ✓ Playwright Chromium 安裝完成"
fi

echo ""
echo "=== [4/5] 檢查目錄權限與預建日誌檔 ==="
case "${PROJECT_DIR}" in
  */Desktop/*|*/Documents/*|*/Downloads/*)
    echo "  ⚠ 注意：專案位於受 macOS 隱私保護的資料夾 (${PROJECT_DIR})。"
    echo "    若背景排程出現 Operation not permitted，請建議搬移至 ${HOME_DIR}/taichung-ad-tracker-v3"
    ;;
  *)
    echo "  ✓ 專案路徑 (${PROJECT_DIR}) 不受 macOS Desktop/Documents 權限阻擋"
    ;;
esac

mkdir -p "${HOME_DIR}/Library/LaunchAgents" "${PROJECT_DIR}/logs" "${PROJECT_DIR}/.cache"
touch "${PROJECT_DIR}/logs/crawler.log" \
      "${PROJECT_DIR}/logs/auditor.log" \
      "${PROJECT_DIR}/logs/healer.log" \
      "${PROJECT_DIR}/logs/launchd.stdout.log" \
      "${PROJECT_DIR}/logs/launchd.stderr.log" \
      "${PROJECT_DIR}/logs/auditor.stdout.log" \
      "${PROJECT_DIR}/logs/auditor.stderr.log" \
      "${PROJECT_DIR}/logs/healer.stdout.log" \
      "${PROJECT_DIR}/logs/healer.stderr.log"
chmod +x "${PROJECT_DIR}/scripts/"*.sh
echo "  ✓ 已建立 logs/crawler.log、logs/auditor.log、logs/healer.log 與執行權限"

echo ""
echo "=== [5/5] 安裝並啟用 macOS launchd 三排程 ==="
# 收集 node / npm / git / gh 所在目錄寫入 launchd PATH（相容 nvm / fnm / volta / homebrew）
EXTRA_PATHS=""
for tool in node npm git gh; do
  if command -v "${tool}" >/dev/null 2>&1; then
    tool_dir="$(dirname "$(command -v "${tool}")")"
    case ":${EXTRA_PATHS}:" in
      *":${tool_dir}:"*) ;;
      *) EXTRA_PATHS="${EXTRA_PATHS:+${EXTRA_PATHS}:}${tool_dir}" ;;
    esac
  fi
done
EXTRA_PATHS="${EXTRA_PATHS:-/opt/homebrew/bin}"

AUDITOR_LABEL="com.taichung.adtracker.auditor"
HEALER_LABEL="com.taichung.adtracker.healer"

install_agent_plist() {
  local agent_label="$1"
  local plist_template="$2"
  local schedule_desc="$3"
  local plist_dest="${HOME_DIR}/Library/LaunchAgents/${agent_label}.plist"

  sed \
    -e "s|__PROJECT_DIR__|${PROJECT_DIR}|g" \
    -e "s|__HOME_DIR__|${HOME_DIR}|g" \
    -e "s|__USER_NAME__|${USER_NAME}|g" \
    -e "s|__EXTRA_PATHS__|${EXTRA_PATHS}|g" \
    "${plist_template}" > "${plist_dest}"

  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "${plist_dest}" >/dev/null
  fi

  if [[ "$(uname -s)" == "Darwin" ]]; then
    # 相容新版 macOS (bootout / enable / bootstrap) 與舊版 (unload / load)
    launchctl bootout "gui/${USER_UID}/${agent_label}" >/dev/null 2>&1 || true
    launchctl bootout "gui/${USER_UID}" "${plist_dest}" >/dev/null 2>&1 || true
    launchctl unload "${plist_dest}" >/dev/null 2>&1 || true

    launchctl enable "gui/${USER_UID}/${agent_label}" >/dev/null 2>&1 || true
    if ! launchctl bootstrap "gui/${USER_UID}" "${plist_dest}" >/dev/null 2>&1; then
      launchctl load -w "${plist_dest}"
    fi

    echo "  ✓ 已成功載入排程：${plist_dest}"
    echo "    執行時間：${schedule_desc}"
  else
    echo "  （非 macOS 環境，已產生 plist 設定檔：${plist_dest} — ${schedule_desc}）"
  fi
}

install_agent_plist \
  "${LABEL}" \
  "${PROJECT_DIR}/launchd/com.taichung.adtracker.plist.template" \
  "每日台灣時間 11:00、17:30 與 21:30（全量抓取＋排空待審佇列）"

install_agent_plist \
  "${AUDITOR_LABEL}" \
  "${PROJECT_DIR}/launchd/com.taichung.adtracker.auditor.plist.template" \
  "每日台灣時間 10:30、14:00、17:00 與 20:00（輕量 --audit-only --drain-all）"

install_agent_plist \
  "${HEALER_LABEL}" \
  "${PROJECT_DIR}/launchd/com.taichung.adtracker.healer.plist.template" \
  "每 2 小時一次（00:15～22:15 缺圖巡邏補抓 --heal-media）"

if [[ "$(uname -s)" == "Darwin" ]] && [[ "${RUN_NOW}" == "true" ]]; then
  echo ""
  echo "=== 正在立即啟動一次背景排程測試 (--run-now) ==="
  if ! launchctl kickstart -k "gui/${USER_UID}/${LABEL}" >/dev/null 2>&1; then
    launchctl start "${LABEL}"
  fi
  sleep 2
  if [[ -f "${PROJECT_DIR}/.cache/crawler.pid" ]]; then
    RUNNING_PID="$(cat "${PROJECT_DIR}/.cache/crawler.pid" 2>/dev/null || true)"
    echo "  ✓ 背景排程已成功啟動！(PID=${RUNNING_PID})"
  fi
  echo "  最近日誌輸出："
  tail -n 10 "${PROJECT_DIR}/logs/crawler.log" "${PROJECT_DIR}/logs/launchd.stderr.log" 2>/dev/null || true
fi

echo ""
echo "常用檢查指令（可直接複製貼上）："
echo "  npm run schedule:status   查看雙排程是否載入、是否正在跑、最新更新時間與日誌"
echo "  npm run schedule:logs     即時觀看爬蟲進度（按 Ctrl+C 結束觀看，不會中斷背景爬蟲）"
