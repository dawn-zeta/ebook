# EBook · 本地图书搜索与阅读

一个完全在本机运行的电子书聚合检索与阅读工具：并行检索多个**合法公开书源**（公版 / 开放获取 / 图书馆与正版阅读平台官网入口），下载书源提供的电子书到本地，并在内置阅读器中阅读 EPUB / PDF / TXT。

- 后端：Node.js 24（原生 TypeScript 运行）+ Fastify + SQLite（`node:sqlite`）
- 前端：Vue 3 + Vite + vue-router，浅色纸感界面，中文
- 仅监听 `127.0.0.1`，无需登录本软件，所有数据保存在本机

## 合规声明与边界

本项目只聚合**合法、公开、官方**的来源，并遵守以下边界：

- **不接入影子图书馆**：不包含、不提供 LibGen、Z-Library、Sci-Hub、Anna's Archive、流亡图书馆等盗版站点的任何入口、镜像、API 或解析规则。
- **不审核下载需求**：只要图书带有可用的下载选项（`downloads` 或书源实现了 `resolveDownload`），无论 `license` 是 `public-domain`、`open-access`、`metadata-only`、`external` 还是 `copyrighted`，前端都会展示下载按钮，宿主 `Downloader` 直接入队下载，不按许可字段拦截；没有直接下载选项的来源只提供官网阅读或登录入口。
- **登录是可选能力，且只由用户本人完成**：对于需要登录的站点（如微信读书、国家哲学社会科学文献中心、各图书馆馆外访问），软件提供「打开登录窗口」在本机 Edge/Chrome 中由用户自己在官网登录，或由用户手动粘贴自己浏览器里的 Cookie / 令牌。软件**不索要、不代输**账号密码、验证码或扫码内容，不绕过登录与风控。
- **不抓正文、不破解 DRM**：门户型书源仅在官方页面检索书目并给出官网阅读链接，在线阅读通过打开官方页面完成；不逆向私有 API、不绕过登录与 DRM。
- **登录状态仅为本地启发式判断**：例如检测到 `wr_vid` 这类关键 Cookie 就标记为「已登录」，实际权限以官网为准。
- 遇到 429 / 403 / 人机验证页会触发冷却并提示用户，不会尝试破解验证码。

## 功能概览

| 模块 | 说明 |
| --- | --- |
| 聚合搜索 | 并行检索所有已启用书源，每个源限速、超时、独立冷却；展示各源状态、耗时与失败原因 |
| 下载管理 | 队列（最多 2 并发）、进度、重试；下载完成后自动入库 |
| 我的图书馆 | 本地文件管理、保存文件、删除、阅读进度展示 |
| 内置阅读器 | EPUB（epubjs）、PDF（pdfjs-dist）、TXT；自动保存并恢复阅读进度（CFI / 页码 / 滚动比例） |
| 书源与登录 | 书源启停、重载、会话状态、打开登录窗口、导入 Cookie/令牌、清除会话、解除冷却、可见日志 |
| 请求策略 | 每主机限速、抖动、超时、重试、缓存、UA、代理、SSRF 防护、风控识别与分级冷却 |
| 备份与恢复 | 导出/导入策略、启停状态、阅读进度与可选会话（默认明文导出，可选 scrypt + AES-256-GCM 加密；不含电子书文件） |
| 三类书源 | TypeScript 插件（QuickJS 沙箱 + 子进程）、JSON 规则书源、托管浏览器门户书源 |

## 环境要求

- **Node.js 24+**（依赖原生 TypeScript 类型擦除直接运行 `.ts`，无需编译宿主）
- Windows / macOS / Linux
- 系统已安装 **Microsoft Edge 或 Google Chrome**（门户书源、检索与登录窗口使用系统浏览器，不额外下载 Chromium；也可用 `EBOOK_BROWSER_PATH` 指定可执行文件）
- 首次安装依赖需要访问 npm registry（`npm install`）
- 打包 Windows 桌面端（可选）另需：Rust（`stable-x86_64-pc-windows-msvc`）、Visual Studio 2022 Build Tools（含 MSVC 链接器）、WebView2 Runtime（Windows 11 自带）与 NSIS 工具缓存（见「桌面端」一节）

## 快速开始

```bash
# 1. 安装依赖（npm workspaces：sdk / host / web）
npm install

# 2. 构建前端（输出到 packages/web/dist，宿主会自动托管）
npm run build

# 3. 启动本地服务（默认 http://127.0.0.1:8787）
npm start
```

启动后浏览器打开 <http://127.0.0.1:8787>。可用 `npm run typecheck` 检查 `packages/sdk` 与 `packages/host` 的类型。

### 开发模式

