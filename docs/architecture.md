# PrismGate Node 架构

## 目录架构与模块职责

PrismGate 采用 monorepo 工作区结构，将纯 Node 网关内核、Electron 桌面壳、插件 SDK、共享 UI 组件与官方内置插件解耦为独立包：

```mermaid
flowchart LR
  UI["desktop/ (Electron + React UI)"] --> IPC["受控 preload IPC / web-bridge"]
  IPC --> GW["packages/gateway/ (纯 Node 微内核网关)"]
  GW --> Core["core-plugins.ts (Cordis 式 Scope + 8 项内置开关)"]
  GW --> Reg["registry-client.ts (双 CDN + Ed25519 离线验签)"]
  GW --> Dev["dev-plugins.ts (热挂载 + fs.watch 300ms)"]
  UI --> SharedUI["packages/ui/ (双主题与自定义 CSS Token)"]
  GW --> SDK["packages/plugin-sdk/ (契约 / SAST / testing / CLI)"]
  GW --> Host["PluginHost (独立进程 JSON-RPC 2.0 + 诊断日志)"]
  Host --> Plugins["plugins/ (官方基线 / 热覆盖 / 社区 / dev 插件)"]
  GW --> Store["gate.sqlite / tasks.db / 媒体资产与缓存"]
```

| 目录 | 职责与核心模块 |
| --- | --- |
| `packages/gateway/` | **纯 Node 网关微内核**（`package.json`、`README.md` 与 `src/` 模块，独立于 Electron 与 React）：Fastify 服务与生命周期（`service.ts`）；OpenAI 兼容多模态路由、幂等重放、Range / HTTP 206 资产流式输出（`routes.ts`）；异步任务执行与备份恢复（`executor.ts`）；模型与账号健康度追踪（`health.ts`）；`AccountScheduler` 多档位硬过滤、配额状态判定、并发配额与冷却防风控（`account-scheduler.ts`）；媒体预览代理与 MIME 校验（`media-preview.ts`）；存储治理 `StorageManager`（`storage-manager.ts`）；微内核 Scope 与内置模块开关（`core-plugins.ts`）；双 CDN + Ed25519 签名注册表客户端（`registry-client.ts`）；本地开发热挂载与自动热重载（`dev-plugins.ts`）；四层优先级 `PluginRegistry`（`dev > override > installed > builtin`）与官方热覆盖校验（`plugin-registry.ts`）；独立进程 `PluginHost`、JSON-RPC 2.0（protocolVersion 1/2、`stream/chunk` 与 `stream/end` 流式通知）与 Node `--permission` 沙箱（`plugin-host.ts`）；插件包发现/安装/SAST 预检与 Canary 回滚（`packages.ts`、`code-bundle.ts`、`code-install.ts`）；环境依赖探测安装（`prerequisite-manager.ts`）；应用自动更新（`app-updater.ts`）；本地提供方（`local-providers.ts`）；变更日志与权限差异（`changelog.ts`）；统计与历史归档（`analytics.ts`、`archive.ts`） |
| `desktop/` | **Electron 桌面壳与 React UI**：主进程、托盘与受控 preload（`src/main.ts`、`src/tray.ts`、`src/preload.ts`）；隔离网页会话、持久化分区与按插件 ID 派生 `pgp1.<pluginId>.<mac>` 令牌的 `web-bridge`（`src/profiles.ts`）；微内核前端视图解析（`src/workbench/kernel.ts`）；应用入口、通用组件、图标与样式（`src/index.html`、`src/index.tsx`、`src/components.tsx`、`src/icons.ts`、`src/theme.css`）；模块化页面 `src/pages/`（含 `DeclarativePanelView.tsx` 声明式零 XSS 面板、`PluginAboutView.tsx` 插件详情与运行/开发诊断日志抽屉、`PluginsPage.tsx` 等 13 个页面）；弹窗 `src/modals/`（含 `AppUpdateModal.tsx`、`VersionHistoryModal.tsx` 等 8 个弹窗）；以及子进程入口与 MCP 工具入口（`plugin-process.mjs`、`plugin-thread.mjs`、`mcp.mjs`、`mcp-tools.json`） |
| `packages/plugin-sdk/` | **插件协议与开发 SDK**：`webProvider`（`web-provider.mjs`）、单一校验源（`validation.mjs`，统一约束 `pluginKind`、`theme` / `panel` 声明式 schema、安全路径、权限、环境依赖、SVG 图标、`minHostVersion` 与 SAST 静态安全扫描）、离线单测夹具（`testing.mjs`）、完整 TypeScript 类型声明（`index.d.ts`）、宿主/Worker/测试辅助（`host.mjs`、`worker.mjs`、`provider.mjs`、`provider-test.mjs`、`instantiate.mjs`、`index.mjs`）以及校验与命令行工具（`check.mjs`、`cli.mjs`） |
| `packages/ui/` | **双主题 Design System 与原语组件**：`theme.css`、`theme.ts`（含自定义 `--prism-*` CSS Token 安全注入/清理）、`primitives.tsx`、`forms.tsx`、`layout.tsx`、`overlay.tsx`、`icons.ts`、`index.ts` |
| `plugins/` | **8 个官方内置插件离线基线**：`aistudio`、`colab`、`flow`、`flowmusic`、`gemini`、`grok`、`muse`、`vids`（各自在 `prismgate-dev/prismgate-plugin-<id>` 独立维护并支持在线热更新与签名聚合拉取，零宿主硬编码） |
| 根配置与工具 | `biome.json`（统一 Biome 静态检查配置）、`config/`（预装清单与插件市场兜底索引）、`scripts/`（源码打包 `stage-source.mjs`、清单生成、市场构建、签名拉取 `fetch-official-plugins.mjs`、官方同步 `sync-official-plugins.mjs` 与插件脚手架 `plugin-dev.mjs`）、`docs/`（架构、能力清单与插件开发指南）、`tests/`（单元、集成与端到端测试） |

