# EBook · 本地图书搜索与阅读

一个完全在本机运行的电子书聚合检索与阅读工具：并行检索多个**合法公开书源**（公版 / 开放获取 / 图书馆与正版阅读平台官网入口），下载书源提供的电子书到本地，并在内置阅读器中阅读 EPUB / PDF / TXT。

- 后端：Node.js 24（原生 TypeScript 运行）+ Fastify + SQLite（`node:sqlite`）
- 前端：Vue 3 + Vite + vue-router，浅色纸感界面，中文
- 桌面端：Tauri v2，Windows x64 安装包
- 仅监听 `127.0.0.1`，无需登录本软件，所有数据保存在本机

## 合规声明与边界

- **不接入影子图书馆**：不包含、不提供 LibGen、Z-Library、Sci-Hub、Anna's Archive、流亡图书馆等盗版站点的任何入口、镜像、API 或解析规则。
- **不审核下载需求**：图书带有下载选项（`downloads` 或书源实现了 `resolveDownload`）即可在界面下载，不按 `license` 字段拦截；没有直接下载选项的来源只提供官网阅读或登录入口。
- **登录由用户本人完成**：需要登录的站点通过「打开登录窗口」在本机 Edge/Chrome 中由用户自己在官网登录，或由用户手动粘贴本人浏览器里的 Cookie / 令牌；软件不索要、不代输账号密码、验证码或扫码内容，不绕过登录与风控。
- **不抓正文、不破解 DRM**：门户型书源仅在官方页面检索书目并给出官网阅读链接；不逆向私有 API、不绕过登录与 DRM。
- 登录状态仅为本地启发式判断（如检测到关键 Cookie），实际权限以官网为准；遇到 429 / 403 / 人机验证页会进入冷却并提示用户。

## 功能概览

| 模块 | 说明 |
| --- | --- |
| 聚合搜索 | 并行检索所有已启用书源，每源限速、超时、独立冷却，展示各源状态与耗时 |
| 下载管理 | 队列（最多 2 并发）、进度、重试，完成后自动入库 |
| 我的图书馆 | 本地文件管理、保存文件、删除、阅读进度 |
| 内置阅读器 | EPUB（epubjs）、PDF（pdfjs-dist）、TXT，自动保存并恢复进度 |
| 书源与登录 | 启停、重载、会话状态、打开登录窗口、导入 Cookie/令牌、解除冷却、日志 |
| 请求策略 | 限速、超时、重试、缓存、UA、代理、SSRF 防护、风控冷却 |
| 备份与恢复 | 导出/导入策略、启停状态、阅读进度与可选会话（明文或 scrypt + AES-256-GCM 加密） |
| 检查更新 | 对照 GitHub Releases 最新版本，提供 Windows 安装包下载链接 |
| 三类书源 | TypeScript 插件（QuickJS 沙箱 + 子进程）、JSON 规则书源、托管浏览器门户书源 |

## 快速开始

### 方式一：Windows 桌面版（推荐）