```bash
# 终端 A：宿主（修改宿主代码后自动重启）
npm run dev:host

# 终端 B：Vite 前端开发服务器（http://localhost:5173，/api 代理到 127.0.0.1:8787）
npm run dev:web
```

### 桌面端（Windows · Tauri v2）

将本软件打包为独立桌面应用（安装包约 35 MB）：Rust 壳 + 随包 `node.exe`（Node 24 原生运行宿主 `.ts` 源码，无需编译宿主）+ 暂存的生产依赖与前端构建产物。

**架构**

- 壳启动后优先复用已在 8787 端口运行的 EBook 宿主；否则用随包 `node.exe` 拉起宿主（端口被其他程序占用时自动选空闲端口，或用 `EBOOK_PORT` 指定）。
- 壳内嵌的 `frontendDist` 只是启动占位页，窗口就绪后导航到本机宿主页面 `http://127.0.0.1:<port>`；宿主仍只监听 `127.0.0.1`。
- 壳退出时关闭宿主 stdin 管道（`EBOOK_PARENT_PIPE=1`），宿主优雅退出；5 秒未退出则强制结束。

**打包命令**（在仓库根目录执行）

```bash
# 仅暂存 resources/：随包 node.exe、宿主与 SDK 源码、生产依赖 node_modules、前端 dist、种子书源
npm run desktop:stage

# 开发运行：debug 壳直接复用仓库源码、系统 PATH 中的 node 与仓库 data/ 目录
npm run desktop:dev

# 完整打包（前端 build → stage → tauri build），输出 NSIS 安装包
npm run desktop:build
```

安装包产物：`packages/desktop/src-tauri/target/release/bundle/nsis/EBook_0.1.0_x64-setup.exe`（约 35 MB，简体中文，按当前用户安装，无需管理员权限）。

**桌面端数据位置**

| 路径 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\com.ebook.desktop\data` | 数据目录（首次启动从内置 `seed` 复制 plugins / rules / portals；数据库、会话、策略、备份均在此） |
| `%LOCALAPPDATA%\com.ebook.desktop\logs\host.log` | 宿主标准输出与错误日志 |
| `%USERPROFILE%\Downloads\EBook` | 下载的电子书与「我的图书馆」文件 |

**打包网络说明**

- crates 下载可通过 `~/.cargo/config.toml` 配置国内镜像（如 rsproxy）。
- 首次打包需要 NSIS 工具；若直连 GitHub 超时，可先用代理下载并解压到 bundler 缓存目录 `%LOCALAPPDATA%\tauri`，之后打包会直接复用并校验哈希（Git Bash 示例，按需替换或去掉 `--proxy`）：

```bash
mkdir -p /tmp/nsis-dl && cd /tmp/nsis-dl
curl --proxy socks5h://127.0.0.1:10808 -L -o nsis-3.13.zip \
  https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip
curl --proxy socks5h://127.0.0.1:10808 -L -o nsis_tauri_utils.zip \
  https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.6.1/nsis_tauri_utils.zip

TOOLS="$LOCALAPPDATA/tauri"
mkdir -p "$TOOLS/NSIS-plugins/nsis_tauri_utils-0.6.1"
unzip -q -o nsis-3.13.zip -d "$TOOLS" && mv "$TOOLS/nsis-3.13" "$TOOLS/NSIS-3.13"
unzip -q -o nsis_tauri_utils.zip -d "$TOOLS/NSIS-plugins/nsis_tauri_utils-0.6.1"
```

  校验值：`nsis-3.13.zip` SHA1 `DB14F8AF2EA346B786C6AE19343F61AAF5E09B8E`；`nsis_tauri_utils.zip` SHA256 `83AEDE92017AC290A7F2BD606B01950CAB2C0E88093D5F2DC9D2AE83BD94DB96`。
- 安装包默认使用 WebView2 Bootstrapper：目标机未安装 WebView2 Runtime 时安装程序会联网下载引导程序（Windows 11 已自带，无需联网）。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EBOOK_PORT` | `8787` | 宿主监听端口 |
| `EBOOK_HOST` | `127.0.0.1` | 监听地址（建议保持本机回环） |
| `EBOOK_DATA_DIR` | `<项目>/data` | 数据目录（书源、数据库、会话、备份等） |
| `EBOOK_DOWNLOAD_DIR` | `<项目>/downloads` | 电子书文件保存目录 |
| `EBOOK_BROWSER_PATH` | 自动探测 | 指定 Edge/Chrome 可执行文件路径 |
| `EBOOK_ALLOW_PRIVATE` | 未设置 | 设为 `1` 时允许请求内网/回环地址（默认禁止，用于自建书源调试） |
| `EBOOK_WEB_DIST` | `<项目>/packages/web/dist` | 前端构建产物目录覆盖（桌面端指向随包 `web/`） |
| `EBOOK_PARENT_PIPE` | 未设置 | 设为 `1` 时监听 stdin，管道关闭即优雅退出（桌面壳启动宿主时自动设置） |
| `EBOOK_SOURCE_TIMEOUT_MS` | `8000` | 书源未在 manifest 指定 `timeoutMs` 时的搜索超时 |
| `EBOOK_PORTAL_TIMEOUT_MS` | `30000` | 门户书源未指定 `timeoutMs` 时的默认超时 |
| `HTTP_PROXY` / `HTTPS_PROXY` | 未设置 | 当「请求策略」中未配置代理时作为默认代理 |