### 网关核心机制要点

- **调度与防风控**：`account-scheduler.ts` 维护账号状态机（`active`、`refreshing`、`expired`、`verification`、`cooldown`、`backoff`）与额度状态（`ok`、`low`、`exhausted`、`unknown`），支持 `tierRank` / `meetsTier` 订阅档位硬过滤、全局与单产品并发上限以及验证/风控信号识别。
- **全模态资产与预览**：`routes.ts` 将本地落盘资产通过 `/v1/assets/:id` 与 `/api/v1-gateway/assets/:id` 提供给客户端，并支持 `Accept-Ranges: bytes` 与 HTTP `206` / `416` 流式分片读取；`media-preview.ts` 负责受控远端预览代理（拦截私网地址、按魔数识别 MIME 并限制大小）。
- **四层运行时插件解析栈**：由 `plugin-registry.ts` 按 **`dev > override > installed > builtin`** 优先级统一解析目录视图，官方热覆盖仅允许包名为 `@prismgate/plugin-<id>` 的包覆盖同 ID 内置插件，本地开发挂载可无侵入覆盖官方或社区插件。
- **独立进程与沙箱**：`plugin-host.ts` 经独立 Node 子进程承载插件通信，支持 JSON-RPC 2.0 协议 v1/v2 与 `stream/chunk`、`stream/end` 流式通知；共享 `node-stdio` 包及声明了受限权限（非 `host` 文件系统且无 `cli` 权限）的外部代码插件以 Node `--permission` 方式启动，仅开放必要读取目录与专属 `plugin-data` 写入目录。
- **存储治理**：`storage-manager.ts` 统一检查并清理全局与分区缓存及冗余数据库空间，跳过活跃分区和外部托管目录，避免误删运行中数据。
- **网页桥接令牌**：`profiles.ts` 与 `plugin-host.ts` 使用主令牌对插件 ID 做 HMAC-SHA256 派生（`pgp1.<pluginId>.<mac>`），避免向插件子进程暴露全局 `web-bridge` 主令牌。

## PrismGate Microkernel v3（微内核 + 万物皆插件）

Microkernel v3 将宿主自身的能力模块与外部生态扩展统一纳入可组合、可验证、可回滚的微内核模型，支持 **`provider`**（AI 服务）、**`theme`**（纯零 XSS CSS Token 主题）、**`panel`**（零 XSS 声明式 UI 面板）与 **`middleware`**（洋葱钩子中间件）四种插件形态。

### 1. `core-plugins.ts` — Cordis 式 Scope 生命周期与 8 项内置可开关功能
- **微内核 Scope 模型**：`createPluginKernel()` 为每个挂载的插件维护独立 `PluginScope` 与 `disposers` 列表，插件通过 `PluginContext` 注册 `registerTab`、`registerTheme`、`registerCommand`、`hook` 与 `onDispose`；卸载时按 **LIFO 逆序**幂等执行清理，杜绝监听器或视图残留。
- **三阶段洋葱钩子**：内置 `pre-route`、`post-generate`、`on-task-error` 三阶段钩子管线，通过 `(ctx, next)` 串行调度并阻止同一处理器重复调用 `next()`。
- **8 项内置可开关功能**：
  - 工作区（`workspace`）：`core.overview`（概览）、`core.routes`（路由策略）、`core.tasks`（任务与作品）
  - 管理（`manage`）：`core.analytics`（用量统计）、`core.access`（API 接入）
  - 系统（`system`）：`core.storage`（存储治理）、`core.mcp`（MCP 服务）
  - 主题（`theme`）：`core.themes`（默认双主题）
- **工作区预设（`WORKSPACE_PROFILES`）**：内置 `full`（全能创作工作台）、`gateway-minimal`（极简纯网关）与 `creator-studio`（多模态创作台）三套一键切换预设，前端通过 `desktop/src/workbench/kernel.ts` 动态裁剪侧边栏、命令面板与主题切换入口。

