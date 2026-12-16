# ENDLINK (`dsh-mobile`)

面向 **iOS 优先 / Android 就绪** 的 **DeepSeek Harness (DSH)** 移动端与多端全功能控制台。  
基于 DSH 原生 HTTP / WebSocket `/api/mux` 协议构建，支持本机直连、Tailscale / Relay 远程中继、`dsh-peer://` 配对与 SSH 工作区辅助，无需修改 DSH 核心代码即可获得与桌面端对齐的完整能力（Goals 生命周期、Plan Mode、Todos、Subagent 树、Agent & Permission Presets、A2UI 交互卡片、MCP Apps、Files / Git / Terminal / Artifacts / Preview 辅助工作台）。

无需付费 Apple Developer 账号，通过 **Tailscale HTTPS + iOS Safari 主屏幕 PWA** 即可获得永不过期、全屏沉浸、支持相机扫码与锁屏 Web Push 推送的日常使用体验；同时内置 **Capacitor 8 Swift Package Manager (SPM)** 原生 iOS 工程与 Android 打包脚本，随时可编译原生壳。

---

## 1. 一键启动（本机 Mac）

前置要求：Node.js 22+、本机或远端已运行 DeepSeek Harness (`dsh`)、Tailscale（远程访问可选）。

```bash
cd /Users/raphael/Projects/personal/dsh-mobile

# 安装依赖（根目录与前端）
npm install
npm --prefix web install

# 一键构建后端与前端 PWA
npm run build

# 启动服务（默认监听 0.0.0.0:47910）
npm start
```

首次启动会自动在 `~/.dsh-mobile/` 生成：
- `auth.json`：随机 24 字节配对 Bearer Token
- `vapid.json`：Web Push 所需的 VAPID 密钥对
- `hosts.json` / `settings.json`：多宿主（本机 DSH + 远端 DSH Direct / Relay / Peer / SSH 隧道）与界面设置

### 安装 macOS 后台常驻守护进程（LaunchAgent）

如需开机自启并保持后台常驻：

```bash
# 先预览生成的 plist 并校验格式（不写入系统目录）
./scripts/install-daemon.sh --dry-run

# 正式安装并立即启动 com.local.dsh-mobile
./scripts/install-daemon.sh --build

# 查看实时日志
tail -f ~/.dsh-mobile/logs/stdout.log ~/.dsh-mobile/logs/stderr.log

# 卸载守护进程（保留 ~/.dsh-mobile 配置与凭据）
./scripts/uninstall-daemon.sh
```

### Linux `systemd --user` 后台常驻守护进程

```bash
npm run build
./scripts/install-systemd.sh
systemctl --user status dsh-mobile.service
```

---

## 2. 接入 DSH 宿主（多端零侵入）

ENDLINK BFF 支持同时纳管多个 DSH 宿主：
- **本机自动发现 (`local`)**：自动探测本机运行中的 DSH Web / Desktop 进程及其 Launch Token。
- **DSH 直连 (`dsh-direct`)**：粘贴 Launch URL（`http://<host>:<port>/?token=...`）自动换取 HttpOnly Session Cookie 并建立 `/api/mux` 长连接。
- **DSH Relay 中继 (`dsh-relay`)**：通过 Relay URL 与 Relay Token 接入跨网宿主。
- **DSH Peer 配对 (`dsh-peer`)**：粘贴 `dsh-peer://...` 配对链接一键接入。
- **SSH 工作区辅助 (`ssh-tunnel` / `ssh`)**：支持通过 `~/.ssh/config` 发现远端主机并辅助文件/Git/终端访问。

在 Web / App 内打开 **主机管理 (DSH NODES)** 即可粘贴链接一键配对，或手动编辑宿主与默认工作区列表。

---

## 3. Tailscale HTTPS + iPhone PWA 一键扫码配对（零苹果开发者账号）

相比免费 Apple Personal Team 侧载（每 7 天过期重签），**Tailscale HTTPS + iOS Safari「添加到主屏幕」PWA** 永不过期，自动获得可信 TLS 证书，原生支持 iPhone 相机扫码与锁屏 Web Push。

### 第一步：一键开启 Tailscale HTTPS 反代

```bash
# 先预览端口分配（若 443 已被其他服务占用，会自动避让至 8443 / 10000 等安全端口）
./scripts/setup-tailscale-https.sh --dry-run

# 正式开启后台反代并打印配对二维码
./scripts/setup-tailscale-https.sh
```

> 说明：
> - 脚本会先检测 `tailscale serve status --json`。如果本机 `443` 已被其他服务占用，会自动避让至 `8443` / `10000` 等安全端口，绝不覆盖现有服务。
> - 如需指定自定义端口：`./scripts/setup-tailscale-https.sh --https-port 8443`
> - 如需单独关闭 ENDLINK 的反代端口：`./scripts/setup-tailscale-https.sh --off`

### 第二步：随时在终端打印配对二维码

```bash
node scripts/show-qr.mjs
```

常用参数：
- `--url https://<host>:<port>`：手动指定对外地址
- `--url-only`：仅输出配对链接 `https://<host>/#pair=<base64url>`
- `--plain`：纯 Unicode 字符模式（无 ANSI 颜色转义）