## 目录结构

```text
.
├─ package.json                # npm workspaces 根配置与脚本
├─ packages/
│  ├─ sdk/src/index.ts         # 书源 SDK 类型：Book / SearchPage / SourceContext / SourceManifest 等
│  ├─ host/src/
│  │  ├─ index.ts              # Fastify 入口与全部 HTTP API、静态资源托管
│  │  ├─ config.ts             # 路径、端口、环境变量
│  │  ├─ registry.ts           # 书源发现/启停/重载、并行聚合搜索、会话状态与冷却
│  │  ├─ plugin-runner.ts      # 插件运行器（子进程管理、IPC、HTTP 代理、超时）
│  │  ├─ plugin-worker.ts      # 插件子进程：esbuild 打包 → QuickJS 沙箱执行
│  │  ├─ rule-source.ts        # JSON 规则书源（JSONPath / CSS 选择器 / 模板）
│  │  ├─ portal-source.ts      # 门户书源（Playwright 驱动系统浏览器 + 页面抽取）
│  │  ├─ browser-manager.ts    # 无头检索上下文、可见登录/阅读窗口（单窗口、15 分钟自动关闭）
│  │  ├─ http-client.ts        # 统一 HTTP 客户端：限速、重试、缓存、重定向防护、风控冷却、下载
│  │  ├─ url-safety.ts         # SSRF 校验与域名匹配
│  │  ├─ session-store.ts      # Cookie Jar / 令牌持久化（0600）
│  │  ├─ downloader.ts         # 下载队列与入库
│  │  ├─ db.ts                 # SQLite（downloads / library 表）
│  │  ├─ policy.ts             # 请求策略读写与默认值
│  │  ├─ backup.ts             # 备份导出（明文/加密）与导入解析
│  │  ├─ errors.ts             # 统一错误码与映射
│  │  └─ source-types.ts       # 运行时接口
│  ├─ web/                     # Vue 3 前端（Search / Library / Downloads / Sources / Policy / Backup / Reader）
│  └─ desktop/                 # Tauri v2 桌面壳（Windows 安装包）
│     ├─ src-tauri/src/main.rs # Rust 壳：拉起/复用内置 Node 宿主、加载其页面、退出时回收
│     ├─ src-tauri/tauri.conf.json
│     ├─ ui/index.html         # 启动占位页（嵌入二进制）
│     └─ scripts/              # stage.mjs 暂存随包资源、gen-icon.mjs 生成图标
├─ data/                       # 运行时数据（见下）
└─ downloads/                  # 下载的电子书（按书源分目录）
```

### 运行时数据目录

| 路径 | 内容 |
| --- | --- |
| `data/plugins/<id>/` | 插件书源：`manifest.json` + 入口文件（默认 `index.ts`） |
| `data/rules/<id>.json` | JSON 规则书源 |
| `data/portals/<id>.json` | 门户书源配置 |
| `data/ebook.sqlite` | 下载任务与图书馆记录（含阅读进度） |
| `data/sources-state.json` | 各书源启用/停用状态 |
| `data/policy.json` | 请求策略（由「请求策略」页保存） |
| `data/sessions/<sourceId>.json` | 本机会话（Cookie Jar 与令牌，权限 0600） |
| `data/profiles/<sourceId>/` | 托管浏览器持久化配置目录（门户书源登录态保存在此） |
| `data/backups/*.ebookbak`、`data/backups/*.json` | 导出的备份文件（加密 `.ebookbak` / 明文 `-plain.json`） |
| `downloads/<sourceId>/` | 下载的电子书文件 |

上述运行时文件（数据库、会话、profiles、状态、策略、备份、下载）均在 `.gitignore` 中忽略。

## 内置书源