### 2. `registry-client.ts` — 双 CDN + Ed25519 离线验签
- **双镜像自动容灾**：默认依次尝试 GitHub Pages（`https://prismgate-dev.github.io/plugin-registry/registry.json`）与 jsDelivr（`https://cdn.jsdelivr.net/gh/prismgate-dev/plugin-registry@gh-pages/registry.json`），支持通过 `PRISMGATE_REGISTRY_URL` 配置自定义镜像列表（逗号分隔，强制 HTTPS 或本机回环）。
- **离线验签**：同步拉取同路径 `.sig` 签名信封，使用 Node 原生 `crypto.verify`（Ed25519）与 SHA-256 校验 `registry.json` 原始字节；内置 `OFFICIAL_REGISTRY_PUBLIC_KEY`（支持 `PRISMGATE_REGISTRY_PUBLIC_KEY` 覆盖），任何签名缺失、算法不符或摘要篡改均立即拒绝。
- **社区与官方分层**：官方插件元数据由签名聚合仓权威下发，社区插件仍通过公开 GitHub `topic:prismgate-plugin` 自动发现并隔离标注来源风险。

### 3. SAST 静态安全扫描 + Canary 启动自检自动回滚
- **静态安全体检（`scanPluginSecurity`）**：由 `packages/plugin-sdk/validation.mjs` 作为单一校验源提供，`packages/plugin-sdk/check.mjs` 与 `npm run plugin:check -- <dir> --security` 共同复用；对 `provider` 代码插件静态扫描危险执行/越权模式，对纯声明式 `theme` 与 `panel` 插件直接确认零 JS 执行通过。
- **协议兼容性门禁（`minHostVersion`）**：插件可在清单中声明语义化 `minHostVersion`，宿主通过 `validateMinHostVersion` 与 `checkHostCompatibility` 在激活前拦截不兼容版本。
- **Canary 启动自检与原子回滚（`code-install.ts`）**：升级已安装代码插件时，先暂存旧版本到 `.prev` 并归档至 `.history`（最多保留 5 份快照），随后以新版本启动并执行 `canaryVerify` 自检；一旦自检失败，原子回滚目录、`installed` 状态并重新挂载上一健康版本，确保账号与登录态不受影响。

### 4. `dev-plugins.ts` — `PRISMGATE_DEV_PLUGINS` 热挂载与 `fs.watch` 自动热重载
- **双来源目录解析**：支持环境变量 `PRISMGATE_DEV_PLUGINS`（按分号/逗号/换行分隔，绝不按冒号拆分以兼容 Windows 盘符路径）与仓库根目录 `.prismgate-dev.json`（仅非打包开发态生效，且环境变量优先级更高），同时支持传入单个插件目录或包含多个插件仓的父目录。
- **安全装载与故障隔离**：逐文件执行 `safeFile`、体积上限与 realpath 越界校验并计算 `bundleSha256`；单个坏目录仅记录警告并跳过，绝不阻塞网关启动。
- **自动热重载与诊断日志**：开发挂载插件接入 `fs.watch` 防抖自动热重载（300ms），并由网关向前端提供插件维度诊断日志 RPC（`pluginLogs` / `clearPluginLogs`），在 `PluginAboutView.tsx` 底部以紧凑等宽字体呈现 `RPC`、`热重载`、`生命周期`、`stderr` 记录与自动脱敏提示。

