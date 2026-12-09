#!/usr/bin/env bash
set -euo pipefail

PLIST_DEST="${HOME}/Library/LaunchAgents/com.taichung.adtracker.plist"

if [[ -f "${PLIST_DEST}" ]]; then
  launchctl unload "${PLIST_DEST}" 2>/dev/null || true
  rm -f "${PLIST_DEST}"
  echo "✓ 已停止並移除 macOS launchd 排程：${PLIST_DEST}"
else
  echo "尚未安裝排程檔：${PLIST_DEST}"
fi