| ID | 名称 | 类型 | 许可 | 登录 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `standard-ebooks` | Standard Ebooks | 插件 | 公版 | 无需 | 精校公版书，支持 EPUB / AZW3 / Kobo EPUB / 高级排版 EPUB 直接下载 |
| `gutendex` | Project Gutenberg（Gutendex） | 插件 | 公版 | 无需 | 古登堡计划公开接口 `gutendex.com` 检索，提供官网 EPUB / HTML / TXT 下载 |
| `oapen` | OAPEN 开放获取图书 | 规则 | 外部/官网 | 无需 | 实验性；DSpace 7 公开检索接口，仅检索与官网跳转 |
| `open-library` | Open Library（开放图书馆） | 规则 | 仅元数据 | 无需 | 实验性；书目元数据检索，跳转官网阅读/借阅 |
| `weread` | 微信读书 | 门户 | 外部/官网 | 浏览器会话 | 检索官方全局搜索 JSON；登录后打开官方阅读页，不抓正文、不下载 |
| `ncpssd` | 国家哲学社会科学文献中心 | 门户 | 外部/官网 | 浏览器会话 | 实验性；官网文献检索，跳转官网查看全文 |
| `nlc` | 国家数字图书馆（馆外访问入口） | 门户 | 外部/官网 | 浏览器会话 | 实验性；`webOnly`，仅提供登录窗口与官网入口 |
| `shlib` | 上海图书馆（馆外访问入口） | 门户 | 外部/官网 | 浏览器会话 | 实验性；`webOnly`，仅提供登录窗口与官网入口 |
| `ucdrs` | 全国图书馆参考咨询联盟（官网入口） | 门户 | 外部/官网 | 浏览器会话 | 实验性；`webOnly`，检索与文献传递需在官网登录后自行操作 |
| `zjlib` | 浙江图书馆（官网检索 / 馆外访问） | 门户 | 外部/官网 | 浏览器会话 | 实验性；官网搜索页检索 + 馆外访问登录入口 |

提示：

- 各书源不受网络环境影响的差异较大：`gutendex`、`oapen`、`open-library` 等海外接口在部分网络下可能超时，可在「请求策略」中配置代理，或在「书源与登录」页暂时停用。
- 门户书源依赖页面结构，站点改版可能导致检索失效（可在「书源与登录」页看到错误信息与日志）。
- 在「书源与登录」页停用的源会在搜索时显示为「已停用」。

## 书源开发指南

书源放在 `data/` 目录下，启动时自动发现，无需修改宿主代码。三类书源的公共 manifest 字段与 SDK 类型见 `packages/sdk/src/index.ts`：

- `BookSource` 接口：`search(query) → SearchPage`，可选 `resolveDownload(bookId, format) → { url, filename?, headers? }`、`verifySession() → { loggedIn, message? }`
- `Book.license`：`public-domain` / `open-access` / `metadata-only` / `external` / `copyrighted`
- `AuthConfig.type`：`none` / `cookie` / `token` / `browser-session`

### 1. 插件书源（`data/plugins/<id>/`）

目录包含 `manifest.json` 与入口文件（默认 `index.ts`）：

```json
{
  "id": "my-plugin",
  "name": "我的插件书源",
  "version": "1.0.0",
  "type": "plugin",
  "entry": "index.ts",
  "description": "说明文字",
  "homepage": "https://example.org/",
  "license": "public-domain",
  "licenseNote": "许可说明",
  "domains": ["example.org"],
  "rateLimit": { "rps": 0.5 },
  "headers": { "Accept": "text/html" },
  "auth": { "type": "none" },
  "experimental": false,
  "timeoutMs": 20000
}
```

入口文件默认导出工厂函数：

```ts
interface Ctx {
  sourceId: string;
  config: Record<string, unknown>;
  log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  http: {
    request(method: string, url: string, opts?: Opts): Promise<{ status: number; headers: Record<string, string>; body: string; url: string }>;
    get(url: string, opts?: Opts): Promise<{ status: number; headers: Record<string, string>; body: string; url: string }>;
    post(url: string, body?: string, opts?: Opts): Promise<{ status: number; headers: Record<string, string>; body: string; url: string }>;
    getJson<T = unknown>(url: string, opts?: Opts): Promise<T>;
    getText(url: string, opts?: Opts): Promise<string>;
  };
}
// Opts: { headers?: Record<string, string>; body?: string; timeoutMs?: number; cache?: boolean }
// 仅允许 GET / POST / HEAD；cache: false 可跳过响应缓存

export default function createSource(ctx: Ctx) {
  return {
    async search({ keyword, page }) {
      return {
        books: [{
          id: `${ctx.sourceId}:some-slug`,   // 必须带 sourceId 前缀并全局一致，下载时会原样传回 resolveDownload
          sourceId: ctx.sourceId,
          title: '书名',
          authors: ['作者'],
          license: 'public-domain',
          downloads: [{ format: 'epub', label: 'EPUB', url: 'https://example.org/book.epub' }],
          links: [{ label: '来源页', url: 'https://example.org/book' }],
        }],
        page,
        hasMore: false,
      };
    },
    // 可选：下载时的动态解析（优先于 book.downloads[].url 的静态地址）
    async resolveDownload(bookId, format) {
      return { url: 'https://example.org/book.epub', filename: 'book.epub' /* headers?: Record<string,string> */ };
    },
    // 可选：登录状态检查
    async verifySession() {
      return { loggedIn: false, message: '无需登录' };
    },
  };
}
```

