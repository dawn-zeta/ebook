# EBook · 本地图书搜索与阅读

一个完全在本机运行的电子书聚合检索与阅读工具：并行检索多个书源（公版 / 开放获取 / 图书馆与正版阅读平台官网入口），下载书源提供的电子书到本地，在内置阅读器中阅读 EPUB / PDF / TXT，或在应用内直接阅读官网公开页面。

- 后端：Node.js 24（原生 TypeScript 运行）+ Fastify + SQLite（`node:sqlite`）
- 前端：Vue 3 + Vite + vue-router，浅色纸感界面，中文
- 桌面端：Tauri v2，Windows x64 安装包
- 仅监听 `127.0.0.1`，无需登录本软件，所有数据保存在本机

## 功能概览

| 模块 | 说明 |
| --- | --- |
| 聚合搜索 | 并行检索所有已启用书源，每源限速、超时、独立冷却，展示各源状态与耗时；默认启用全部内置书源并优先聚合公共图书馆、公版与开放获取来源（中华古籍智慧化服务平台、识典古籍、书格等），受版权保护的商业在线书城（微信读书）结果仅在「其他在线渠道」折叠区汇总，不占用主列表；结果按「图书 / 论文」分开显示，自动归类（由书源 `category` 决定，默认图书），并自动切换到有结果的分类 |
| 下载管理 | 队列（最多 2 并发）、进度、重试，完成后自动入库；搜索结果与在线阅读页均可直接下载，在线阅读时会自动发现页面提供的 PDF / EPUB 下载链接 |
| 我的图书馆 | 本地文件管理、保存文件、删除、阅读进度 |
| 内置阅读器 | EPUB（epubjs）、PDF（pdfjs-dist）、TXT，自动保存并恢复进度 |
| 应用内在线阅读 | 官网可免登录阅读的页面直接在应用内抓取、消毒并排版显示，不弹浏览器窗口；插件型书源可通过官方接口返回分章分页正文（如国家图书馆中华古籍智慧化服务平台的 OCR 原文，阅读页显示「内容来自 … 官方接口」）；阅读页顶部提供「下载 PDF / EPUB」按钮并显示下载进度入口，同时自动解析页面 `citation_pdf_url`、`eprints.document_url`、PDF / EPUB 链接（受书源域名限制，直链下载会持久化以便重试）；支持目录/章节链接跳转与上一页/下一页，脚本渲染页面自动改用本机无头浏览器，未检测到浏览器时保留静态抓取与「在浏览器打开原网页」兜底；书源可通过 `readDomains` 声明额外允许阅读的域名（`"*"` 允许任意公开网站，仍受 SSRF 防护），OpenAlex / DOAJ 论文可直接阅读 DOI / 出版商页面 |
| 书源与登录 | 启停、重载、会话状态、打开登录窗口、导入 Cookie/令牌、解除冷却、日志 |
| 浏览器支持 | 自动识别本机任意 Chromium 内核浏览器（Edge、Chrome、Chromium、360、QQ、搜狗、夸克、千问、2345、UC、傲游、猎豹、华为、联想、百度、115、Brave、Vivaldi、Opera、Yandex 等）及注册表登记的其他浏览器，支持自定义路径与启动失败自动回退；未检测到浏览器时规则/插件书源、内置阅读与静态在线阅读照常可用，门户检索、登录窗口与需要脚本渲染的页面自动跳过或给出提示 |
| 可插拔书源 | 内置与自定义书源统一为可编辑、可替换、可删除、可导入/导出的书源：在「书源与登录」页内可直接编辑任意插件（`manifest.json` + TypeScript 入口）、规则或门户书源的完整定义，校验、测试搜索后保存立即生效；编辑内置书源会原地写回 `data/` 对应文件，新增规则/门户保存到 `data/custom/<id>.json`，新增插件保存到 `data/plugins/<id>/`；删除内置书源后可点「恢复内置书源」从随包种子找回 |
| 请求策略 | 默认策略兜底 + 按书源单独分配限速、超时、重试、缓存、UA、代理；未单独设置的书源按默认策略执行；SSRF 防护、风控冷却 |
| 备份与恢复 | 导出/导入默认策略与书源独立策略、启停状态、阅读进度与可选会话（明文或 scrypt + AES-256-GCM 加密） |
| 检查更新 | 对照 GitHub Releases 最新版本，在应用内下载并校验安装包（Windows 静默覆盖安装并自动重启，Android 调起系统安装界面） |
| 三类书源 | TypeScript 插件（QuickJS 沙箱 + 子进程）、JSON 规则书源、托管浏览器门户书源 |

