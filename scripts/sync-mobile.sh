#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PLATFORM="ios"
SKIP_WEB_BUILD=0
OPEN_IDE=0
BUILD_SIM=0

usage() {
  cat <<'EOF'
DSH Mobile — Capacitor 原生壳同步工具 (iOS SPM / Android)

用法:
  ./scripts/sync-mobile.sh [选项]

选项:
  --platform <ios|android|all>  目标平台 (默认: ios)
  --skip-web-build              跳过 web/dist 重新构建
  --build-sim                   同步完成后使用 xcodebuild 验证 iOS Simulator 编译
  --open                        同步完成后自动打开 Xcode / Android Studio
  -h, --help                    显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      PLATFORM="${2:?缺少 --platform 参数}"
      shift 2
      ;;
    --skip-web-build)
      SKIP_WEB_BUILD=1
      shift
      ;;
    --build-sim)
      BUILD_SIM=1
      shift
      ;;
    --open)
      OPEN_IDE=1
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

cd "${PROJECT_DIR}"

if [[ "${SKIP_WEB_BUILD}" -eq 0 ]]; then
  echo "[DSH Mobile] 1/3 构建前端 PWA 资源 (web/dist)..."
  npm --prefix web run build
fi

if [[ ! -d "${PROJECT_DIR}/web/dist" ]]; then
  echo "[DSH Mobile] 未找到 web/dist，请先执行 npm --prefix web run build。" >&2
  exit 1
fi

sync_ios() {
  if [[ ! -d "${PROJECT_DIR}/ios" ]]; then
    echo "[DSH Mobile] 2/3 初始化 iOS Capacitor 工程 (Swift Package Manager，无需 CocoaPods)..."
    npx cap add ios --packagemanager SPM
  fi
  echo "[DSH Mobile] 3/3 同步 web/dist 与插件至 ios/..."
  npx cap sync ios

  if [[ "${BUILD_SIM}" -eq 1 ]]; then
    echo "[DSH Mobile] 验证 iOS Simulator 编译..."
    xcodebuild \
      -project "${PROJECT_DIR}/ios/App/App.xcodeproj" \
      -scheme App \
      -sdk iphonesimulator \
      -destination 'generic/platform=iOS Simulator' \
      CODE_SIGNING_ALLOWED=NO \
      build
  fi

  if [[ "${OPEN_IDE}" -eq 1 ]]; then
    npx cap open ios
  fi
}

sync_android() {
  if [[ ! -d "${PROJECT_DIR}/android" ]]; then
    echo "[DSH Mobile] 初始化 Android Capacitor 工程..."
    npx cap add android
  fi
  echo "[DSH Mobile] 同步 web/dist 与插件至 android/..."
  npx cap sync android

  local manifest="${PROJECT_DIR}/android/app/src/main/AndroidManifest.xml"
  if [[ -f "${manifest}" ]]; then
    node - "${manifest}" <<'NODE'
const fs = require('node:fs');
const manifestPath = process.argv[2];
let xml = fs.readFileSync(manifestPath, 'utf8');
let changed = false;
if (!xml.includes('android:usesCleartextTraffic=')) {
  xml = xml.replace('<application', '<application android:usesCleartextTraffic="true"');
  changed = true;
}
if (!xml.includes('android:scheme="dshmobile"')) {
  const intentFilter = `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="dshmobile" />
            </intent-filter>`;
  xml = xml.replace('</activity>', `${intentFilter}\n        </activity>`);
  changed = true;
}
if (changed) {
  fs.writeFileSync(manifestPath, xml, 'utf8');
  console.log('[DSH Mobile] 已自动同步 AndroidManifest.xml (dshmobile:// deep-link & LAN/Tailscale cleartext)');
}
NODE
  fi

  if [[ "${OPEN_IDE}" -eq 1 ]]; then
    npx cap open android
  fi
}

case "${PLATFORM}" in
  ios)
    sync_ios
    ;;
  android)
    sync_android
    ;;
  all)
    sync_ios
    sync_android
    ;;
  *)
    echo "[DSH Mobile] 不支持的平台: ${PLATFORM}（可选: ios | android | all）" >&2
    exit 1
    ;;
esac

echo "[DSH Mobile] Capacitor 同步完成 (${PLATFORM})。"
