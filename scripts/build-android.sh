#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

BUILD_TYPE="debug"
SKIP_WEB_BUILD=0
DRY_RUN=0

usage() {
  cat <<'EOF'
DSH Mobile — Android Capacitor APK 一键打包脚本

前置依赖:
  - JDK 17 或 JDK 21 (brew install --cask temurin@17 或 Android Studio 内置 JBR)
  - Android SDK (设置 ANDROID_HOME 或 ANDROID_SDK_ROOT)

用法:
  ./scripts/build-android.sh [选项]

选项:
  --debug            打包 Debug APK（默认，免签名，可直接 adb install / 传手机安装）
  --release          打包 Release APK（需在 android/app/build.gradle 配置签名）
  --skip-web-build   跳过 web/dist 重新构建
  --dry-run          仅检查环境与打印将执行的步骤，不实际初始化或构建
  -h, --help         显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --debug)
      BUILD_TYPE="debug"
      shift
      ;;
    --release)
      BUILD_TYPE="release"
      shift
      ;;
    --skip-web-build)
      SKIP_WEB_BUILD=1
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

SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [[ -z "${SDK_DIR}" && -d "${HOME}/Library/Android/sdk" ]]; then
  SDK_DIR="${HOME}/Library/Android/sdk"
fi

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] 项目目录    : ${PROJECT_DIR}"
  echo "[dry-run] 构建模式    : ${BUILD_TYPE}"
  echo "[dry-run] Java        : $(command -v java || echo '未安装')"
  echo "[dry-run] Android SDK : ${SDK_DIR:-未检测到 (请设置 ANDROID_HOME)}"
  echo "[dry-run] 步骤:"
  echo "  1. npm --prefix web run build"
  echo "  2. npx cap add android (若 android/ 不存在)"
  echo "  3. npx cap sync android"
  if [[ "${BUILD_TYPE}" == "release" ]]; then
    echo "  4. (cd android && ./gradlew assembleRelease)"
  else
    echo "  4. (cd android && ./gradlew assembleDebug)"
  fi
  exit 0
fi

if ! command -v java >/dev/null 2>&1; then
  echo "[DSH Mobile] 未检测到 Java (JDK 17+)。" >&2
  echo "  macOS 可运行: brew install --cask temurin@17" >&2
  exit 1
fi

if [[ -z "${SDK_DIR}" || ! -d "${SDK_DIR}" ]]; then
  echo "[DSH Mobile] 未检测到 Android SDK (ANDROID_HOME / ANDROID_SDK_ROOT)。" >&2
  echo "  请先安装 Android Studio 或 commandlinetools，并设置 export ANDROID_HOME=\"\$HOME/Library/Android/sdk\"。" >&2
  exit 1
fi

export ANDROID_HOME="${SDK_DIR}"
export ANDROID_SDK_ROOT="${SDK_DIR}"

cd "${PROJECT_DIR}"

if [[ "${SKIP_WEB_BUILD}" -eq 0 ]]; then
  echo "[DSH Mobile] 1/4 构建前端资源 (web/dist)..."
  npm --prefix web run build
fi

if [[ ! -d "${PROJECT_DIR}/android" ]]; then
  echo "[DSH Mobile] 2/4 初始化 Android Capacitor 工程..."
  npx cap add android
else
  echo "[DSH Mobile] 2/4 检测到已有 android/ 目录，跳过 cap add android。"
fi

echo "[DSH Mobile] 3/4 同步 web/dist 与 Capacitor 插件..."
npx cap sync android

MANIFEST_PATH="${PROJECT_DIR}/android/app/src/main/AndroidManifest.xml"
if [[ -f "${MANIFEST_PATH}" ]]; then
  node - "${MANIFEST_PATH}" <<'NODE'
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
  console.log('[DSH Mobile] 已同步 AndroidManifest.xml deep-link (dshmobile://) 与局域网通信配置');
}
NODE
fi

GRADLE_TASK="assembleDebug"
APK_PATH="${PROJECT_DIR}/android/app/build/outputs/apk/debug/app-debug.apk"
if [[ "${BUILD_TYPE}" == "release" ]]; then
  GRADLE_TASK="assembleRelease"
  APK_PATH="${PROJECT_DIR}/android/app/build/outputs/apk/release/app-release-unsigned.apk"
fi

echo "[DSH Mobile] 4/4 执行 Gradle 构建 (${GRADLE_TASK})..."
(cd "${PROJECT_DIR}/android" && ./gradlew "${GRADLE_TASK}")

echo ""
echo "[DSH Mobile] Android APK 构建完成！"
if [[ -f "${APK_PATH}" ]]; then
  echo "  APK 路径: ${APK_PATH}"
else
  echo "  输出目录: ${PROJECT_DIR}/android/app/build/outputs/apk/${BUILD_TYPE}/"
fi