## 快速开始

### 方式一：Windows 桌面版（推荐）

到 [GitHub Releases](https://github.com/dawn-zeta/ebook/releases/latest) 下载最新安装包（当前 `EBook_0.1.5_x64-setup.exe`，约 35 MB），双击安装即可，简体中文、按当前用户安装、无需管理员权限。

- 桌面端数据位置：`%LOCALAPPDATA%\com.ebook.desktop\data`（启动时同步随包内置书源：首次安装或升级会整体复制种子；之后按内容哈希增量更新——用户未改动过的内置文件随新版本自动更新，编辑/替换过的文件不覆盖，主动删除的书源不复活；页面顶部「恢复内置书源」可整体找回），日志在 `%LOCALAPPDATA%\com.ebook.desktop\logs\host.log`，下载的电子书在 `%USERPROFILE%\Downloads\EBook`。
- 应用内「检查更新」页会自动查询最新版本；点击「下载并安装」后在应用内下载并校验安装包，Windows 端自动静默覆盖安装并重启，Android 端调起系统安装界面，全程不依赖浏览器，覆盖安装不会丢失本地配置与图书。
- 壳优先复用 8787 端口上已运行的 EBook 宿主，否则用随包 `node.exe` 拉起宿主（端口被占用时自动选空闲端口，也可用 `EBOOK_PORT` 指定）；退出时宿主随之优雅退出。

### 方式二：源码运行

环境要求：**Node.js 24+**。门户书源检索、登录窗口与脚本渲染在线阅读需要任意 **Chromium 内核浏览器**（自动识别 Edge、Chrome、Chromium、360、QQ、搜狗、夸克、千问、2345、UC、傲游、猎豹、华为、联想、百度、115、Brave、Vivaldi、Opera、Yandex 等，不要求必须安装 Edge 或 Chrome；也支持 Windows 注册表登记的其他浏览器），可在「书源与登录」页填写自定义路径或设置 `EBOOK_BROWSER_PATH`。未安装/无法启动浏览器时软件照常运行：规则/插件书源、内置阅读、静态在线阅读仍可用，门户检索自动跳过并提示，登录窗口和需要脚本渲染的页面会给出中文说明。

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

| ID | 名称 | 类型 | 许可 | 登录 | 默认 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| `nlc-guji` | 中华古籍智慧化服务平台（国家图书馆） | 插件 | 公版 | 无需 | 启用 | 国家图书馆公开接口，免登录检索 1.7 万余种古籍书目与 450 余万篇 OCR 全文，支持应用内直接分章分页阅读原文；搜索优先级最高（20） |
| `shidianguji` | 识典古籍 | 门户 | 公版 | 无需 | 启用 | 免登录检索精校古籍书目与官网入口（优先级 15）；官网阅读页要求登录且限制自动化会话，应用内不抓取正文，请点「打开官网页面」在浏览器阅读；需本机 Chromium 内核浏览器 |
| `shuge` | 书格（开放古籍图书馆） | 规则 | 外部/官网 | 无需 | 启用 | 免费开放的在线古籍图书馆，检索并支持应用内阅读导言正文与官网入口（优先级 8） |
| `openstax` | OpenStax 开放教材 | 插件 | 开放获取 | 无需 | 启用 | 莱斯大学开放教材，官网公开接口检索，提供 PDF 直接下载与在线版阅读（英文教材） |
| `arxiv` | arXiv 预印本 | 插件 | 开放获取 | 无需 | 启用 | 论文类；arXiv 官方 Atom 接口检索预印本论文，提供 PDF 下载与摘要页在线阅读 |
| `doaj` | DOAJ 开放获取期刊 | 插件 | 开放获取 | 无需 | 启用 | 论文类；Directory of Open Access Journals 论文检索，识别 PDF / EPUB 全文（含 `type=printable` 等无 `.pdf` 后缀的下载地址），并支持在线阅读 DOI / 出版商页面 |
| `openalex` | OpenAlex 学术文献 | 插件 | 开放获取 | 无需 | 启用 | 论文类；开放学术知识图谱。免费接口按出口 IP 共享每日额度，容易返回 HTTP 429 限流，稍后重试或配置代理 |
| `gutendex` | Project Gutenberg（Gutendex） | 插件 | 公版 | 无需 | 启用 | 古登堡公开接口检索，提供官网 EPUB / TXT / Kindle 下载，并支持应用内在线阅读官网 HTML 全文；如直连不可达可配置代理 |
| `standard-ebooks` | Standard Ebooks | 插件 | 公版 | 无需 | 启用 | 精校公版书，EPUB / AZW3 / Kobo 等官方下载，支持应用内在线阅读；如直连不可达可配置代理 |
| `wikisource` | 维基文库（中文） | 插件 | 开放获取 | 无需 | 启用 | MediaWiki 接口检索公版古籍与自由许可文献，支持应用内在线阅读与 Wikisource 导出 EPUB；如直连不可达可配置代理 |
| `internet-archive` | 互联网档案馆 | 规则 | 外部/官网 | 无需 | 启用 | archive.org 公开检索接口，仅检索并跳转官网详情/阅读页；如直连不可达可配置代理 |
| `open-library` | Open Library | 规则 | 仅元数据 | 无需 | 启用 | 仅元数据检索，跳转官网阅读/借阅；如直连不可达可配置代理 |
| `oapen` | OAPEN 开放获取图书 | 规则 | 外部/官网 | 无需 | 启用 | DSpace 7 公开接口，仅检索与官网跳转；如直连不可达可配置代理 |
| `weread` | 微信读书 | 门户 | 外部/官网 | 浏览器会话 | 启用 | 商业在线书城，受版权保护；结果仅在「其他在线渠道」折叠区单独汇总（优先级 -10），需登录本人账号，不提供下载、不破解 DRM |
| `ncpssd` | 国家哲学社会科学文献中心 | 门户 | 外部/官网 | 浏览器会话 | 启用 | 官网文献检索需先登录，登录后跳转官网查看或阅读全文；结果归入次级折叠区 |
| `nlc` | 国家数字图书馆 | 门户 | 外部/官网 | 浏览器会话 | 启用 | 仅提供登录窗口与官网入口；如需免登录检索古籍原文，请使用 `nlc-guji` |
| `shlib` | 上海图书馆 | 门户 | 外部/官网 | 浏览器会话 | 启用 | 仅提供登录窗口与官网入口 |
| `ucdrs` | 全国图书馆参考咨询联盟 | 门户 | 外部/官网 | 浏览器会话 | 启用 | 仅提供官网登录入口 |
| `zjlib` | 浙江图书馆 | 门户 | 外部/官网 | 浏览器会话 | 启用 | 官网检索与馆外访问需本人读者证登录后使用 |

所有内置书源默认全部启用：图书类包含 `nlc-guji`（国家图书馆古籍书目与 OCR 原文）、`shidianguji`（识典古籍书目与官网入口）、`shuge`（书格）、`openstax`、`gutendex`、`standard-ebooks`、`wikisource`、`internet-archive`、`open-library`、`oapen`，论文类包含 `arxiv`、`doaj`、`openalex`；微信读书与需要登录的图书馆入口默认启用，结果归入「其他在线渠道」折叠区，不占用公共书源主列表。如某个海外接口直连不可达、限流或超时，可在「请求策略」为对应书源单独配置代理、超时或重试，或在「书源与登录」按需停用；门户书源依赖页面结构与本机浏览器，平台改版或风控可能导致失效，可在「书源与登录」查看日志、启用/停用或直接编辑。

## 书源开发与替换

所有书源都是 `data/` 下的独立文件，启动时自动发现；除了直接改文件后在「书源与登录」页点「重载」，也可以完全在应用内编辑、替换与热插拔（保存后立即生效，无需重启）：

- `data/plugins/<id>/`：插件书源，`manifest.json` + 入口 `index.ts`（QuickJS 沙箱内以子进程运行，可通过 `ctx.http` 发起 GET/POST/HEAD 请求，`ctx.log` 输出日志）。在页面点「编辑」可分别修改 manifest 与入口代码，保存前经 esbuild 语法/打包校验，并可在临时目录中沙箱内测试搜索。
- `data/rules/<id>.json`：JSON 规则书源（HTML 选择器或 JSON 路径抽取）。
- `data/portals/<id>.json`：门户书源（Playwright 驱动本机 Chromium 内核浏览器检索官方页面，`webOnly` 表示仅提供官网入口；未检测到可用浏览器时该源检索自动跳过并提示）。
- `data/custom/<id>.json`：新增的规则 / 门户书源默认保存位置。

编辑与插拔规则：

- 任意书源（内置或自定义）的卡片上都有「编辑」「删除」按钮：编辑内置书源会写回它当前所在的 `data/` 文件（卡片显示「存储 data/...」），修改 `id` 会同时重命名文件或插件目录；删除会移除定义文件、清理本地会话与浏览器配置目录。
- 新增规则/门户书源保存到 `data/custom/<id>.json`；新增插件书源保存到 `data/plugins/<id>/`。
- 编辑区支持校验、测试搜索（不落盘）、导入 JSON 文件（自动识别规则/门户定义或 `{ "type": "plugin", "manifest": ..., "code": ... }` 插件包）与导出当前定义；页内提供四种模板一键填入。
- 书源导出 / 导入：每个书源卡片可点「导出」把单个书源保存为 JSON（含启停状态）；页面顶部「导入单个书源」支持单个书源 JSON 或插件 bundle，「一键导出全部书源」/「一键导入全部书源」用于全量备份与恢复（支持书源包、书源数组，同名书源可按「覆盖同名书源」选择覆盖或跳过）。导出文件不包含登录会话、Cookie 与令牌。
- 桌面版随包附带一份内置书源种子，页面顶部「恢复内置书源」会用种子覆盖恢复内置文件（自定义书源不受影响）；宿主通过 `EBOOK_SEED_DIR` 获知种子目录。

**自定义书源 JSON 要点**（页内提供模板可一键填入）：

- 公共字段：`id`（小写字母/数字/连字符/下划线，≤48 字符，同时作为文件名）、`name`、`version`、`type`（`rule` 或 `portal`）、`license`、`domains`（声明站点域名，影响应用内在线阅读的域名校验）、`readDomains`（额外允许在线阅读/打开原网页的域名，可写 `["*"]` 允许任意公开网站）、`category`（`"book"` 图书或 `"paper"` 论文，决定搜索结果归入哪个标签页，默认图书）、`rateLimit.rps`、`auth`、`timeoutMs`、`searchPriority`（搜索排序权重，默认 `0`；`< 0` 的结果归入「其他在线渠道」折叠区）、`defaultEnabled`（默认 `true`；设为 `false` 时在首次安装或没有本地启停记录时默认停用）。
- 规则书源（`type: "rule"`）：`search.url`（可用 `{{keyword}}`、`{{page}}` 占位符）、`search.method`（`GET`/`POST`）、`search.mode`（`json`/`html`）、`search.list`（JSONPath 或 CSS 选择器）、`fields`（至少 `id`、`title`；JSON 模式用 JSONPath，HTML 模式用 CSS 选择器，`@href`/`@src`/`@attr` 取属性并自动补全相对地址）、`templates.{detail,reader,cover}`（用 `{字段名}` 模板生成来源页、在线阅读地址与封面）、`downloads`（格式 → 地址模板）。
- 门户书源（`type: "portal"`）：`homepage`、`auth.type: "browser-session"`、`search.url`（`{{keyword}}`、`{{queryB64}}` 等占位符）、`waitMs`、`resultSelector`、`itemSelector`、`titleSelector`、`authorSelector`、`coverSelector`、`bookIdPattern`、`readerUrl`（`{bookId}`/`{href}`），或 `search.json`（`list`/`title`/`id`/`author`/`cover`/`url` 字段路径）；`searchOnly: true` 表示只检索并提供「打开官网页面」入口、不显示应用内「在线阅读」按钮。
- 插件书源（`type: "plugin"`）：`manifest.json` 同样支持 `category`、`readDomains`、`searchPriority`、`defaultEnabled`（例如 arXiv / OpenAlex / DOAJ 设为 `"category": "paper"`，后两者用 `"readDomains": ["*"]` 以便在线阅读 DOI / 出版商页面）；`Book.onlineReadUrl` 指定默认在线阅读地址；入口模块可选实现 `readOnline({ url, refresh })` 返回 `{ title, html, authors?, prevUrl?, nextUrl?, prevLabel?, nextLabel?, downloads? }`，由宿主校验 URL/域名、白名单消毒并分页展示（`nlc-guji` 即通过此接口返回国家图书馆古籍 OCR 原文）。

公共接口与类型见 `packages/sdk/src/index.ts`（`BookSource`、`Book`、`AuthConfig` 等）。`Book.license` 取值：`public-domain` / `open-access` / `metadata-only` / `external` / `copyrighted`；`AuthConfig.type` 取值：`none` / `cookie` / `token` / `browser-session`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EBOOK_PORT` | `8787` | 宿主监听端口 |
| `EBOOK_HOST` | `127.0.0.1` | 监听地址（建议保持本机回环） |
| `EBOOK_DATA_DIR` | `<项目>/data` | 数据目录（书源、数据库、会话、备份等） |
| `EBOOK_SEED_DIR` | 未设置 | 内置书源种子目录（桌面壳设为随包 `resources/seed`），供「恢复内置书源」使用 |
| `EBOOK_DOWNLOAD_DIR` | `<项目>/downloads` | 电子书保存目录 |
| `EBOOK_BROWSER_PATH` | 自动探测 | 优先指定 Chromium 内核浏览器可执行文件（页面内保存的自定义路径在 `data/browser.json`，同样优先于自动探测；失效时会给出警告并继续自动检测） |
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
├─ host/src/               # Fastify 宿主：index / config / registry / custom-sources / plugin-spec / http-client / update / updater /
│                          #   plugin-runner / rule-source / portal-source / online-reader /
│                          #   browser-manager / browser-detect / downloader / db / policy / session-store / backup
├─ web/src/                # Vue 3 前端（搜索/图书馆/下载/书源/策略/备份/检查更新/阅读器）
└─ desktop/                # Tauri v2 桌面壳与 stage 脚本
data/                      # plugins/、rules/、portals/、custom/、ebook.sqlite、sessions/、profiles/、policy.json、source-policies.json、browser.json、backups/
downloads/                 # 下载的电子书（按书源分目录）
```

运行时文件（数据库、会话、profiles、状态、策略、浏览器配置、备份、自定义书源、更新安装包 `data/updates/`、下载以及桌面壳的内置书源同步记录 `data/.seed-manifest.json`）均在 `.gitignore` 中忽略；彻底重置可删除这些文件并保留 `data/{plugins,rules,portals}`。

## 请求策略与安全

- 请求策略分两层：**默认策略**（`data/policy.json`，在「请求策略」页修改，作为所有未单独配置书源的兜底）与**书源独立策略**（`data/source-policies.json`，只保存显式设置的字段）。在「请求策略」页可对每个书源展开单独设置：字段留空即继承；代理支持「继承默认」「显式直连（不使用代理）」与「自定义代理」；「恢复默认」清除覆盖；在「书源与登录」卡片上也有当前策略摘要与跳转入口。
- 优先级：书源独立策略 > 书源自身配置（`manifest` 的 `rateLimit.rps` / `timeoutMs` / `proxy: "direct"`）> 默认策略。限速、请求超时、重试、缓存、UA 均按书源生效；下载超时仍单独取较长值。策略变化、书源删除或重命名时会同步清理/迁移对应策略与 HTTP 缓存。
- 所有 HTTP 请求统一经 `HttpClient`：每主机串行排队 + 抖动、限速、超时、指数退避重试、响应缓存、UA 与代理（`http/https/socks5/socks5h`）。未在策略中配置代理时沿用 `HTTP_PROXY` / `HTTPS_PROXY`。
- 429 触发限流冷却，403/412/503 或识别到人机验证/登录页时进入更长冷却。
- SSRF 防护：默认拒绝内网/回环/链路本地地址并校验 DNS 结果，重定向逐跳校验且跨源剥离凭据。
- 下载安全：单文件上限 512 MB，拒绝将 HTML/JSON 错误页当作电子书，文件名清洗并限制在下载目录内。
- 本机接口防护：仅监听 `127.0.0.1`，写操作校验 `Origin` 为本机页面。
- 检查更新仅请求 GitHub 公共 Releases 接口（结果缓存 5 分钟，页面按钮可强制刷新），遵循默认策略中的代理；安装包在应用内下载并校验大小与 SHA-256，Windows 下载完成后自动关闭应用、静默覆盖安装并重启，Android 下载 APK 后调起系统安装界面；打开发布页等外部链接时，桌面端通过系统浏览器打开。

## 登录与阅读

- **登录**（6 个需要登录的门户书源：微信读书、`ncpssd`、`nlc`、`shlib`、`ucdrs`、`zjlib`，均默认启用）：在「书源与登录」页可打开可见登录窗口由本人登录并点「我已完成登录」保存会话（15 分钟自动关闭，同一时间仅一个可见窗口），或手动导入 Cookie / 令牌；「清除会话」会同时删除会话文件与浏览器配置目录。登录、扫码与验证码均由本人完成，软件不代填凭据、不绕过登录或风控。
- **在线阅读（应用内）**：带官网阅读链接的图书（如国家图书馆古籍 OCR 原文、书格导言正文、Standard Ebooks 在线版、OAPEN / Open Library 页面、Gutenberg HTML 全文）点击「在线阅读」后由宿主请求官网页面或调用书源官方接口，提取正文并经白名单消毒后排版显示，不弹出浏览器窗口；顶部工具栏会携带搜索结果中的下载选项，并自动发现当前页面提供的 PDF / EPUB 链接（例如出版商页面的 `citation_pdf_url`），可直接加入下载队列并在「下载」页查看进度或重试，即使正文提取失败也仍可下载文件；正文内的站内链接、目录（如 Standard Ebooks 的 `/text` 目录）和底部「上一页 / 下一页」可直接点击继续阅读，未声明域名的外部链接会被拦截。页面依赖脚本渲染时自动回退到本机无头浏览器（任意 Chromium 内核浏览器，启动失败会自动改用下一个候选）渲染；未检测到可用浏览器时仅使用静态抓取，需要脚本渲染的页面会提示安装/配置浏览器并保留「在浏览器打开原网页」兜底；需要登录、人机验证或无法提取时给出提示，并保留「打开官网登录」「在浏览器打开原网页」入口。识典古籍（`shidianguji`）因官网阅读页要求登录并限制自动化会话，只提供检索结果与「打开官网页面」入口。
- **本地文件阅读**：内置阅读器支持 EPUB、PDF、TXT；EPUB 保存 CFI，PDF 保存页码，TXT 保存滚动比例，停止操作约 0.8 秒后自动保存并在下次打开时恢复。MOBI / AZW3 等格式会在图书馆标注「需外部阅读器」，可保存文件后用外部阅读器打开。
- **备份**：`data/backups/` 下导出明文 JSON 或 `.ebookbak`（至少 6 位密码，scrypt + AES-256-GCM），内容含默认策略、书源独立策略、启停状态、阅读进度与可选会话，不含电子书文件本身；导入旧备份若缺少书源策略字段，仅恢复原有内容，不会清空当前书源策略。

## 核心 HTTP API

所有接口仅绑定本机，错误统一为 `{ "error": { "code": "...", "message": "..." } }`。

| 路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查（版本、浏览器可用性、当前可见窗口） |
| `GET /api/update/check?force=1` | 检查更新（对照 GitHub Releases 最新版本与安装包资产；`force=1` 忽略缓存） |
| `GET /api/update/download` | 查询应用内更新下载状态（进度、校验、错误） |
| `POST /api/update/download` | 开始应用内下载并校验最新安装包，保存到应用数据目录 `updates/` |
| `POST /api/update/install` | 安装已下载并校验的安装包（Windows 静默覆盖安装并重启；Android 调起系统安装界面，未授权时引导开启「安装未知应用」） |
| `POST /api/system/open-external` | 调用系统浏览器打开 GitHub 发布页等外部链接（仅允许 GitHub 域名；下载安装不再经浏览器） |
| `GET /api/search?q=&page=` | 聚合搜索（等待全部书源完成后一次性返回） |
| `GET /api/search/stream?q=&page=` | 流式聚合搜索（NDJSON：`start` 含全部书源 → 每个书源完成即推送一条 `source`，含状态与书目 → 最后 `done`） |
| `POST /api/downloads` / `GET /api/downloads` / `POST /api/downloads/:id/retry` | 下载任务管理；`POST` 支持 `{ bookId, format }`，也支持 `{ sourceId, format, url, title?, authors?, filename?, bookId? }` 直接下载在线阅读页发现的直链（校验书源域名并持久化直链以便重试） |
| `GET /api/library`、`/api/library/:id/file`、`PUT /api/library/:id/progress`、`DELETE /api/library/:id` | 图书馆与阅读进度 |
| `GET /api/sources`、`POST /api/sources/:id/(enable\|disable\|reload\|verify-session\|cookie\|token\|login\|login/complete\|login/cancel\|clear-session\|clear-cooldown\|open-reader\|online-read)` | 书源与登录会话；`online-read` 按书源会话抓取并提取官网页面正文（返回 `{ page: { title, url, html, prevUrl, nextUrl, mode, ... } }`），`open-reader` 在可见浏览器窗口打开原网页 |
| `GET /api/sources/:id/definition` | 读取任意书源（插件/规则/门户/自定义）的可编辑定义：插件返回 `{ manifest, code, entry }`，规则/门户返回 `{ definition }` |
| `GET /api/sources/export`、`GET /api/sources/:id/export`、`POST /api/sources/import` | 全量 / 单个书源导出（`ebook-sources` v1 书源包，单个书源同样返回含一个书源的兼容书源包）与导入（`{ payload, overwrite }`，支持书源包、书源数组、单书源 JSON 或插件 bundle） |
| `POST /api/sources/validate` / `POST /api/sources/test` | 校验书源载荷（`{ definition }` 或 `{ plugin: { manifest, code } }`；插件会做 esbuild 编译检查）与不带保存地测试搜索（附带 `keyword`，插件在临时沙箱中运行） |
| `POST /api/sources/save`、`DELETE /api/sources/:id` | 保存/新建/重命名任意书源（`{ originalId, definition }` 或 `{ originalId, plugin: { manifest, code } }`），删除任意书源并清理会话与浏览器配置 |
| `POST /api/sources/restore-builtin` | 从内置种子恢复内置书源（仅当 `EBOOK_SEED_DIR` 的种子存在时可用，返回 `{ restored }`） |
| `GET/POST /api/custom-sources`、`GET /api/custom-sources/:id`、`DELETE /api/custom-sources/:id`、`POST /api/custom-sources/(validate\|test)` | 自定义书源旧版接口（保留兼容，内部委托到统一的 `/api/sources/*` 实现；自定义接口仅接受规则/门户 JSON） |
| `GET/PUT /api/policy` | 读取/更新默认请求策略（未单独设置的书源按此执行） |
| `PUT /api/sources/:id/policy` | 设置/清除指定书源的独立请求策略：请求体 `{ "policy": { ... } }` 仅保存显式字段，子集覆盖默认策略；传 `null` 或 `{}` 恢复使用默认策略（`proxy: ""` 表示显式直连）；返回 `{ source }` 含当前 `policy.override / effective / manifest` |
| `GET /api/browser/status` | 浏览器检测状态（当前使用的浏览器、候选列表、警告、备注、自定义路径） |
| `PUT /api/browser/config` | 设置自定义浏览器路径（`{ "executablePath": "C:\\...\\browser.exe" }`，空字符串清除），保存到 `data/browser.json` 并重新检测 |
| `POST /api/browser/refresh` | 重新读取配置并检测浏览器（清除失败退避） |
| `POST /api/browser/close` | 关闭当前可见浏览器窗口（登录/阅读） |
| `POST /api/backup/export`、`GET /api/backup/file?name=`、`POST /api/backup/import` | 备份导出 / 下载 / 导入 |

## 常见问题

- **部分源超时或失败 / 为什么默认开启全部书源**：内置书源默认全部启用（`nlc-guji`、`shidianguji`、`shuge`、`openstax`、`arxiv`、`doaj`、`openalex`、`gutendex`、`standard-ebooks`、`wikisource`、`internet-archive`、`open-library`、`oapen`，以及 `weread`、`ncpssd`、`nlc`、`shlib`、`ucdrs`、`zjlib` 门户书源）；海外接口或限流源若直连不可达，可在「请求策略」为对应书源单独配置可用代理/超时，或在「书源与登录」按需停用；门户源首次检索需启动无头浏览器，耗时数秒属正常；未检测到可用浏览器时门户源显示「缺浏览器」并自动跳过，不影响其他书源。
- **提示未检测到可用浏览器 / 浏览器启动失败**：在「书源与登录」页顶部查看已检测到的候选与失败原因；可安装或修复任意 Chromium 内核浏览器（Edge、Chrome、360、QQ、搜狗、夸克、千问、Brave、Vivaldi 等），在页面内填写自定义浏览器路径并点「保存并检测」，或设置 `EBOOK_BROWSER_PATH` 后重启宿主；某个候选启动失败时会自动回退到下一个候选。
- **门户源为空或提示需登录**：到「书源与登录」查看日志，点「打开登录窗口」由本人完成登录（需本机有可用浏览器）。
- **「在线阅读」提示需要登录或无法提取**：需要登录的站点先点「打开官网登录」由本人完成登录，再回到阅读页点「刷新」；依赖特殊脚本或受保护的页面可点「在浏览器打开原网页」；未检测到浏览器时仅做静态抓取，页面依赖脚本渲染会给出提示。
- **书源修改 / 替换后搜不到结果**：先在「书源与登录」页点对应书源的「编辑」，用「测试搜索」验证选择器 / JSONPath / 插件代码与字段映射（`fields.id`、`fields.title` 必填）；确认书源已启用且未处于冷却；门户书源依赖本机浏览器，首次测试较慢，未检测到浏览器时会提示跳过；与已有书源 `id` 重复会被拒绝（如需替换同一来源，请直接编辑该源，或先删除再新建）；插件代码语法或 manifest 有误会在保存前给出具体行列与原因；改坏了内置书源可点「恢复内置书源」找回。
- **检查更新失败**：可能是网络不通或 GitHub API 匿名限流，可在「请求策略」的默认策略中配置代理后重试；桌面端安装后启动失败可查看 `%LOCALAPPDATA%\com.ebook.desktop\logs\host.log`。
- **开发约定**：宿主与 SDK 由 Node 24 原生执行 TypeScript，相对导入需带 `.ts` 扩展名，类型导入用 `import type`，不使用 `enum`、参数属性等需转译语法。
