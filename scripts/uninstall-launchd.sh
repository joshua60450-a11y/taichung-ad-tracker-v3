#!/usr/bin/env bash
set -euo pipefail

LABELS=("com.taichung.adtracker" "com.taichung.adtracker.auditor" "com.taichung.adtracker.healer")
USER_UID="$(id -u)"

for LABEL in "${LABELS[@]}"; do
  PLIST_DEST="${HOME}/Library/LaunchAgents/${LABEL}.plist"

  if [[ "$(uname -s)" == "Darwin" ]]; then
    launchctl bootout "gui/${USER_UID}/${LABEL}" >/dev/null 2>&1 || true
    launchctl bootout "gui/${USER_UID}" "${PLIST_DEST}" >/dev/null 2>&1 || true
    launchctl unload "${PLIST_DEST}" >/dev/null 2>&1 || true
  fi

  if [[ -f "${PLIST_DEST}" ]]; then
    rm -f "${PLIST_DEST}"
    echo "✓ 已停止並移除 macOS launchd 排程：${PLIST_DEST}"
  else
    echo "尚未安裝排程檔：${PLIST_DEST}"
  fi
done
