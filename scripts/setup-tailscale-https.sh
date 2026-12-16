#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

LOCAL_PORT="${DSH_MOBILE_PORT:-47910}"
REQUESTED_HTTPS_PORT="${DSH_MOBILE_HTTPS_PORT:-}"
DRY_RUN=0
FORCE=0
STATUS_ONLY=0
TURN_OFF=0

usage() {
  cat <<'EOF'
DSH Mobile — Tailscale HTTPS 零证书自动配置工具

用法:
  ./scripts/setup-tailscale-https.sh [选项]

选项:
  --port <port>        本机 DSH Mobile HTTP 监听端口 (默认: 47910 或 $DSH_MOBILE_PORT)
  --https-port <port>  指定 Tailscale HTTPS 暴露端口 (默认自动: 优先 443，冲突则自动选用 8443/10000/8444)
  --force              即使指定 HTTPS 端口已被其他服务占用，仍强制覆盖
  --dry-run            仅检测并打印将执行的命令与目标 URL，不修改当前 Tailscale Serve 配置
  --status             查看当前 Tailscale Serve 状态与已绑定的 DSH Mobile 地址
  --off                关闭 DSH Mobile 对应的 Tailscale Serve HTTPS 端口（不影响其他服务）
  -h, --help           显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      LOCAL_PORT="${2:?缺少 --port 参数}"
      shift 2
      ;;
    --https-port)
      REQUESTED_HTTPS_PORT="${2:?缺少 --https-port 参数}"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --status)
      STATUS_ONLY=1
      shift
      ;;
    --off)
      TURN_OFF=1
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

if ! command -v tailscale >/dev/null 2>&1; then
  echo "[DSH Mobile] 未找到 tailscale 命令，请先安装并登录 Tailscale。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[DSH Mobile] 未找到 node 命令，请先安装 Node.js 22+。" >&2
  exit 1
fi

TS_STATUS_JSON="$(tailscale status --json 2>/dev/null || true)"
if [[ -z "${TS_STATUS_JSON}" ]]; then
  echo "[DSH Mobile] 无法获取 tailscale status，请确认 Tailscale 客户端正在运行。" >&2
  exit 1
fi

SERVE_STATUS_JSON="$(tailscale serve status --json 2>/dev/null || echo '{}')"