**沙箱与运行机制**

- 宿主为每个插件 `fork` 一个子进程（`plugin-worker.ts`），用 esbuild 把入口及其本地依赖打包为 CJS，然后加载进 QuickJS（`quickjs-emscripten`，内存上限 64MB、栈 512KB）。
- 插件**不能使用 Node.js API / `require` / `fs` / `fetch`**；所有网络请求通过 `ctx.http`，由子进程经 IPC 发送给宿主，宿主用统一 `HttpClient`（限速、SSRF 防护、缓存、风控冷却）代理执行后回传。
- 超时：初始化 20s（脚本求值 5s、启动 8s），单次调用 15–20s，且受 manifest `timeoutMs` 约束；超时后宿主会杀掉子进程并标记为需要重启，下次调用自动重新拉起。
- 插件日志通过 `ctx.log.*` 写入「书源与登录」页的运行日志。

**resolveDownload 约定**

- `bookId` 与 `search()` 返回的 `book.id` 完全一致（包含 `sourceId:` 前缀），插件自行剥离前缀。
- 返回的 `url` 必须是 `http(s)://`，可带 `filename` 与额外 `headers`；下载器会校验、限速并写入 `downloads/<sourceId>/`。
- 下载器会**优先**调用 `runtime.resolveDownload`（即使 `book.downloads` 里也有链接），只在没有 `resolveDownload` 时才用静态 `downloads[].url`。

**示例：Standard Ebooks 的下载中转页**

`standardebooks.org` 的下载地址首次请求会返回一个 HTML 中转页（meta refresh 指向带 `?download-token=` 的一次性地址）。因此 `data/plugins/standard-ebooks/index.ts` 实现了 `resolveDownload`：

1. 由 `bookId`（slug，如 `lewis-carroll_sylvie-and-bruno`）还原书目路径并拼出 `https://standardebooks.org/ebooks/<slug>/downloads/<slug><suffix>`；
2. 用 `ctx.http.get(direct, { headers: { Accept: 'text/html' }, cache: false })` 获取中转页（`cache: false` 保证 token 是新的）；
3. 从 HTML 中解析 `http-equiv="refresh"` 里的 token URL（或直接从响应头/内容判断已开始下载），返回给下载器真正下载。

### 2. JSON 规则书源（`data/rules/<id>.json`）

适用于公开 JSON API 或简单 HTML 列表页，无需写代码：

```json
{
  "id": "my-rule",
  "name": "规则书源",
  "version": "1.0.0",
  "type": "rule",
  "license": "metadata-only",
  "domains": ["api.example.org"],
  "rateLimit": { "rps": 0.5 },
  "timeoutMs": 15000,
  "search": {
    "url": "https://api.example.org/search?q={{keyword}}&page={{page}}",
    "method": "GET",
    "headers": { "Accept": "application/json" },
    "body": "",
    "mode": "json",
    "list": "$.docs[*]",
    "total": "$.numFound",
    "pageSize": 20
  },
  "fields": {
    "id": "$.key",
    "title": "$.title",
    "authors": "$.author_name",
    "cover": "$.cover_i",
    "year": "$.first_publish_year",
    "language": "$.language",
    "description": "$.subject"
  },
  "templates": {
    "cover": "https://covers.example.org/b/id/{value}-M.jpg",
    "detail": "https://example.org{id}",
    "reader": "https://example.org{id}"
  },
  "downloads": { "epub": "https://files.example.org/{id}.epub" }
}
```

- `search.url`（POST 时还包括 `search.body`）支持 `{{keyword}}`（URL 编码）与 `{{page}}`；`mode` 为 `json` 或 `html`。
- `fields`：JSON 模式下为 JSONPath；HTML 模式下为 CSS 选择器（`选择器@attr` 取属性，`href`/`src` 会自动解析为绝对地址）。每个字段也支持字符串数组，按顺序取第一个非空结果。
- 自动生成字段：`id`、`title` 必填，`authors`（数组或分号/中文分号分隔的字符串）、`cover`、`year`、`language`、`description`。
- `templates`：`cover`（`{value}` 为 `cover` 字段原值）、`detail`、`reader`（生成 `links` 与 `onlineReadUrl`）。
- `downloads`：键为格式，值为 URL 模板，生成可下载选项；不受 `license` 限制，任意许可的图书均可配置。

