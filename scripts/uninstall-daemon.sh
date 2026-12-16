#!/usr/bin/env bash
set -euo pipefail

LABEL="com.local.dsh-mobile"
PLIST_PATH="${HOME}/Library/LaunchAgents/${LABEL}.plist"
DATA_DIR="${DSH_MOBILE_DATA_DIR:-${HOME}/.dsh-mobile}"
DRY_RUN=0
PURGE_LOGS=0

usage() {
  cat <<'EOF'
DSH Mobile — macOS LaunchAgent 卸载工具

用法:
  ./scripts/uninstall-daemon.sh [选项]

选项:
  --purge-logs   同时清理 ~/.dsh-mobile/logs/ 日志文件（保留 auth.json 与主机配置）
  --dry-run      仅打印将执行的操作，不实际停止或删除文件
  -h, --help     显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --purge-logs)
      PURGE_LOGS=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[DSH Mobile] 未知参数: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[DSH Mobile] 此脚本仅支持 macOS LaunchAgent。" >&2
  exit 1
fi

UID_NUM="$(id -u)"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] launchctl bootout gui/${UID_NUM}/${LABEL}"
  echo "[dry-run] rm -f \"${PLIST_PATH}\""
  if [[ "${PURGE_LOGS}" -eq 1 ]]; then
    echo "[dry-run] rm -rf \"${DATA_DIR}/logs\""
  fi
  exit 0
fi

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true

if [[ -f "${PLIST_PATH}" ]]; then
  rm -f "${PLIST_PATH}"
  echo "[DSH Mobile] 已停止服务并移除 ${PLIST_PATH}"
else
  echo "[DSH Mobile] 未发现 ${PLIST_PATH}（已尝试执行 launchctl bootout）"
fi

if [[ "${PURGE_LOGS}" -eq 1 && -d "${DATA_DIR}/logs" ]]; then
  rm -rf "${DATA_DIR}/logs"
  echo "[DSH Mobile] 已清理日志目录 ${DATA_DIR}/logs"
fi

echo "[DSH Mobile] 数据与凭据文件保留在 ${DATA_DIR} 中。"
