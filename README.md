# 抖音连麦监控

监控主播之间的跨直播间连麦。从普通连麦或 PK 开始时发送一条 ntfy 通知，同一场转为 PK 或继续下一轮时将新事件写入历史。启动后首次看到已经在进行的连麦时，通知会标明「连麦已在进行」。

默认同时监控 `926248861661`、`812195156626`、`114687942812`。通知会显示「我方主播」和每位已识别的「对方主播」。网页为每个监控主播显示头像和连麦状态。确认开播时，头像会显示高亮环和「直播」标签。连麦时显示当前对方主播。卡片根据抖音提供的时间字段显示倒计时或已进行时长，缺少数据时显示「计时未获取」。抖音确认直播已结束时，卡片显示「未开播」。尚未确认状态时显示「等待观测」。「查看历史」可筛选该直播间的连麦记录和逐轮 PK 结算。比分缺失显示「未获取」，实际零分显示 `0`。

配置 Cookie 后，一个 Go 采集进程通过 HTTP 查询房间状态和连麦名单，并通过 WebSocket 接收在播房间的实时消息。确认下播后关闭该房间的消息连接，约每 5 分钟复查一次开播状态。

在播未连麦时约每 8 秒检查房间状态。连麦期间优先使用完整成员推送，缺少可信的名单更新时约每 8 秒复查名单。同一频道开始新一轮 PK 时也会重新确认成员。比分消息不会单独触发名单查询。

每张主播卡片的「监控」开关可以单独暂停或恢复采集。页首「总开关」可暂停所有采集，重新开启时按各主播的开关设置恢复。开关状态和历史保存在同一个 SQLite 数据库。暂停期间仍可打开直播间和查看历史。

在「监控主播」右侧点击「添加主播」，输入抖音号、抖音网页主页链接或直播间链接。抖音号最多 16 个字符，支持字母、数字、下划线和点。纯数字直播间 ID 也可输入。新增项保存在 SQLite，重启后仍可使用。主页缺少可直接读取的主播资料时，请在浏览器中打开该主页，再输入抖音号或网页版直播间链接。抖音直播间返回验证码页时，监控会保存房间标识并显示「等待观测」，直到抖音提供主播资料。

点击主播卡片上的「删除」并确认，即可停止监控。默认或环境变量配置的直播间也可删除，删除状态在重启后仍生效。历史记录保留 30 天，期间可在「直播间」下拉框中选择标为「已删除」的主播查看历史。通过「添加主播」重新添加同一主播可恢复监控，并取消到期清理。到期后自动删除该主播独有的历史记录，其他主播共同采集的连麦记录仍保留。

## 容器运行

需要 Docker Engine、Compose v2，以及可访问抖音直播、`ntfy.sh` 和镜像构建依赖的网络。

在仓库根目录建立 `.env`，将 `NTFY_TOPIC` 改为自己已订阅的 ntfy.sh 主题。可为匿名主题选择随机名称。若主题需要认证，再设置有发布权限的 `NTFY_TOKEN`。

```dotenv
NTFY_TOPIC=replace-with-your-random-topic
HISTORY_PORT=8080
# NTFY_TOKEN=tk_your_publish_token
# DOYIN_ROOMS=926248861661,812195156626,114687942812
# DOYIN_COOKIE='cookie_name=value; another_cookie=value'
```

```bash
docker compose up -d --build
docker compose logs -f monitor
```

历史页地址为 `http://宿主机IP:8080/`。镜像运行 Node.js 和 Go 采集器。升级时沿用 Compose 的 `monitor-data` 卷，可继续使用已有 Cookie、主播名单和 SQLite 历史。服务进程的健康检查路径是 `/healthz`，各房间最近观测状态可在历史页查看。

反代运行在同一台宿主机时，可在 `.env` 里设置 `PUBLISH_ADDRESS=127.0.0.1`，然后让反代将 HTTPS 域名转给 `http://127.0.0.1:8080`。反代与容器宿主机分开部署时，反代使用可达的宿主机局域网 IP。公网入口可在反代配置访问认证。如果用路径前缀，保留入口末尾的 `/`，并在转发给应用前剥离前缀。

如需单独构建镜像、稍后用其他方式启动：

```bash
docker build -t douyin-cohost-monitor:local .
```

### Docker Hub 镜像

GitHub Actions 在每次推送到 `main` 时构建 Linux AMD64 镜像，确认容器的 `/healthz` 可用后，将 `latest` 推送到 Docker Hub。也可在 `main` 上手动运行 `Publish Docker image` 工作流。