### 3. 门户书源（`data/portals/<id>.json`）

用托管浏览器（无头 Playwright + 系统 Edge/Chrome）打开官方页面并抽取结果，`auth.type` 必须为 `browser-session`：

```json
{
  "id": "my-portal",
  "name": "某门户",
  "version": "0.1.0",
  "type": "portal",
  "homepage": "https://www.example.cn/",
  "license": "external",
  "licenseNote": "仅提供检索与官网入口",
  "domains": ["www.example.cn"],
  "experimental": true,
  "auth": {
    "type": "browser-session",
    "loginUrl": "https://www.example.cn/login",
    "loginDomains": ["www.example.cn"],
    "requiredCookies": ["uid", "token"]
  },
  "search": {
    "url": "https://www.example.cn/search?q={{keyword}}",
    "waitMs": 3000,
    "resultSelector": "a[href*='/detail']",
    "itemSelector": "li, .item",
    "titleSelector": "a",
    "authorSelector": ".author",
    "coverSelector": "img@src",
    "bookIdPattern": "id=([A-Za-z0-9_-]+)",
    "readerUrl": "https://www.example.cn/book/{bookId}"
  }
}
```

- `search.url` 支持占位符：`{{keyword}}`（URL 编码）；配合 `queryTemplate` / `nameTemplate` 还可使用 `{{queryB64}}` / `{{nameB64}}`（把模板中的 `{keyword}` 替换后做 UTF-8 Base64 再 URL 编码，用于部分国内站点的检索参数）。
- **HTML 模式**（默认）：`resultSelector` 命中链接后，用 `itemSelector` 向上寻找条目容器，再按 `titleSelector` / `authorSelector` / `coverSelector` 抽取；`bookIdPattern` 是作用于链接的捕获正则；`readerUrl` 支持 `{bookId}`、`{href}`、`{url}`。
- **JSON 模式**：若页面正文就是 JSON，可配置 `search.json`：`{ list, id, title, author?, cover?, url? }`（`list` 与各字段均为点号路径，见 `data/portals/weread.json`）。
- `webOnly: true` + `note`：该源不做站内检索，搜索时状态显示为「需官网」，提示用户到官网内登录后检索（见 `nlc` / `shlib` / `ucdrs`）。
- 门户书源的可选字段 `resultSelector` / `itemSelector` / `titleSelector` / `authorSelector` / `coverSelector` / `bookIdPattern` / `readerUrl` / `waitMs` / `json` / `webOnly` / `note`。

### 调试与启停

- 在「书源与登录」页可启用/停用、重载（修改文件后点「重载」即可生效）、查看每个源的错误与运行日志。
- 对应 API：`POST /api/sources/:id/enable | disable | reload`。
- 新增或修改书源文件后重启宿主（或点重载）即可，无需重新构建前端。

## 请求策略与安全防护

所有 HTTP 请求（插件代理、规则书源、下载）统一经过 `HttpClient`，默认策略见 `packages/host/src/policy.ts`（可在「请求策略」页修改，保存到 `data/policy.json`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `userAgent` | `EBook/0.1 (local personal reader)` | 全局默认 UA（manifest 可覆盖 headers） |
| `defaultRps` | `1` | 未配置 `rateLimit.rps` 时的每主机限速（0.1–20 请求/秒） |
| `requestTimeoutMs` | `15000` | 普通请求超时（2000–120000 ms） |
| `cacheTtlMs` | `600000` | 响应缓存时间（0 关闭，最多 24 小时） |
| `maxRetries` | `2` | 仅对网络错误与 408/500/502/503/504 指数退避重试（0–5）；超时、登录、风控不重试 |
| `proxy` | 空 | 支持 `http://`、`https://`、`socks5://`、`socks5h://`，留空直连 |

防护与风控机制：

- **每主机串行排队 + 随机抖动**：把对同一主机的请求按 `1/rps` 间隔排队并叠加随机抖动，避免突发请求。
- **分级冷却**：429 触发限流冷却（遵守 `Retry-After`）；403/412/503 与识别到人机验证/登录页时进入更长的验证冷却；冷却状态在「书源与登录」页可见，可手动「解除冷却」。
- **SSRF 防护**：默认拒绝内网、回环、链路本地等非公网地址（含 DNS 解析结果校验）；`EBOOK_ALLOW_PRIVATE=1` 仅供本地调试。重定向**逐跳**重新校验，跨源跳转时剥离 `Cookie`、`Authorization` 等凭据。
- **下载安全**：单文件上限 512 MB；拒绝把 HTML/JSON 错误页当作电子书保存；文件名清洗并限制在 `downloads/<sourceId>/` 目录内；下载进度节流写库。
- **本机接口防护**：服务只监听 `127.0.0.1`；所有写操作校验 `Origin` 必须是本机页面；文件读取接口防止路径穿越。

