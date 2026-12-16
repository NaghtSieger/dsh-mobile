#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SERVICE_NAME="dsh-mobile.service"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_PATH="$UNIT_DIR/$SERVICE_NAME"
DATA_DIR="${DSH_MOBILE_DATA_DIR:-$HOME/.dsh-mobile}"
LOG_DIR="$DATA_DIR/logs"

PORT="${DSH_MOBILE_PORT:-47910}"
HOST="${DSH_MOBILE_HOST:-127.0.0.1}"
NODE_BIN="$(command -v node || echo /usr/bin/node)"
FULL_PATH="$HOME/.local/bin:$HOME/.dsh/bin:/usr/local/bin:/usr/bin:/bin"
DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
fi

if [[ ! -f "$PROJECT_DIR/server/dist/index.js" && "$DRY_RUN" -eq 0 ]]; then
  echo "[ENDLINK] Missing $PROJECT_DIR/server/dist/index.js. Run 'npm run build' first." >&2
  exit 1
fi

mkdir -p "$UNIT_DIR" "$LOG_DIR"

UNIT_CONTENT="$(cat <<EOF
[Unit]
Description=ENDLINK · DeepSeek Harness Mobile & Web Console Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory="$PROJECT_DIR"
ExecStart="$NODE_BIN" "$PROJECT_DIR/server/dist/index.js"
Restart=always
RestartSec=3
Environment=NODE_ENV=production
Environment=DSH_MOBILE_PORT=$PORT
Environment=DSH_MOBILE_HOST=$HOST
Environment=DSH_MOBILE_DATA_DIR=$DATA_DIR
Environment=PATH=$FULL_PATH
StandardOutput=append:$LOG_DIR/server.out.log
StandardError=append:$LOG_DIR/server.err.log

[Install]
WantedBy=default.target
EOF
)"

if [[ "$DRY_RUN" -eq 1 ]]; then
  printf '%s\n' "$UNIT_CONTENT"
  exit 0
fi

printf '%s\n' "$UNIT_CONTENT" > "$UNIT_PATH"

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
systemctl --user restart "$SERVICE_NAME"
sleep 1
systemctl --user --no-pager -l status "$SERVICE_NAME" | head -n 20
