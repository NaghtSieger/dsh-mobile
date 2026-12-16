#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SERVICE_NAME="dsh-mobile.service"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_PATH="$UNIT_DIR/$SERVICE_NAME"
LOG_DIR="$HOME/.dsh-mobile/logs"

PORT="${DSH_MOBILE_PORT:-47910}"
HOST="${DSH_MOBILE_HOST:-127.0.0.1}"
NODE_BIN="$(command -v node || echo /usr/bin/node)"
FULL_PATH="$HOME/.local/bin:$HOME/.dsh/bin:/usr/local/bin:/usr/bin:/bin"

mkdir -p "$UNIT_DIR" "$LOG_DIR"

cat > "$UNIT_PATH" <<EOF
[Unit]
Description=DSH Mobile Full-Featured DeepSeek Harness BFF Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$PROJECT_DIR
ExecStart=$NODE_BIN $PROJECT_DIR/server/dist/index.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
Environment=DSH_MOBILE_PORT=$PORT
Environment=DSH_MOBILE_HOST=$HOST
Environment=PATH=$FULL_PATH
StandardOutput=append:$LOG_DIR/server.out.log
StandardError=append:$LOG_DIR/server.err.log

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
systemctl --user restart "$SERVICE_NAME"
sleep 1
systemctl --user --no-pager -l status "$SERVICE_NAME" | head -n 20