发布固定版本时，先更新并提交 `package.json` 和 `package-lock.json` 中的版本号，再给对应提交打上带 `v` 前缀的 Git 标签并推送。例如推送 `v0.1.0` 会发布 Docker 标签 `0.1.0`。

首次配置时，在 GitHub Actions 仓库变量中设置 `DOCKERHUB_USERNAME`，并将具有镜像推送权限的 Docker Hub 令牌保存在仓库密钥 `DOCKERHUB_TOKEN` 中。拉取私有镜像前需登录 Docker Hub。

```bash
docker pull y403321959/douyin-cohost-monitor:latest
docker pull y403321959/douyin-cohost-monitor:0.1.0
```

## 本地开发

需要 Node.js 24 和 npm，编译采集器需要 Go 1.26 或更新版本。Windows PowerShell 可运行以下命令。

```powershell
npm.cmd run build:collector
npm.cmd test
npm.cmd run preview
```

采集器编译到 `data/bin/douyin-collector`，Windows 下文件名带 `.exe`。便携式 Go 可通过 `GO_EXECUTABLE` 指定 `go` 可执行文件。若已构建二进制，可通过 `DOUYIN_COLLECTOR_PATH` 指定它的路径。

在仓库根目录执行 `go -C collector test ./...` 可单独运行 Go 采集器测试。

打开 [本地历史页](http://127.0.0.1:8080/)。预览使用模拟 ntfy 和独立的 `data/preview/history.sqlite3`，只监听本机。配置 Cookie 后开始采集。按 `Ctrl+C` 停止。端口占用时可先设置 `$env:PORT = '8081'`。

本地发送真实通知时，`npm start` 会读取仓库根目录的 `.env`。若只需要从当前电脑打开网页，可限制监听地址：

```powershell
$env:HOST = '127.0.0.1'
npm.cmd start
```

本地数据库在 `data/history.sqlite3`，可通过 `DATA_DIR` 指定其他目录。`PORT` 默认 `8080`。升级后统一使用直连采集，可从旧配置中移除 `DOUYIN_TRANSPORT` 和 `CHROMIUM_EXECUTABLE_PATH`。

## 配置抖音 Cookie

在 Edge 开发者工具的「网络」中选中发往 `https://live.douyin.com/` 的直播间请求，复制请求头中的 Cookie 值。在监控页点击「Cookie 设置」，粘贴后保存。采集会切换到新会话。点击「清除 Cookie」会暂停直播采集，仍可查看主播和历史。网页只显示是否已配置。

网页设置保存在监控数据目录中的 `douyin-cookie.json`，重启后继续生效。通过公网配置时应使用带访问认证的 HTTPS 入口。

在网页保存过设置前，也可在仓库根目录的 `.env` 中设置默认值。预览从进程环境读取默认值，并把自己的网页设置保存在 `data/preview/`。

```dotenv
DOYIN_COOKIE='cookie_name=value; another_cookie=value'
```

修改环境变量后需要重启本地服务，Compose 部署时用 `docker compose up -d --build` 应用。网页保存的设置优先于环境变量，包括清除 Cookie 后留下的空值。旧版选过访客模式的实例升级后需要重新保存 Cookie 才会开始采集。

配置的 Cookie 用于向抖音读取直播数据，保存新值会重新建立采集会话。登录后的 Cookie 可以代表你的账号，请保护环境变量和监控数据目录。如果 Cookie 过期，可以在网页里换新值。

## 实现与验收

- `src/main.mjs` 启动服务，`collector/` 提供 HTTP 和 WebSocket 直连，`src/douyin-direct.mjs` 调度采集，`src/douyin-room-verification.mjs` 验证新增主播，`src/douyin-snapshot.mjs` 与 `src/protocol.mjs` 分别解析名单和实时消息。
- `src/monitor.mjs` 管理连麦状态、SQLite 与推送。`src/history.mjs` 提供历史网页和 API，前端在 `public/`。
- `test/` 使用合成数据覆盖跨房主播判断、观众互动排除、通知去重、重启与逐轮结算。实测结果在 [免登录直播间检测实测](docs/anonymous-live-validation.md)。
- 普通连麦的开始时刻与 ntfy 客户端接收时间还需对照真实样本验收 10 秒目标。当前识别已知 PK 结算，「比拼」作为独立模式的结算信号仍待验证。
