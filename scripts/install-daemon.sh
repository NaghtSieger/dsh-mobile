#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

LABEL="com.local.dsh-mobile"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/${LABEL}.plist"
DATA_DIR="${DSH_MOBILE_DATA_DIR:-${HOME}/.dsh-mobile}"
LOG_DIR="${DATA_DIR}/logs"
PORT="${DSH_MOBILE_PORT:-47910}"
HOST="${DSH_MOBILE_HOST:-0.0.0.0}"
DRY_RUN=0
DO_BUILD=0

usage() {
  cat <<'EOF'
DSH Mobile — macOS LaunchAgent 后台常驻服务安装器

用法:
  ./scripts/install-daemon.sh [选项]

选项:
  --port <port>   监听端口 (默认: 47910 或 $DSH_MOBILE_PORT)
  --host <host>   监听地址 (默认: 0.0.0.0 或 $DSH_MOBILE_HOST)
  --build         安装前自动执行 npm run build:server
  --dry-run       仅生成并校验 plist 内容，不写入 ~/Library/LaunchAgents 也不加载 launchd
  -h, --help      显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      PORT="${2:?缺少 --port 参数}"
      shift 2
      ;;
    --host)
      HOST="${2:?缺少 --host 参数}"
      shift 2
      ;;
    --build)
      DO_BUILD=1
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

NODE_BIN=""
if [[ -x "/opt/homebrew/bin/node" ]]; then
  NODE_BIN="/opt/homebrew/bin/node"
elif [[ -x "/usr/local/bin/node" ]]; then
  NODE_BIN="/usr/local/bin/node"
else
  NODE_BIN="$(command -v node || true)"
fi

if [[ -z "${NODE_BIN}" ]]; then
  echo "[DSH Mobile] 未找到 node 可执行文件，请先安装 Node.js 22+。" >&2
  exit 1
fi

SERVER_ENTRY="${PROJECT_DIR}/server/dist/index.js"
if [[ "${DO_BUILD}" -eq 1 && "${DRY_RUN}" -eq 0 ]]; then
  echo "[DSH Mobile] 正在构建服务端..."
  (cd "${PROJECT_DIR}" && npm run build:server)
fi

if [[ "${DRY_RUN}" -eq 0 && ! -f "${SERVER_ENTRY}" ]]; then
  echo "[DSH Mobile] 未找到编译后的服务端入口: ${SERVER_ENTRY}" >&2
  echo "请先运行 npm run build:server，或传入 --build 参数。" >&2
  exit 1
fi

LAUNCHD_PATH="${HOME}/.local/bin:${HOME}/.dsh/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

render_plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${SERVER_ENTRY}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>PATH</key>
    <string>${LAUNCHD_PATH}</string>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>DSH_MOBILE_HOST</key>
    <string>${HOST}</string>
    <key>DSH_MOBILE_PORT</key>
    <string>${PORT}</string>
    <key>DSH_MOBILE_DATA_DIR</key>
    <string>${DATA_DIR}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>
</dict>
</plist>
EOF
}

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] 目标 plist: ${PLIST_PATH}"
  echo "[dry-run] 使用 Node : ${NODE_BIN}"
  echo "[dry-run] 服务入口  : ${SERVER_ENTRY}"
  echo ""
  PLIST_CONTENT="$(render_plist)"
  echo "${PLIST_CONTENT}"
  echo ""
  if command -v plutil >/dev/null 2>&1; then
    echo "${PLIST_CONTENT}" | plutil -lint -
  fi
  exit 0
fi

mkdir -p "${PLIST_DIR}" "${LOG_DIR}"
render_plist > "${PLIST_PATH}"

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "${PLIST_PATH}"
fi

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

echo ""
echo "[DSH Mobile] LaunchAgent 已安装并启动！"
echo "  Label : ${LABEL}"
echo "  Plist : ${PLIST_PATH}"
echo "  监听  : http://${HOST}:${PORT}"
echo "  日志  : ${LOG_DIR}/stdout.log"
echo "  错误  : ${LOG_DIR}/stderr.log"
echo ""
echo "常用管理命令："
echo "  查看状态 : launchctl print gui/${UID_NUM}/${LABEL} | head -n 30"
echo "  查看日志 : tail -f \"${LOG_DIR}/stdout.log\" \"${LOG_DIR}/stderr.log\""
echo "  卸载服务 : ./scripts/uninstall-daemon.sh"