## 登录与会话（可选）

需要登录的源（目前是 6 个门户书源）支持三种方式，均在「书源与登录」页直接操作：

1. **打开登录窗口**：宿主用系统 Edge/Chrome 启动一个可见的持久化窗口（`data/profiles/<sourceId>/`），由用户本人在官网完成登录（扫码/验证码都在该窗口内由用户操作）。点「我已完成登录」后宿主从该窗口读取 Cookie 并保存会话并校验；点「取消登录」则不保存。同一时间只允许一个可见窗口，登录窗口 15 分钟后自动关闭。
2. **导入 Cookie**：在已登录该网站的浏览器开发者工具中复制 Cookie 请求头，粘贴后导入（仅接受简单 `name=value; ...` 形式），保存到 `data/sessions/<sourceId>.json`（权限 0600）。
3. **保存令牌**：对 `auth.type = token` 的书源填写个人访问令牌，宿主按配置的请求头或查询参数附加。

门户书源的每次检索/打开阅读页都会使用对应源的持久化浏览器配置；「在线阅读（打开官网）」会在托管可见浏览器中打开官方阅读页，由用户本人在已登录状态下阅读。点「清除会话」会同时删除该源的本机会话文件与浏览器配置目录（`data/profiles/<sourceId>/`），之后需重新登录。某个源有可见窗口打开时，该源的检索会被拒绝并提示先关闭窗口。

## 在线阅读

- 支持格式：EPUB、PDF、TXT（其他格式会提示用「保存文件」下载后本地打开）。
- EPUB：`epubjs` 渲染（`openAs: 'epub'` 通过 `/api/library/:id/file` 加载二进制），支持上一页/下一页按钮与键盘 ← →。
- PDF：`pdfjs-dist` 逐页显示，支持上一页/下一页、页码输入跳转、键盘 ← → / PageUp / PageDown；按容器宽度与设备像素比渲染。
- TXT：纯文本滚动阅读。
- 进度自动保存：停止操作后约 0.8 秒防抖保存，页面隐藏或离开时立即补发；EPUB 保存 CFI 与百分比，PDF 保存页码与百分比，TXT 保存滚动比例与百分比；下次打开同一本书自动恢复。

## 备份与恢复（可选加密）

- **导出**：`POST /api/backup/export`，`password` 留空时导出明文 JSON（`data/backups/ebook-backup-<UTC时间>[-with-sessions]-plain.json`，页面按钮显示「导出明文备份」）；填写至少 6 位密码时导出加密文件（`data/backups/ebook-backup-<UTC时间>[-with-sessions].ebookbak`）。可选包含本机会话（Cookie/令牌），页面提供「下载备份文件到本机」（`GET /api/backup/file?name=...`，支持 `.ebookbak` 与 `.json`）。
- **明文格式**：直接是备份 payload JSON `{ app: "ebook", version: 1, exportedAt, policy, sources, includesSessions, sessions?, library }`，不加密，便于查看与手工编辑；包含会话时请妥善保管。
- **加密格式**：JSON 信封 `{ format: "ebook-backup", version: 1, createdAt, kdf: { name: "scrypt", N: 32768, r: 8, p: 1, salt }, cipher: { name: "aes-256-gcm", iv, tag, ciphertext } }`，AAD 为 `ebook-backup-v1`，salt 16 字节、IV 12 字节。密码不保存，解密失败统一提示「解密失败：密码错误或备份文件已损坏」。
- **内容**：请求策略、书源启停状态、图书馆条目元数据与阅读进度、可选会话。
- **不包含电子书文件**。导入时（`POST /api/backup/import` 自动识别明文与加密格式，加密备份需提供密码）：
  - 策略字段经校验后覆盖保存；
  - 书源启停状态按备份更新；
  - 会话仅在备份包含会话时导入；
  - 阅读进度**仅合并当前图书馆中已存在的图书**，且仅当备份进度更新时才覆盖（不存在的条目跳过，不会自动下载电子书）。

## HTTP API 概要