### 第三步：iPhone 添加到主屏幕

1. iPhone 打开 **Tailscale** 并确认已连接同一 Tailnet。
2. 用 iPhone 系统相机扫描终端二维码（或直接在 Safari 打开配对链接），页面会自动保存服务器地址与 Token 并从地址栏抹除凭据。
3. 在 Safari 点击底部 **分享** 按钮 → **添加到主屏幕** → 点击 **添加**。
4. 从桌面 **ENDLINK** 图标启动，即进入全屏安全区适配模式（支持刘海屏 / 灵动岛、ENDLINK 终端暗 / ENDLINK 档案亮 / DSH 深色 / DSH 浅色 / 跟随系统五套主题）。

---

## 4. iOS 锁屏 Web Push 推送配置

iOS 16.4+ 要求站点满足 **HTTPS** 且通过 **主屏幕 PWA 图标** 打开才允许订阅 Web Push：

1. 确保通过 Tailscale HTTPS 地址打开并已添加到主屏幕。
2. 从桌面图标启动 ENDLINK → 打开 **设置** → **通知、提示音与语音** → 打开 **锁屏 Web Push 推送**，在系统弹窗中点击 **允许**。
3. 点击 **测试推送**，锁屏状态下即可收到测试通知。
4. 此后当远端 DSH 会话触发 **工具权限审批 (`approval_required`)**、**A2UI 交互询问** 或 **长任务完成** 时，iPhone 会直接弹出锁屏提醒，点击即可跳转至对应会话处理。

---

## 5. Xcode 原生 iOS 壳编译（Capacitor + SPM，无需 CocoaPods）

项目已内置 `capacitor.config.ts`（`appId: dev.dsh.mobile`、`contentInset: 'never'` 安全区由 CSS 精确接管）以及基于 **Swift Package Manager (SPM)** 的 `ios/` 工程，无需 CocoaPods 即可直接用 Xcode 打开与编译。

### 同步前端资源并验证 Simulator 编译

```bash
# 重新构建 web/dist、同步至 ios/，并执行 iOS Simulator 编译验证
./scripts/sync-mobile.sh --platform ios --build-sim

# 直接在 Xcode 中打开工程
./scripts/sync-mobile.sh --platform ios --open
# 或直接执行：
npx cap open ios
```

### 命令行手动验证 Simulator 编译

```bash
npx cap sync ios
xcodebuild \
  -project ios/App/App.xcodeproj \
  -scheme App \
  -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO \
  build
```

---

## 6. Android 一键 APK 打包

项目已配置好 `@capacitor/android` 与 `capacitor.config.ts` 的 Android 选项（`androidScheme: 'https'`、`allowMixedContent: true`、`dshmobile://` Deep-Link）。

前置依赖：JDK 17+（`brew install --cask temurin@17`）及 Android SDK（设置 `ANDROID_HOME`）。

```bash
# 仅检查环境与打包步骤（不修改文件）
./scripts/build-android.sh --dry-run

# 一键初始化 android/、同步 web/dist 并构建 Debug APK
./scripts/build-android.sh --debug

# 产物位置：
# android/app/build/outputs/apk/debug/app-debug.apk
```

---

## 7. 环境变量与目录速查

| 变量 / 路径 | 默认值 | 说明 |
| --- | --- | --- |
| `DSH_MOBILE_PORT` | `47910` | 后端 HTTP / WS 监听端口 |
| `DSH_MOBILE_HOST` | `0.0.0.0` | 后端绑定地址 |
| `DSH_MOBILE_DATA_DIR` | `~/.dsh-mobile` | 凭据、VAPID、主机列表与日志存储目录 |
| `DSH_MOBILE_HTTPS_PORT` | 自动（优先 `443`，冲突自动避让） | `setup-tailscale-https.sh` 的默认 HTTPS 端口 |
| `DSH_MOBILE_TRUST_TAILSCALE` | `1`（设 `0` 禁用） | 信任本地 `tailscale serve` 透传的 `Tailscale-User-Login` 自动鉴权 |
| `DSH_CORS_ORIGINS` | — | 额外允许跨域的 Origin 白名单（逗号分隔） |
| `DSH_MOBILE_DEFAULT_DSH_URL` | `http://127.0.0.1:3080` | 首次初始化默认本地 DSH 地址 |
| `ENDLINK_STT_COMMAND` | — | 自定义本地语音转写命令（兼容旧 `AGY_STT_COMMAND`） |
| `scripts/setup-tailscale-https.sh` | — | Tailscale HTTPS 冲突检测与一键反代脚本 |
| `scripts/show-qr.mjs` | — | 终端零依赖 Unicode 配对二维码生成器 |
| `scripts/install-daemon.sh` | — | macOS LaunchAgent (`com.local.dsh-mobile`) 安装器 |
| `scripts/uninstall-daemon.sh` | — | macOS LaunchAgent 卸载器 |
| `scripts/install-systemd.sh` | — | Linux `systemd --user` (`dsh-mobile.service`) 安装器 |
| `scripts/sync-mobile.sh` | — | Capacitor iOS (SPM) / Android 同步与编译脚本 |
| `scripts/build-android.sh` | — | Android Debug / Release APK 打包脚本 |