到 [GitHub Releases](https://github.com/dawn-zeta/ebook/releases/latest) 下载最新安装包（当前 `EBook_0.1.2_x64-setup.exe`，约 35 MB），双击安装即可，简体中文、按当前用户安装、无需管理员权限。

- 桌面端数据位置：`%LOCALAPPDATA%\com.ebook.desktop\data`（首次启动自动复制内置书源），日志在 `%LOCALAPPDATA%\com.ebook.desktop\logs\host.log`，下载的电子书在 `%USERPROFILE%\Downloads\EBook`。
- 应用内「检查更新」页会自动查询最新版本；点击下载后由系统浏览器打开安装包链接，覆盖安装不会丢失本地配置与图书。
- 壳优先复用 8787 端口上已运行的 EBook 宿主，否则用随包 `node.exe` 拉起宿主（端口被占用时自动选空闲端口，也可用 `EBOOK_PORT` 指定）；退出时宿主随之优雅退出。

### 方式二：源码运行

环境要求：**Node.js 24+**，系统已安装 **Microsoft Edge 或 Google Chrome**（也可用 `EBOOK_BROWSER_PATH` 指定）。

```bash
npm install        # 安装依赖（npm workspaces）
npm run build      # 构建前端到 packages/web/dist
npm start          # 启动本地服务，默认 http://127.0.0.1:8787
```

开发模式：终端 A 执行 `npm run dev:host`（宿主自动重启），终端 B 执行 `npm run dev:web`（<http://localhost:5173>，`/api` 代理到 8787）。`npm run typecheck` 检查 sdk 与 host 类型。

### 桌面端打包（可选）

需 Rust（`stable-x86_64-pc-windows-msvc`）、VS 2022 Build Tools、WebView2 Runtime（Win11 自带）与 NSIS 工具缓存（`%LOCALAPPDATA%\tauri`）。

```bash
npm run desktop:stage   # 仅暂存 resources/（node.exe、宿主源码、生产依赖、前端、种子书源）
npm run desktop:dev     # 开发运行（复用仓库源码、系统 node 与 data/）
npm run desktop:build   # 完整打包，产物在 packages/desktop/src-tauri/target/release/bundle/nsis/
```

打包时 crates 建议在 `~/.cargo/config.toml` 配置国内镜像；NSIS 工具直连 GitHub 超时时，可下载 `nsis-3.13.zip` 与 `nsis_tauri_utils.zip` 解压到 `%LOCALAPPDATA%\tauri`（`NSIS-3.13`、`NSIS-plugins/nsis_tauri_utils-0.6.1`），后续打包直接复用。

## 内置书源

| ID | 名称 | 类型 | 许可 | 登录 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `standard-ebooks` | Standard Ebooks | 插件 | 公版 | 无需 | 精校公版书，EPUB / AZW3 / Kobo / 高级排版直接下载 |
| `gutendex` | Project Gutenberg（Gutendex） | 插件 | 公版 | 无需 | 古登堡公开接口检索，提供官网 EPUB / HTML / TXT 下载 |
| `oapen` | OAPEN 开放获取图书 | 规则 | 外部/官网 | 无需 | 实验性；DSpace 7 公开接口，仅检索与官网跳转 |
| `open-library` | Open Library | 规则 | 仅元数据 | 无需 | 实验性；元数据检索，跳转官网阅读/借阅 |
| `weread` | 微信读书 | 门户 | 外部/官网 | 浏览器会话 | 检索官方搜索 JSON；登录后打开官方阅读页 |
| `ncpssd` | 国家哲学社会科学文献中心 | 门户 | 外部/官网 | 浏览器会话 | 实验性；官网文献检索与全文入口 |
| `nlc` | 国家数字图书馆 | 门户 | 外部/官网 | 浏览器会话 | 实验性；仅提供登录窗口与官网入口 |
| `shlib` | 上海图书馆 | 门户 | 外部/官网 | 浏览器会话 | 实验性；仅提供登录窗口与官网入口 |
| `ucdrs` | 全国图书馆参考咨询联盟 | 门户 | 外部/官网 | 浏览器会话 | 实验性；官网登录后自行检索与文献传递 |
| `zjlib` | 浙江图书馆 | 门户 | 外部/官网 | 浏览器会话 | 实验性；官网搜索页检索与馆外访问入口 |

海外接口（`gutendex`、`oapen`、`open-library`）在部分网络下可能超时，可在「请求策略」配置代理或暂时停用；门户书源依赖页面结构，改版可能导致失效，可在「书源与登录」查看日志。

## 书源开发

书源放在 `data/` 下，启动时自动发现，修改后在「书源与登录」页点「重载」即可：

- `data/plugins/<id>/`：插件书源，`manifest.json` + 入口 `index.ts`（QuickJS 沙箱内运行，可通过 `ctx.http` 发起 GET/POST/HEAD 请求）。
- `data/rules/<id>.json`：JSON 规则书源（HTML 选择器或 JSON 路径抽取）。
- `data/portals/<id>.json`：门户书源（Playwright 驱动系统浏览器检索官方页面，`webOnly` 表示仅提供官网入口）。

公共接口与类型见 `packages/sdk/src/index.ts`（`BookSource`、`Book`、`AuthConfig` 等）。`Book.license` 取值：`public-domain` / `open-access` / `metadata-only` / `external` / `copyrighted`；`AuthConfig.type` 取值：`none` / `cookie` / `token` / `browser-session`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EBOOK_PORT` | `8787` | 宿主监听端口 |
| `EBOOK_HOST` | `127.0.0.1` | 监听地址（建议保持本机回环） |
| `EBOOK_DATA_DIR` | `<项目>/data` | 数据目录（书源、数据库、会话、备份等） |
| `EBOOK_DOWNLOAD_DIR` | `<项目>/downloads` | 电子书保存目录 |
| `EBOOK_BROWSER_PATH` | 自动探测 | 指定 Edge/Chrome 可执行文件 |
| `EBOOK_ALLOW_PRIVATE` | 未设置 | 设为 `1` 允许请求内网/回环地址（默认禁止，仅用于调试） |
| `EBOOK_WEB_DIST` | `<项目>/packages/web/dist` | 前端构建产物目录覆盖 |
| `EBOOK_PARENT_PIPE` | 未设置 | 设为 `1` 时 stdin 关闭即优雅退出（桌面壳自动设置） |
| `EBOOK_UPDATE_REPO` | `dawn-zeta/ebook` | 检查更新使用的 GitHub 仓库（`owner/repo`） |
| `EBOOK_UPDATE_API` | `https://api.github.com` | 检查更新使用的 GitHub API 地址（可指向镜像/代理） |
| `EBOOK_SOURCE_TIMEOUT_MS` / `EBOOK_PORTAL_TIMEOUT_MS` | `8000` / `30000` | 书源搜索 / 门户默认超时 |
| `HTTP_PROXY` / `HTTPS_PROXY` | 未设置 | 未在请求策略中配置代理时的默认代理 |

## 目录与数据

```text
packages/
├─ sdk/src/index.ts        # 书源 SDK 类型
├─ host/src/               # Fastify 宿主：index / config / registry / http-client / update /
│                          #   plugin-runner / rule-source / portal-source / browser-manager /
│                          #   downloader / db / policy / session-store / backup
├─ web/src/                # Vue 3 前端（搜索/图书馆/下载/书源/策略/备份/检查更新/阅读器）
└─ desktop/                # Tauri v2 桌面壳与 stage 脚本
data/                      # plugins/、rules/、portals/、ebook.sqlite、sessions/、profiles/、policy.json、backups/
downloads/                 # 下载的电子书（按书源分目录）
```

运行时文件（数据库、会话、profiles、状态、策略、备份、下载）均在 `.gitignore` 中忽略；彻底重置可删除这些文件并保留 `data/{plugins,rules,portals}`。

## 请求策略与安全

- 所有 HTTP 请求统一经 `HttpClient`：每主机串行排队 + 抖动、限速、超时、指数退避重试、响应缓存、UA 与代理（`http/https/socks5/socks5h`，在「请求策略」页修改）。
- 429 触发限流冷却，403/412/503 或识别到人机验证/登录页时进入更长冷却，不会尝试破解验证码。
- SSRF 防护：默认拒绝内网/回环/链路本地地址并校验 DNS 结果，重定向逐跳校验且跨源剥离凭据。
- 下载安全：单文件上限 512 MB，拒绝将 HTML/JSON 错误页当作电子书，文件名清洗并限制在下载目录内。
- 本机接口防护：仅监听 `127.0.0.1`，写操作校验 `Origin` 为本机页面。
- 检查更新仅请求 GitHub 公共 Releases 接口（结果缓存 5 分钟，页面按钮可强制刷新），遵循请求策略中的代理；点击外部链接时，桌面端通过系统浏览器打开。

## 登录与阅读

- **登录**（6 个门户书源）：可在「书源与登录」页打开可见登录窗口由本人登录后点「我已完成登录」保存会话（15 分钟自动关闭，同一时间仅一个可见窗口），或手动导入 Cookie / 令牌；「清除会话」会同时删除会话文件与浏览器配置目录。
- **在线阅读**：支持 EPUB、PDF、TXT；EPUB 保存 CFI，PDF 保存页码，TXT 保存滚动比例，停止操作约 0.8 秒后自动保存并在下次打开时恢复。
- **备份**：`data/backups/` 下导出明文 JSON 或 `.ebookbak`（至少 6 位密码，scrypt + AES-256-GCM），内容含策略、启停状态、阅读进度与可选会话，不含电子书文件本身。

## 核心 HTTP API

所有接口仅绑定本机，错误统一为 `{ "error": { "code": "...", "message": "..." } }`。

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查（版本、浏览器可用性、当前可见窗口） |
| `GET /api/update/check?force=1` | 检查更新（对照 GitHub Releases 最新版本与安装包资产；`force=1` 忽略缓存） |
| `POST /api/system/open-external` | 调用系统浏览器打开 GitHub 发布相关链接（桌面版使用，仅允许 GitHub 域名） |
| `GET /api/search?q=&page=` | 聚合搜索（等待全部书源完成后一次性返回） |
| `GET /api/search/stream?q=&page=` | 流式聚合搜索（NDJSON：`start` 含全部书源 → 每个书源完成即推送一条 `source`，含状态与书目 → 最后 `done`） |
| `POST /api/downloads` / `GET /api/downloads` / `POST /api/downloads/:id/retry` | 下载任务管理 |
| `GET /api/library`、`/api/library/:id/file`、`PUT /api/library/:id/progress`、`DELETE /api/library/:id` | 图书馆与阅读进度 |
| `GET /api/sources`、`POST /api/sources/:id/(enable\|disable\|reload\|verify-session\|cookie\|token\|login\|login/complete\|login/cancel\|clear-session\|clear-cooldown\|open-reader)` | 书源与登录会话 |
| `GET/PUT /api/policy` | 请求策略 |
| `POST /api/backup/export`、`GET /api/backup/file?name=`、`POST /api/backup/import` | 备份导出 / 下载 / 导入 |

## 常见问题

- **部分源超时或失败**：多为网络可达性问题，在「请求策略」配置代理或停用该源；门户源首次检索需启动无头浏览器，耗时数秒属正常。
- **提示系统浏览器不可用**：安装 Edge/Chrome，或设置 `EBOOK_BROWSER_PATH` 后重启宿主。
- **门户源为空或提示需登录**：到「书源与登录」查看日志，点「打开登录窗口」由本人完成登录。
- **检查更新失败**：可能是网络不通或 GitHub API 匿名限流，可在「请求策略」配置代理后重试；桌面端安装后启动失败可查看 `%LOCALAPPDATA%\com.ebook.desktop\logs\host.log`。
- **开发约定**：宿主与 SDK 由 Node 24 原生执行 TypeScript，相对导入需带 `.ts` 扩展名，类型导入用 `import type`，不使用 `enum`、参数属性等需转译语法。
