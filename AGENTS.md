# Repository Guidelines

## 项目结构

本仓库用于抖音直播连麦监控。程序入口是 `src/main.mjs`。监控状态、历史与通知在 `src/monitor.mjs`，HTTP 和 WebSocket 直连采集器在 `collector/`，采集调度在 `src/douyin-direct.mjs`，主播添加验证在 `src/douyin-room-verification.mjs`，房间标识和输入解析在 `src/douyin-room.mjs`，独立解析逻辑在 `src/douyin-snapshot.mjs` 和 `src/protocol.mjs`，头像地址校验在 `src/douyin-avatar.mjs`。监控网页和接口在 `public/` 与 `src/history.mjs`。测试及合成样例在 `test/`，实测在 `docs/anonymous-live-validation.md`。

## 开发与测试

本机运行的本项目实例均为开发环境。修改影响运行行为或页面后，直接将改动应用到当前开发实例（本机默认地址 `http://127.0.0.1:8080/`），按需重启服务，并验证实例已加载改动。沿用当前实例的端口、配置和数据目录，方便用户直接查看效果。

引入构建、本地运行、代码检查或测试工具时，请记录具体命令及其运行条件。遵循项目已有的格式化和命名约定。监控测试使用模拟或脱敏数据。修改浏览器操作流程时，请记录 Edge 环境、验证步骤和实际结果。

本地需要 Node.js 24，编译直连采集器需要 Go 1.26 或更新版本。用 `npm run build:collector` 编译采集器，再用 `npm test` 跑 `test/*.test.mjs` 中的合成测试。使用便携式 Go 时可设置 `GO_EXECUTABLE`。用 `npm start` 本地运行。在 Windows PowerShell 中使用 `npm.cmd`。容器部署需要 Docker Engine 和 Compose v2，用 `docker compose up -d --build` 启动，配置详情见 `README.md`。

用 `npm run preview` 启动本机预览。配置 Cookie 后采集公开直播间，通知使用模拟 ntfy。预览数据库位于 `data/preview/`。

采集开场延迟基线时，在使用现有 Cookie 和 ntfy 配置的开发实例中设置 `DOUYIN_LATENCY_LOG=1`，将 `npm start` 的标准输出保存在数据目录。用 `node scripts/report-opening-latency.mjs <日志文件>` 汇总，支持传入同一版本的多份日志。预览模式不生成真实基线记录。详细口径见 `docs/anonymous-live-validation.md`。

验证提前查询名单时，先构建匹配的采集器，再以 `DOUYIN_EARLY_ROSTER_PROBE=1` 启动开发实例。报表用 `--reference <基线日志>` 比较首批有效样本，接入变更后可用 `--since` 限定候选采样时段。

`.github/workflows/docker-publish.yml` 在推送 `main` 或 `v主版本.次版本.修订号` Git 标签时用 `docker build` 构建 Linux AMD64 镜像，通过容器内 `/healthz` 检查后用 `docker push` 发布到 Docker Hub。`main` 发布 `latest`，Git 版本标签发布对应的数字版本。仓库变量和密钥见 `README.md`。

本地服务和 Compose 可通过 .env 中的 DOYIN_COOKIE 配置默认抖音 Cookie。监控页的「Cookie 设置」可实时切换采集会话，设置保存在监控数据目录的 douyin-cookie.json，优先于环境变量。有 Cookie 时直连，缺少 Cookie 时等待配置，历史网页继续可用。预览使用独立数据目录，测试使用合成 Cookie。

通过首页的「通知设置」可修改 ntfy 地址、主题和令牌。网页设置保存在数据目录的 `notification-settings.json`，即时生效并优先于环境变量。主播通过网页或 `DOUYIN_ROOMS` 添加。

## Edge 浏览器操作

- 优先使用 Playwright MCP。无人值守或操作扩展已授权的标签页时，优先使用 `playwright-edge-extension`。需要查看完整标签页列表或操作扩展未授权的已有标签页时，使用 `playwright-edge`。经用户同意后才改用电脑控制。
- 仅在疑似等待远程调试授权时，通过 Codex 交互弹窗请用户在 Edge 中点击「允许」。收到用户确认后继续，连接已超时则重连。用户未看到弹窗时，可重新发起连接。
- MCP 操作失败时，说明失败阶段和具体错误。遇到网络异常时，提醒用户检查网络和代理设置。若已回退到本地缓存，请告知用户。

## 提交与拉取请求

以 `main` 为基线。功能和修复分别从 `main` 创建 `feat/<主题>` 或 `fix/<主题>` 分支。开始前检查 `git status --short`，提交前运行相关测试并检查 `git diff --check` 与暂存区。仅暂存与本次任务相关的文件。配置远端后按项目协作约定推送和发起拉取请求。
用简短的提交摘要说明改动。提交拉取请求时，概述行为变化和已完成的验证。有相关议题时附上链接。若涉及界面变化，可附截图帮助审阅。

## 子智能体协作

- 主智能体自行判断是否委派。任务存在目标明确、可独立验证的子任务，且并行能节省时间或独立复核能提高质量时，主动使用子智能体。例如，并行排查互不依赖的模块，或在实现完成后委派独立代码审查。
- 小改动、步骤紧密依赖或需要共用同一 Edge 标签页的任务，由主智能体直接完成。并行修改时明确各自负责的文件，避免重叠编辑。主智能体负责汇总结果、解决冲突并完成最终验证。

## 指南维护

首版实现落地时，在同一次改动中补齐程序入口、目录结构、本地运行和测试命令。之后，每次完成任务前，检查本次改动是否影响指南中的路径、构建或测试命令、浏览器操作流程或贡献约定。有影响时，在同一次改动中更新对应段落，并以实际代码、配置和命令验证结果为准。