# Inspect Tailscale state & existing serve bindings via Node (injection-safe line read, no eval)
_TS_PARSE_OUT="$(
  TS_STATUS_JSON="${TS_STATUS_JSON}" \
  SERVE_STATUS_JSON="${SERVE_STATUS_JSON}" \
  LOCAL_PORT="${LOCAL_PORT}" \
  REQUESTED_HTTPS_PORT="${REQUESTED_HTTPS_PORT}" \
  node -e '
    const ts = JSON.parse(process.env.TS_STATUS_JSON || "{}");
    let serve = {};
    try { serve = JSON.parse(process.env.SERVE_STATUS_JSON || "{}"); } catch {}
    const localPort = String(process.env.LOCAL_PORT || "47910");
    const reqPort = String(process.env.REQUESTED_HTTPS_PORT || "").trim();

    const state = ts.BackendState || "Unknown";
    const dnsName = String(ts.Self?.DNSName || "").replace(/\.+$/, "");
    const tsIp = (ts.Self?.TailscaleIPs || []).find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || "";

    const web = (serve && typeof serve.Web === "object" && serve.Web) ? serve.Web : {};
    const tcp = (serve && typeof serve.TCP === "object" && serve.TCP) ? serve.TCP : {};
    const targetRe = new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${localPort}(/|$)`);

    const occupied = {};
    let existingOurPort = "";

    for (const [hostPort, cfg] of Object.entries(web)) {
      const idx = hostPort.lastIndexOf(":");
      if (idx === -1) continue;
      const p = hostPort.slice(idx + 1);
      const proxy = cfg?.Handlers?.["/"]?.Proxy || "(custom handler)";
      occupied[p] = proxy;
      if (tcp[p]?.HTTPS && targetRe.test(proxy)) {
        existingOurPort = p;
      }
    }
    for (const p of Object.keys(tcp)) {
      if (!occupied[p]) occupied[p] = "(tcp/serve listener)";
    }

    let chosenPort = reqPort;
    let conflictPort = "";
    let conflictTarget = "";

    if (!chosenPort) {
      if (existingOurPort) {
        chosenPort = existingOurPort;
      } else if (!occupied["443"]) {
        chosenPort = "443";
      } else {
        conflictPort = "443";
        conflictTarget = occupied["443"];
        const candidates = ["8443", "10000", "8444", "8445", "9443"];
        chosenPort = candidates.find((p) => !occupied[p]) || "8443";
      }
    } else if (occupied[chosenPort] && !targetRe.test(occupied[chosenPort])) {
      conflictPort = chosenPort;
      conflictTarget = occupied[chosenPort];
    }

    const clean = (s) => String(s ?? "").replace(/[\r\n]/g, " ");
    for (const v of [state, dnsName, tsIp, existingOurPort, chosenPort, conflictPort, conflictTarget]) {
      console.log(clean(v));
    }
  '
)"
{
  IFS= read -r TS_STATE
  IFS= read -r TS_DNS
  IFS= read -r TS_IP
  IFS= read -r EXISTING_OUR_PORT
  IFS= read -r CHOSEN_HTTPS_PORT
  IFS= read -r CONFLICT_PORT
  IFS= read -r CONFLICT_TARGET
} <<< "${_TS_PARSE_OUT}"

if [[ "${TS_STATE}" != "Running" ]]; then
  echo "[DSH Mobile] Tailscale 当前状态为 ${TS_STATE}（非 Running），请先连接 Tailscale。" >&2
  exit 1
fi

if [[ -z "${TS_DNS}" ]]; then
  echo "[DSH Mobile] 未检测到 *.ts.net MagicDNS 主机名，请在 Tailscale 管理台开启 MagicDNS 与 HTTPS Certificates。" >&2
  exit 1
fi

format_https_url() {
  local p="$1"
  if [[ "${p}" == "443" ]]; then
    echo "https://${TS_DNS}"
  else
    echo "https://${TS_DNS}:${p}"
  fi
}

if [[ "${STATUS_ONLY}" -eq 1 ]]; then
  echo "Tailscale 主机名 : ${TS_DNS}"
  echo "Tailscale IP     : ${TS_IP:-N/A}"
  if [[ -n "${EXISTING_OUR_PORT}" ]]; then
    echo "DSH Mobile HTTPS : $(format_https_url "${EXISTING_OUR_PORT}") -> http://127.0.0.1:${LOCAL_PORT}"
  else
    echo "DSH Mobile HTTPS : 尚未配置（目标端口 http://127.0.0.1:${LOCAL_PORT}）"
  fi
  echo ""
  echo "当前 tailscale serve status："
  tailscale serve status || true
  exit 0
fi

if [[ "${TURN_OFF}" -eq 1 ]]; then
  OFF_PORT="${REQUESTED_HTTPS_PORT:-${EXISTING_OUR_PORT}}"
  if [[ -z "${OFF_PORT}" ]]; then
    echo "[DSH Mobile] 未找到指向 http://127.0.0.1:${LOCAL_PORT} 的 Tailscale HTTPS 映射。"
    exit 0
  fi
  CMD=(tailscale serve "--https=${OFF_PORT}" off)
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] 将执行: ${CMD[*]}"
    exit 0
  fi
  echo "[DSH Mobile] 正在关闭 Tailscale HTTPS 端口 ${OFF_PORT} ..."
  "${CMD[@]}"
  echo "[DSH Mobile] 已关闭端口 ${OFF_PORT}（其余 Tailscale Serve 映射保持不变）。"
  exit 0
fi

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  DSH Mobile · Tailscale HTTPS 配置"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  Tailscale DNS : ${TS_DNS}"
echo "  Tailscale IP  : ${TS_IP:-N/A}"
echo "  本地后端地址  : http://127.0.0.1:${LOCAL_PORT}"

if [[ -n "${CONFLICT_PORT}" ]]; then
  if [[ -n "${REQUESTED_HTTPS_PORT}" && "${FORCE}" -ne 1 ]]; then
    echo ""
    echo "[警告] 指定的 HTTPS 端口 ${CONFLICT_PORT} 已被其他服务占用 -> ${CONFLICT_TARGET}" >&2
    echo "       为避免影响现有服务，已中止操作。请改用其他 --https-port（如 8443）或显式传入 --force。" >&2
    exit 2
  elif [[ -z "${REQUESTED_HTTPS_PORT}" ]]; then
    echo "  [冲突避让] 检测到 443 端口已被占用 (${CONFLICT_TARGET})，自动选用安全端口: ${CHOSEN_HTTPS_PORT}"
  else
    echo "  [强制覆盖] 将覆盖端口 ${CONFLICT_PORT} 原有映射 (${CONFLICT_TARGET})"
  fi
fi

HTTPS_URL="$(format_https_url "${CHOSEN_HTTPS_PORT}")"
SERVE_CMD=(tailscale serve --bg "--https=${CHOSEN_HTTPS_PORT}" "http://127.0.0.1:${LOCAL_PORT}")

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "  目标 HTTPS    : ${HTTPS_URL}"
  echo "  [dry-run] 将执行: ${SERVE_CMD[*]}"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  exit 0
fi

if [[ -n "${EXISTING_OUR_PORT}" && "${EXISTING_OUR_PORT}" == "${CHOSEN_HTTPS_PORT}" ]]; then
  echo "  [已就绪] 端口 ${CHOSEN_HTTPS_PORT} 已指向 http://127.0.0.1:${LOCAL_PORT}，无需重复修改。"
else
  echo "  正在配置: ${SERVE_CMD[*]}"
  "${SERVE_CMD[@]}"
fi

echo ""
echo "  DSH Mobile HTTPS 地址: ${HTTPS_URL}"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

DATA_DIR="${DSH_MOBILE_DATA_DIR:-${HOME}/.dsh-mobile}"
if [[ -f "${DATA_DIR}/auth.json" ]]; then
  node "${SCRIPT_DIR}/show-qr.mjs" --url "${HTTPS_URL}" --port "${LOCAL_PORT}"
else
  echo ""
  echo "[提示] 尚未检测到 ${DATA_DIR}/auth.json。"
  echo "       请先启动 DSH Mobile 服务端 (cd \"${PROJECT_DIR}\" && npm start)，"
  echo "       然后运行: node scripts/show-qr.mjs --url \"${HTTPS_URL}\""
fi
