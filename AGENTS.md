# DSH Mobile 工程与部署约束

## 1. PRTS 视觉语言锁定（禁止换皮）
- 本项目默认并锁定 **PRTS 战术终端暗色风格**（`#07090d` 黑曜石底、`#22d3ee` 青色强调、`2px–4px` 锐角边框、`.prts-inv` / `.prts-corner-tri` / `.prts-stripe-cyan` 及 5 套主题 `terminal` / `archive` / `dsh-dark` / `dsh-light` / `system`）。
- 解决移动端拥挤或交互问题时，**严禁改成通用圆角蓝色气泡或重做视觉风格**；优先通过结构去重、渐进披露、`ResponsiveSheet` 与桌面端（`>=1024px`）三栏工作台优化空间，且保持 100% 桌面端功能对齐（只去重、不删功能）。

## 2. DSH 原生协议边界（严禁残留 AGY 旧协议）
- 后端 BFF 通过 `server/src/dsh-*.ts` 与运行中的 DeepSeek Harness (`dsh`) 以标准 HTTP + `/api/mux` WebSocket 通信；严禁引入 `agy acp` / `language_server` / `~/.gemini/antigravity` 依赖。
- 默认端口为 **`47910`**（`DSH_MOBILE_PORT`），数据目录为 **`~/.dsh-mobile/`**（`DSH_MOBILE_DATA_DIR`），与既有服务隔离不冲突。

## 3. 线上 Tailscale PWA 部署拓扑
- 线上 Tailscale HTTPS PWA 入口可部署在 **`Workstation-Linux`**：
  - **服务单元**：`systemd --user` 的 `dsh-mobile.service`（监听 `127.0.0.1:47910`，数据目录 `~/.dsh-mobile/`）
  - **Tailscale Serve**：通过 `./scripts/setup-tailscale-https.sh` 自动避让已占用端口（如 `443` 已被占用则选用 `8443` 等端口），不覆盖现有服务。

## 4. 交付验收护栏
- 交付前验证：`npm run build`、`npm test`、`npm --prefix web run typecheck`、`npm --prefix web run test`；若改动 `ios/` 或 `capacitor.config.ts`，加跑 `./scripts/sync-mobile.sh --platform ios --skip-web-build --build-sim`。
- 除非用户明确要求，否则不自动执行 `git commit` / `git push`。