所有接口仅绑定本机，错误统一返回 `{ "error": { "code": "...", "message": "..." } }`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查：浏览器可用性、当前可见窗口、前端是否已构建 |
| `GET /api/sources` | 书源列表：manifest、会话状态、冷却、日志、启用状态 |
| `POST /api/sources/:id/enable` / `disable` | 启用 / 停用书源（持久化到 `data/sources-state.json`） |
| `POST /api/sources/:id/reload` | 重新加载（插件会重启子进程） |
| `POST /api/sources/:id/verify-session` | 检查登录状态（可选主动校验） |
| `POST /api/sources/:id/cookie` | 导入 Cookie：`{ cookie }` |
| `POST /api/sources/:id/token` | 保存令牌：`{ token }` |
| `POST /api/sources/:id/login` | 打开可见登录窗口 |
| `POST /api/sources/:id/login/complete` | 读取登录窗口 Cookie、保存会话并关闭窗口 |
| `POST /api/sources/:id/login/cancel` | 关闭登录窗口且不保存 |
| `POST /api/sources/:id/clear-session` | 清除本机会话文件与门户浏览器配置（`data/profiles/<id>/`），之后需重新登录 |
| `POST /api/sources/:id/clear-cooldown` | 解除冷却 |
| `POST /api/sources/:id/open-reader` | 在可见浏览器中打开官方阅读页：`{ url }`（需属于该源域名） |
| `POST /api/browser/close` | 关闭当前可见浏览器窗口 |
| `GET /api/search?q=&page=` | 聚合搜索（`page` 1–20），返回图书、各源状态与耗时 |
| `GET /api/downloads` | 下载任务列表 |
| `POST /api/downloads` | 新建下载：`{ bookId, format }` |
| `POST /api/downloads/:id/retry` | 重试失败的下载 |
| `GET /api/library` | 图书馆列表（含进度） |
| `GET /api/library/:id/file` | 获取/下载文件，支持 `Range` 206 |
| `PUT /api/library/:id/progress` | 保存阅读进度：`{ kind, location?, page?, scrollRatio?, percent? }` |
| `DELETE /api/library/:id` | 删除图书馆条目及本地文件 |
| `GET /api/policy` / `PUT /api/policy` | 读取 / 保存请求策略 |
| `POST /api/backup/export` | 导出备份：`{ password?, includeSessions }`（`password` 留空为明文 JSON，填写则加密为 `.ebookbak`） |
| `GET /api/backup/file?name=` | 下载备份文件（`.ebookbak` / `.json`） |
| `POST /api/backup/import` | 导入备份：`{ backup, password? }`（自动识别明文/加密，加密备份需密码） |

## 常见问题与排查

- **搜索时部分源显示「超时」或「失败」**：多为网络可达性问题（如 Gutendex / OAPEN / Open Library 在部分网络需要代理），可在「请求策略」里配置 `HTTP/SOCKS` 代理，或停用不可达的源；门户源首次检索需要启动无头浏览器，耗时数秒属正常。
- **提示「系统浏览器不可用」**：安装 Edge/Chrome，或设置环境变量 `EBOOK_BROWSER_PATH` 指向浏览器可执行文件后重启宿主。
- **门户源显示「需登录」或结果为空**：站点可能要求登录、触发风控或页面结构变化。到「书源与登录」页查看该源日志与提示；登录请点「打开登录窗口」在弹窗中由本人完成。
- **某源一直「冷却中」**：等待冷却结束，或确认网络/登录正常后在书源卡片点击「解除冷却」。
- **页面打不开 / 提示前端未构建**：先执行 `npm run build` 生成 `packages/web/dist`，再启动宿主。
- **下载后电子书在哪里**：默认在 `downloads/<sourceId>/`，也可通过 `EBOOK_DOWNLOAD_DIR` 修改；「我的图书馆」页提供「保存文件」。桌面端默认在 `%USERPROFILE%\Downloads\EBook`。
- **桌面端安装后启动失败**：查看 `%LOCALAPPDATA%\com.ebook.desktop\logs\host.log` 中宿主输出（占位页也会显示最近几行日志）；若提示端口被其他程序占用，可设置环境变量 `EBOOK_PORT` 后重启。开发模式（`npm run desktop:dev`）日志在仓库 `data/ebook-desktop.log`。
- **如何彻底重置运行时数据**：停止宿主后删除 `data/ebook.sqlite`、`data/sessions/`、`data/profiles/`、`data/sources-state.json`、`data/policy.json`、`data/backups/` 与 `downloads/`（书源定义 `data/plugins`、`data/rules`、`data/portals` 会保留）。

## 开发约定

- 宿主与 SDK 使用 Node 24 原生 TypeScript 执行：相对导入需写 `.ts` 扩展名，类型导入使用 `import type`，不使用需要转译的语法（如 `enum`、参数属性）。
- `npm run typecheck` 仅检查 `packages/sdk` 与 `packages/host`；前端通过 `npm run build` 由 Vite 构建。
- 前端页面改动后需重新 `npm run build` 才能被宿主托管的最新版本访问到（开发时可用 `npm run dev:web`）。
- 数据库使用 `node:sqlite` 的同步 API；`downloads` 表记录任务，`library` 表记录已下载图书及进度。
