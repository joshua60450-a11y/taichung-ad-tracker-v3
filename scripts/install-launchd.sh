#!/usr/bin/env bash
set -euo pipefail

# 安裝 macOS launchd 排程（每日台灣時間 11:00 與 17:30）

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
NODE_BIN_DIR="$(dirname "$(command -v node)")"

PLIST_TEMPLATE="${PROJECT_DIR}/launchd/com.taichung.adtracker.plist.template"
PLIST_DEST="${HOME}/Library/LaunchAgents/com.taichung.adtracker.plist"

mkdir -p "${HOME}/Library/LaunchAgents" "${PROJECT_DIR}/logs"
chmod +x "${PROJECT_DIR}/scripts/run-scheduled.sh"

sed \
  -e "s|__PROJECT_DIR__|${PROJECT_DIR}|g" \
  -e "s|__NODE_BIN_DIR__|${NODE_BIN_DIR}|g" \
  "${PLIST_TEMPLATE}" > "${PLIST_DEST}"

launchctl unload "${PLIST_DEST}" 2>/dev/null || true
launchctl load -w "${PLIST_DEST}"

echo "✓ 已成功安裝並啟用 macOS launchd 排程：${PLIST_DEST}"
echo "  排程時間：每日台灣時間 11:00 與 17:30"
echo "  立即測試執行：launchctl start com.taichung.adtracker"
echo "  檢視執行狀態：launchctl list | grep com.taichung.adtracker"
echo "  檢視執行日誌：tail -f ${PROJECT_DIR}/logs/crawler.log"