### 5. `scripts/fetch-official-plugins.mjs` — 构建期签名拉取机制
- **零外部依赖构建期工具**：在打包或 CI 流水线中运行 `node scripts/fetch-official-plugins.mjs [outputDir] [pluginId] [--dry-run]`（默认输出 `.cache/official-plugins`）。
- **端到端完整性链条**：
  1. 从双 CDN 候选源拉取 `registry.json` 与 `registry.sig`，执行 Ed25519 + SHA-256 验签；
  2. 解析目标官方插件的固定提交或分支来源，依次从 `raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 下载 `package.json`、`prism-plugin.json` 及 `fileList` 声明文件；
  3. 逐文件校验 `safeFile` 与体积限制后计算 `bundleDigest`，与注册表 `bundleSha256` 严格比对；
  4. 通过后以临时目录原子替换目标目录（`--dry-run` 仅验签与校验哈希不落盘），杜绝半写入产物污染打包结果。

## 插件解耦目标与验收

目标是宿主与插件之间没有私有源码依赖，插件之间没有直接依赖。双方只共享公开、版本化的协议。桌面通过 JSON-RPC 2.0 和独立 Node 子进程通信。Gate 旧同步存储接口由子进程内的 Worker 适配。共享 Prism 包直接使用标准输入输出，不加载 Gate SDK。

- 分发使用标准 npm 包。package.json 的 prismgate 字段声明协议范围、入口、能力与权限。npm、固定提交的 Git 仓库和本地目录都转换为一致的安装记录。预装只改变来源。发现、预览和安装不执行第三方脚本。
- 声明式 HTTP 插件由宿主解释。受信代码插件按需在独立 Node 子进程启动，用标准输入输出传输 JSON-RPC 2.0，日志走标准错误。初始化时协商版本与能力。SDK 只提供类型和辅助函数，不导入桌面应用或数据库代码。
- 宿主管理生命周期、路由、任务、存储和授权。插件负责产品登录流程、模型发现与生成协议。网页会话由宿主按插件和账号隔离，通过限定权限的句柄访问。第三方扩展不得直接获得全局凭据或任意页面脚本执行权限。
- 子进程只提供故障隔离。社区 webProvider 代码具有当前用户的本机权限，仅可安装可信来源。预览展示文件和整包摘要，启动前复核摘要。执行超时或崩溃时保留任务状态，未知结果禁止自动重提。
- 参考 [VS Code Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host)、[JSON-RPC 2.0](https://www.jsonrpc.org/specification)、[Magpie 社区插件](https://github.com/magpie-community/plugins) 和 [DeepSeek Harness 静态索引](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)。

### 合并前验收

1. 移走产品插件目录，宿主、托盘、设置与市场仍可用，模型列表为空。
2. 仓库外只依赖公开 SDK 创建、测试、打包一个新产品。安装后完成模拟登录、列模型和生成，宿主无源码改动。
3. 同一受信插件包预装和独立安装使用相同加载器，运行同一套协议测试。越权访问其他插件账号被拒绝。
4. 插件崩溃、挂起或升级失败，其他插件继续服务。旧版本可恢复，已提交的生成任务不重复执行。
5. 兼容版本可独立升级，不兼容版本在激活前明确拒绝。卸载后重启没有残留路由。
6. 对照历史功能逐产品验收。模拟协议测试和真实账号生成分开记录。

## 共享协议 v1

通用包在 package.json 声明 prism.protocolVersion=1、runtime=node-stdio、manifest=./prism-plugin.json。宿主先校验声明和权限，再以 discoverModels 校验能力。v1 通用包没有 initialize 请求。调用顺序为 quote、execute，需要取消时以相同 runId 调用 cancel。仅接受 free 且 worstCaseCents 为 0 的报价。报价不缓存。Gate 扩展在 initialize 中协商私有接口版本。

独立 tgz 安装与宿主源码无关。手动授权绑定解包后文件树的 SHA-256，启动前重新检查。撤信会清除授权并等待子进程退出。应用外的 SDK 归档 SHA-256 与安装目录摘要不同。可用 PRISM_CONTRACT_TGZ 和 PRISM_CONTRACT_SHA256 指定离线验收原包，未设置时仅用测试夹具。测试不依赖相邻仓库。

## 启动与权限

Electron 主进程维护托盘、文件选择和独立网页窗口。渲染层仅通过 preload 调用受控 IPC。每个网页会话使用独立的持久化 partition，窗口关闭后可以重新打开。移除时清理站点数据和缓存。网站可能拒绝内嵌浏览器或弹窗登录，同步登录态会将认证数据提供给对应的内置产品插件，不能据此推断订阅权益已验证。

后台由 Node 24 运行。Fastify 将管理接口与对外网关分别绑定到本机回环。管理接口使用随机令牌，客户端使用可撤销的子密钥。gate.sqlite 保存插件、账号、分组与偏好，tasks.db 存储子密钥摘要、任务与资产元数据。API Key 保存在本机数据库中，未提供操作系统密钥库加密。请保护整个数据目录。

## 插件契约

网页登录时宿主管理独立窗口和会话，受信插件通过 webProvider 的 webUrl、requiredCookies、可选 loginReady 和 extractSession 判断是否完成登录。登录必须回到产品来源，账号写入成功且插件返回 closeLogin 后才关闭登录窗口。普通「打开网页」不自动关闭。中途退出可从原会话继续。

内置网页插件通过 prism-plugin.json 的 accountDriver 控制账号入口。web 仅支持网页登录，web+api-key 另提供官方密钥接入。SDK 同时校验新增密钥的权限。外部 openai-http 运行时仅提供密钥接入。

插件通过自身 npm 包的 prism-plugin.json 提供 usage.summary、usage.steps 和可选 usage.note。桌面只展示纯文本，不执行说明中的代码。需要登录的操作指南由插件提供 profileScoped 和同源链接。

插件可实现只读 readAccountInfo(ctx, account)，登录、手动刷新以及账号页请求 includeBenefits 时调用。列表按会话版本缓存 60 秒，跳过停用账号。仅展示校验过的 tier、expiresAt（套餐到期）、refreshAt（额度刷新）、credits、tokens、computeUnits、unitsPerHour、quotas（分项余量与总量）、modelCount 和检查时间。时间戳使用毫秒。AI Studio 在等级查询缺失时只核对该分区默认账号 Google One 的当前方案，不采用推荐项。无法核实的字段留空，不用会话过期时间推算会员期限，不根据可见模型推断订阅等级。刷新权益失败不阻断登录。展示用的权益快照不能签发报价。

- 内置包导出接收 provider 的 ESM 工厂。插件声明服务地址、网页入口、指南和附加模型。PluginHost 经独立进程调用 status、accounts、models、testModel、power 和内部 endpoint。热替换先校验候选实例，旧实例等请求完成后退出。Worker 不作为第三方代码沙箱。
- npm、GitHub 和本地市场来源走同一清单解析流程。声明式插件禁止可执行入口。社区 webProvider 允许同名适配器和 web 或 web+api-key 账号驱动，按 package.json 的 files 属性安装通过 `packages/plugin-sdk/validation.mjs` 安全路径校验的 `.mjs`、`.json`、`.md` 和 `.svg` 文件（最多声明 40 项，最多 3 级路径，`icon.svg` 需为无脚本无外链且不超过 16 KiB 的纯 SVG）。HTTP 兼容包按启用账号分别发现模型，执行绑定到返回该模型的账号。内置产品同名模型优先使用可运行的网页账号，其次按添加顺序选择。更换服务地址前需移除旧账号。详见 [SDK 开发说明](../packages/plugin-sdk/README.md)。
- SDK 的 serve 命令用于独立联调，支持模型发现和非流式聊天。桌面后台另有流式聊天、语音、图片和异步媒体路由。两者尚未完全合并。

### Colab 算力插件

旧版依据为 03f4fc18 的 core/colab_client.py、core/colab_studio.py 和 core/colab_voice_clone.py，口播路线见 02e566ef。模型能力页列出配方的输入、默认硬件和执行时限。以下是旧版运行配置，并非对当前库存或执行成功率的保证。

| 默认运行时 | 配方 | 新版执行设计 |
| --- | --- | --- |
| CPU | Whisper 字幕、分轨、视频转 GIF、Kokoro | CLI 按任务临时分配，完成后释放 |
| T4 | F5-TTS、MMAudio、抠图、ACE-Step、SDXL Lightning、超分补帧、LTX、Sonic | CLI 按任务申请，先检查显存和依赖，未获资源时等待或结束 |
| A100 | MiniMax-H3 | 优先同账号已初始化的 A100。无可复用机器时引导打开或导入预置 Notebook。Sonic 只作可选替代 |

**已实现**  网页分区只读同步套餐、计算单元、消耗速率和可申请规格。planCompute 只返回下一步。预置 Notebook 使用所选网页账号的独立会话打开，也可以定位本地文件。只允许插件声明的同源指南，已有页面打开时不替换用户当前页面。历史兼容服务记录只保留在本机，不能用于路由或新增账号。

**执行器接入设计，尚未实机验收**

1. 网页、CLI、运行时分别识别。插件为每个账号维护独立授权上下文，绑定经核对的 CLI 身份、网页会话版本和运行时 ID。多账号由用户指定。身份不明或 CLI 使用共享系统默认凭据时停止，不在全局凭据库切换账号。
2. 预检展示模型、输入、目标硬件、既有实例归属、余额、预计上限及证据时间。CU 消耗速率不代表本次总成本。无可靠上限时拒绝自动下单。查看账号、刷新模型和路由预检均不申请资源。
3. 经确认后由 Node 插件调用隔离的可选 CLI 执行端，宿主无 Python 依赖。以业务任务号创建唯一运行时租约，记录申请、环境准备、权重就绪、执行、取回、释放各阶段。执行端只接收已登记配方和校验后的参数。远端先验证实际 GPU、可用显存及环境版本，再上传任务素材。
4. 用户已有实例须确认闲置并授权复用。A100 先检查 ComfyUI 和 MiniMax-H3 权重，未就绪时提示运行 Notebook 前两格。CLI 支持的 GPU 参数不等于账号能分到机器。已明确分配失败时不重试高阶卡，不自动替换模型、账号或升卡。提交结果未知时只查原会话。
5. 只释放本次任务创建并持有租约的实例。用户已有实例保留，取消或失败时仍需确认释放结果。重启后先恢复租约，无法确认时提示核对，不自动重复执行。

## 路由和任务

模型名使用插件 ID 加斜线和原始模型名。手动、优先和会话分组根据在线模型列表选择。auto 别名选择首个符合类别的在线模型，没有成本或质量评分。插件声明的类别不代表该模型已验收。

异步请求先记录本地任务，再提交到上游。幂等键按客户端隔离。上游编号与账号和地址绑定，重启后由客户端按本地编号继续查询。提交时中断的任务保留为 unknown，不自动重发。共享协议插件支持转发取消，其他任务默认只在本地取消。历史 tasks.db 中的 v1_tasks 只读，旧子密钥沿用原表。旧版 v1-tasks.db 由用户从「任务与作品」明确选择，只读查询任务摘要和详情。generated_assets 按任务编号和资源编号双重核对。旧库不加入公共 HTTP 路由，也不加载旧账号或密钥。设置备份只包含插件清单、路由组和偏好。

MCP 入口 desktop/mcp.mjs 通过本机子密钥访问 HTTP 网关。工具声明见 [能力清单](inventory.md)。自动化测试只验证工具发现和部分调用，不代表付费或真实账号端到端验收。

## 本机只读契约 v1

带本机 Bearer 子密钥访问 GET /v1/models 或 GET /api/v1-gateway/capabilities。两者的模型对象保留 id 和 category，并包含以下字段。当前产品没有经核验的费用上限或实时配额，因此默认返回未知。这里只读目录，不调用生成或算力分配。共享插件执行前的逐次报价不作为目录价格。

```json
{
  "billing": {"costType":"unknown","worstCaseCents":null,"currency":null,"source":null,"asOf":null},
  "quota": {"remaining":null,"unit":null,"source":null,"asOf":null}
}
```

null 表示未知，不可作为零、免费、无限额或自动付费依据。积分归入独立单位的配额，不换算成现金。分组不继承候选的费用承诺。capabilities.taskContract.version 为 1。

- POST /v1/images/tasks、/v1/videos、/v1/audio/tasks 支持可选 Idempotency-Key，最长 256 字符。其他生成端点不提供此保证。键按子密钥隔离，在同一子密钥下跨这三个端点唯一。随本地任务记录保留，无独立过期时间。数据库被移除或更换后不保证去重。
- 同一键、同一端点和原始 JSON 请求体返回 HTTP 200 和同一任务的当前状态。对象键顺序不影响比较，数组顺序、模型名与参数值参与比较。并发请求可能看到 submitting。不同请求返回 409，超长键返回 400。新记录先查重再路由，升级前旧摘要仍需原路由可解析。unknown 不自动重发，换键可能产生第二次计费。
- POST /v1/tasks/{id}/cancel 仅允许同一调用方取消 queued、running、processing。其他客户端或不存在的任务返回 404，终态或重复取消返回 409。成功返回 ok 和 cancel_scope。local 只停止本地跟踪，plugin 表示插件确认收到取消。两者均不保证上游停止或退费。
- GET /api/v1-gateway/analytics?days=30 只统计当前子密钥，支持 1 至 365 天。成功率分母仅计成功和失败，缺少样本返回 null。旧版作品库仅在桌面单独查看。

### 提交途中取消与按键核对

提交前用原 Bearer 读取 GET /api/v1-gateway/capabilities，将 `taskContract.idempotency.scopeId` 与原 Idempotency-Key、原提交路径 endpoint 一起持久化。scopeId 是每库每调用方的不透明标识，正常重启保持不变。预检和提交也应携带 `scopeHeader` 指定的 X-Prism-Scope，避免换库后提交。旧版提交仍允许省略此头，但没有原范围证据的旧记录不能自动核销。

分别检查 `taskContract.idempotency` 下 lookup、cancel、cancelTask 的 method、path。三个接口均要求原 Bearer、X-Prism-Scope、Idempotency-Key 和 endpoint，仅覆盖上述三个异步端点。不要在 URL 中传密钥、范围或幂等键。缺范围返回 428 SCOPE_REQUIRED，范围不符返回 409 SCOPE_MISMATCH。以下示例用 S 代指原 scopeId。

- `GET /v1/idempotency/lookup?endpoint=%2Fv1%2Fvideos` 仅查本地记录，不轮询上游、不占用键。未观察到任务时返回 HTTP 200 和 `{"scopeId":"S","idempotencyKey":"demo","endpoint":"/v1/videos","status":"unknown","sealed":false}`。原请求仍可能在途。
- `POST /v1/idempotency/cancel?endpoint=%2Fv1%2Fvideos` 可发空对象。尚未建单时原子封存，重复取消或查询均返回 `{"scopeId":"S","idempotencyKey":"demo","endpoint":"/v1/videos","status":"rejected","sealed":true}`。此后同键迟到提交返回 409 CANCELLED_BEFORE_DISPATCH。
- 已建单时两接口均返回 `{"scopeId":"S","idempotencyKey":"demo","endpoint":"/v1/videos","status":"accepted","sealed":false,"taskId":"任务编号"}`。仅表明 Gate 已建单。端点冲突返回 409 ENDPOINT_CONFLICT。
- `POST /v1/idempotency/tasks/{id}/cancel?endpoint=%2Fv1%2Fvideos` 发空对象。在同一写事务核对调用方、范围、端点、键、任务编号和可取消状态。绑定不符返回 409 TASK_BINDING_MISMATCH，状态不可取消返回 409 TASK_NOT_CANCELLABLE。成功回显 scopeId、idempotencyKey、endpoint、taskId、ok:true 和 cancel_scope。禁止自动降级到普通按编号取消。取消已建任务不证明未派发或可退款。

客户端先持久化取消意图，重启禁止自动重提、换键或重新报价。只有原范围连续可信且 HTTP 200 回显范围、键和端点匹配，status 为 rejected 且 sealed:true，才可据此释放预留。旧记录缺范围、校验失败或连续性不明时保持 unknown，禁止补填新范围。清理任务后原键提交返回 409 TASK_ARCHIVED。

每次新建键占用记录时，同时推进 tasks.db 与 tasks-continuity.db 的随机检查点。启动时若路径、文件身份或检查点不匹配，会重新分配范围。两个文件连同原路径和文件身份一起回滚（例如整机快照）无法仅靠本地数据识别。恢复或克隆时首次启动设置 `PRISMGATE_RESET_SCOPE=1` 强制轮换，后续启动移除此变量。轮换只适用于新操作，旧操作需人工核对。无法排除整机回滚的环境应关闭自动核销。

### 隔离回环联调

只给由测试启动器控制的本地模拟服务使用。设置独立临时 PRISMGATE_NEXT_HOME，并在启动 Gate 子进程时传入 PRISMGATE_LOOPBACK_QUOTE。每次重启都需提供。以下是启动器配置示例，其中 declaration 必须来自操作者独立核验的测试夹具常量，禁止从模型发现、第三方清单或请求体自动复制。

```js
import { createHash } from 'node:crypto';
const env = {
  PRISMGATE_NEXT_HOME: gateHome,
  PRISMGATE_LOOPBACK_QUOTE: JSON.stringify({
    pluginId, modelId, category: 'image', baseUrl: upstream.baseUrl,
    apiKeySha256: createHash('sha256').update(upstreamTestKey).digest('hex'),
    expiresAt: Date.now() + 600_000,
    billing: declaration.billing, quota: declaration.quota,
  }),
};
```

仅允许 openai-http，精确匹配 http://127.0.0.1:端口/v1、插件 ID、未加前缀的模型 ID、类型和上游测试账号指纹。expiresAt 是毫秒时间戳，最多向前 15 分钟。费用必须是 free、0、USD。剩余额度必须为非负安全整数，单位为 images 或 videos。billing 和 quota 均需携带与测试夹具一致的 source 和 asOf。原样保留测试数据的时间，禁止当成真实订阅余额。未配置、声明不符、过期及分组模型仍为未知。该配置仅用于目录联调，不能证明任意本地转发服务免费，也不会限制上游扣费。

### Canvas 绑定报价 v1

GET /api/v1-gateway/route-preview 默认展示路由。声明 taskContract.quoteDiagnostics 时可用原子密钥请求 GET /api/v1-gateway/route-preview?diagnostics=1&model=flow%2Fnano-banana-2.1。此模式只检查内置产品本地登记和模型缓存，无上游请求。accountEnabled 与 modelCached 不能证明登录有效。HTTP 200 且 code 为 UNKNOWN_COST_BLOCKED 时，查看 missing 和 nextSteps，禁止提交。

内置渠道的 quoteSupported=false、bindingReason=CHANNEL_QUOTE_UNSUPPORTED 表示渠道不支持绑定报价，客户端应优先显示渠道限制，不引导重复登录。accountState 单独区分 not_configured（未添加）、disabled（全部停用）和 enabled（有启用记录，未验证登录有效性）。modelCacheMatch 为 none、single 或 multiple，只描述启用账号的本地模型缓存。即使只有一次命中，也不能确定实际派发账号。accountBound=false 只表示没有绑定报价，不能据此推断未登录。

绑定报价使用同路径 POST，能力标识见 capabilities.taskContract.quote。目前只为上述受控回环夹具签发，真实渠道没有可信上限时拒绝。客户端必须检查能力标识，预检失败不得降级为普通请求。

1. 为每个用户操作生成一个稳定的 Idempotency-Key，例如 pgq1. 加 UUID。后缀允许 1 至 251 个字母、数字、下划线或短横线。预检和提交均用同一 Gate Bearer 子密钥、同一幂等键。
2. POST /api/v1-gateway/route-preview，Content-Type 为 application/json。请求示例中的模型 ID 应替换为目录中的具体模型，不能用分组或 auto。仅接受单张或单段。

    {"endpoint":"/v1/images/tasks","body":{"model":"local-photo/picture","prompt":"示例","n":1}}

3. 200 返回 quoteToken、expiresAt（毫秒时间戳）、id、category、billing 和 quota。协议上限为 60 秒，Gate 实际签发最多 59 秒，为两端读钟偏差预留 1 秒。费用声明更早到期时沿用其期限。凭证仅存于当前 Gate 进程内，禁止记录或转发给上游。
4. POST /v1/images/tasks 或 /v1/videos，增加 X-Prism-Quote 请求头，值为 quoteToken。请求体只发送预检中的 body，对象属性顺序可变。校验调用方、账号、会话修订、地址、模型、费用证据、端点和全部参数。禁用重启账号、改密钥、变更额度或换账号均不能使用原报价。拒绝时不切换模型或账号。
5. 重试时保持原来的子密钥、请求体和幂等键。已经入库的相同操作返回任务当前状态，即使报价已失效也只读重放。未提交的报价随进程重启失效，可持原键重新预检。结果不确定时禁止自动换键。普通无前缀请求仍为兼容接口，不提供此保护。

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | INVALID_QUOTE_REQUEST | 键格式、模型或端点不支持 |
| 403 | UNKNOWN_COST_BLOCKED | 没有可核实的零费用证据或额度不足 |
| 403 | QUOTE_INVALID | 缺少凭证、调用方或键不匹配、凭证已清理 |
| 409 | QUOTE_MISMATCH | 提交参数或端点与未使用的报价不符 |
| 409 | QUOTE_STALE | 凭证过期或绑定的执行条件变化 |
| 429 | QUOTE_LIMIT | 活跃报价达到上限 |

示例拒绝响应为 {"code":"UNKNOWN_COST_BLOCKED","error":"UNKNOWN_COST_BLOCKED"}。已入库任务若使用同一键提交不同请求，沿用原有 HTTP 409 幂等冲突响应。

## 多账号池轮转、分模态冷却与通用故障转移协议

PrismGate 宿主严格遵循 **「协议驱动、零厂商硬编码」** 原则：所有厂商特有的限流、配额耗尽、余额不足、人机验证或异步任务已受理识别逻辑均由 **Provider 插件内部消化并翻译为标准协议信号**；宿主调度器（`packages/gateway/src/executor.ts` 与 `scheduler.ts`）仅根据标准信号执行通用选号、冷却与切号，保证所有插件 100% 可插拔。

### 1. 标准故障转移协议契约（`@prismgate/plugin-sdk`）

插件可使用 SDK 内置辅助函数 `failoverError(options)` 构造标准返回值，并在单测中使用 `@prismgate/plugin-sdk/testing` 的 `assertFailoverContract()` 做契约校验：

| 字段 | 类型 / 取值 | 宿主调度行为 |
| --- | --- | --- |
| `status` | `429` / `401` / `403` / `5xx` | `429` 触发冷却与切号；`401` 标记登录失效；`403` 标记无模型权限或 `verification` 熔断 |
| `retryable` | `true` / `false` | 仅当 `true` 时宿主才安全切换至账号池中的下一个可用账号重放请求；**已受理的异步视频/算力任务必须返回 `false`（或 `SUBMISSION_UNKNOWN`），严禁盲目重放防重复扣费** |
| `cooldownScope` | `'model'` \| `'account'` | `'model'`：仅冷却当前 `(accountId, modelId)`（例如 A 账号生图周额度用完，只冷却 A 的生图模型，A 的对话模型继续正常调度）；`'account'`：整号进入冷却期（例如周总配额耗尽、钱包余额低于安全水位） |
| `retryAfterMs` | `number`（毫秒） | 由插件根据上游 `Retry-After` 头或错误文本解析冷却时长，宿主到期自动解冻恢复参与轮转 |

### 2. 选号排序与热切换机制
- 每次请求（含 `/v1/*` 网关调用与桌面端 `testModel` 试运行）均通过 `rankAccounts` 按 **「可用状态 → 订阅档位 → 剩余额度 → 空闲状态 → LRU」** 排序生成候选 `accountIds`。
- 若首个候选账号返回 `retryable: true` 的 `429`，宿主立即按 `cooldownScope` + `retryAfterMs` 写入冷却表，并在同一次请求生命周期内无感切换至下一个候选账号；已受理的异步轮询任务（如视频生成）全程绑定原受理账号，绝不跨号查询。

### 3. Provider 插件覆盖矩阵与验证状态

| Provider 插件 | 当前版本 | 协议覆盖 | 冷却粒度策略 | 验证状态 |
| --- | --- | :---: | --- | --- |
| **Grok Web** | `v1.1.1` | 完整 | Imagine 生图/生视频限流 → `model`（5m）；对话限流 → `model`（60s） | 契约单测 + **真机双账号无感切号实测通过** |
| **Grok Build** | `v1.3.1` | 完整 | 周额度耗尽 → `account`；单模型 429 → `model`；已受理视频保护不重放 | 契约单测 + 宿主集成测试通过 |
| **AI Studio** | `v1.0.2` | 完整 | 429/RPM 限流 → `model`；登录/风控 → 摘除切号 | 契约单测通过（模拟上游） |
| **Gemini** | `v1.0.2` | 完整 | 网页限流/配额耗尽 → `model`；会话失效 → 摘除切号 | 契约单测通过（模拟上游） |
| **Flow** | `v1.0.3` | 完整 | 积分不足/429 → `account` / `model`；已提交操作保护不重放 | 契约单测通过（模拟上游） |
| **Flow Music** | `v1.0.3` | 完整 | 429/限流 → `model`；已提交任务保护不重放 | 契约单测通过（模拟上游） |
| **Vids** | `v1.0.2` | 完整 | 4 模态配额耗尽/429 → `model` | 契约单测通过（模拟上游） |
| **Muse** | `v1.0.6` | 完整 | 周用量/限流提示 → `model` / `account`；已受理视频保护不重放 | 契约单测通过（模拟上游） |
| **Colab** | `v1.0.5` | 完整 | 分配阶段 429/503 → `account`；已受理计算任务不重放 | 契约单测通过（模拟上游） |
| **AutoDL（社区）** | `v2.2.0` | 完整 | 余额低于 `minBalance`（5m）/ 售罄（2m）/ 429（1m）→ `account`；已提交推理不重放 | 契约单测通过（模拟上游） |

## 迁移边界

| 现有产品 | 可验证的迁移路径 | 尚未满足的条件 |
| --- | --- | --- |
| Gemini、AI Studio | 两者可网页登录，仅 AI Studio 提供 [Google OpenAI 兼容接口](https://ai.google.dev/gemini-api/docs/openai)可接 API Key | Web 登录、会话隔离和原订阅权益需单独验收 |
| Flow、Vids | [Google 视频 API](https://ai.google.dev/gemini-api/docs/video)可用于评估视频生成 | Flow 已用模拟网页响应验证操作编号、提交和重启查询。两者均需真实授权验收 |
| FlowMusic | [Lyria](https://ai.google.dev/gemini-api/docs/music-generation)可用于评估音乐生成 | 验证模型、配额、音频返回与授权差异 |
| Grok | [视频 API](https://docs.x.ai/developers/model-capabilities/video/generation)提供调研入口 | 分别验证 Web、Build 授权和任务状态，不自动启用付费渠道 |
| Muse | 保留图像、视频、文本作为验收项 | 暂未确认等价的公开接口，不能承诺网页登录迁移 |
| Colab | 账号权益、13 项配方与算力预检，见上方 Colab 算力插件 | 已恢复网页打开和定位本地文件，仍需连接远端算力与会话，不能保证 A100 分配 |


旧 Python/Go 网关源码、core、driver.py 与 runtime 已从主工作区移除（保留在 Git 历史中可追溯）。新桌面、开发与发布链路完全基于 Node 24 运行。Colab 的 Notebook 是由用户在远端环境运行的示例，不由本机后台执行。