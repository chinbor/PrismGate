# 变更日志（Changelog）

本文件记录 `PrismGate` 的主要版本演进。应用会按版本标题截取更新说明，标题需包含可解析的版本号。

## v3.0.0-beta.1 — 2027-01-02

3.0 把产品改成 Node 桌面网关。旧 Python 便携版（1.x / 2.x）不能自动升级到本版本，需要全新安装。

### 新增

- Windows 桌面工作台：插件市场、多账号、路由策略、任务与作品、演练场、用量统计、API 接入和 MCP。
- OpenAI 兼容本机接口，默认 `http://127.0.0.1:18998/v1`，使用可撤销的 `pgk-` 子密钥。
- 官方插件签名索引、社区插件发现，以及本地目录、压缩包和 GitHub 链接安装。
- 命令面板（`Ctrl+K` / `⌘K`）、声明式主题和面板，以及插件命令与视图贡献点。
- 异步任务写入本地库，并保存检查点，便于重启后按原任务编号继续查询。
- 异步接口支持 `Idempotency-Key`，降低重复提交风险。
- 内置 9 个可开关核心模块，以及工作区预设。

### 修复

- 更新过程在后台未明确答复停止时中止，避免强行结束仍在运行的后台。
- 更新脚本改用系统解压，减少对当前 PowerShell 模块环境的依赖。
- 热更新和热重载会先排空在途请求，避免直接打断超过短时的调用。
- 凭据脱敏覆盖诊断日志和错误响应中的常见密钥、令牌和邮箱。

### 行为变化

- 运行时改为 Node.js 24 与 Electron。便携包内含运行时，不再捆绑旧版 Python 网关。
- 产品能力改为安装插件后提供。本仓库源码树不再附带各产品插件副本。
- 网关默认端口为 `18998`。MCP 使用 `PRISMGATE_*` 环境变量，并继续识别部分旧 `GM_*` 名称。
- 关闭路由策略模块后，`group/*` 不可用，直连模型仍可用。

### 已知限制

- 不能从旧 Python 版（2.x）自动升级，需要全新安装。旧作品库只能只读打开。
- 更新前请等待异步任务完成。部分插件的在途任务只保存在内存，更新会丢失。
- 本地生成的图片和视频不会因为达到容量上限而自动清理。
- HTTP 插件地址必须是 HTTPS，仅本机回环可用 HTTP。
- 插件真流式输出和后台自动续询尚未支持。
- 便携包目前只有 Windows。
- 本版本是 Beta，接口和行为仍可能调整。

## 历史归档（旧架构）

以下 1.x 与 2.x 条目属于旧 Python 便携版架构，与当前 3.0 不兼容。仓库有 `v2.3.0` 标签，但没有发布对应的 GitHub Release，本文件此前也未收录该版本说明。下列历史条目保持原记录，不改写当时的事实。

## v2.2.2 — 2026-12-24

### 文档
- 补全 Grok2API 接入说明：中英文 README 的上手步骤、Agent 指南和架构索引对齐 7 个网关与 11 个 MCP 工具。

## v2.2.1 — 2026-12-24

### 修复与可靠性
- 修正 Grok 发布包验收：账号列表附带渠道状态后，空账号安装仍能通过打包检查。

## v2.2.0 — 2026-12-24

### 新功能
- **Grok2API 随包接入**：新增第七个网关，覆盖 Grok Web / Build 的对话、生图、改图和视频；Windows 发布包会构建并封装固定版本的 Grok2API。
- **Grok 多账号托管**：与 Google 账号面板并列。每个账号一份独立浏览器环境，一次登录同时接入 Web 和 Build，失效后按账号自动续登。
- **每日巡检纳入 Grok2API**：Daily Radar 跟踪 `chenyme/grok2api`，并与本仓 Issues、PR 一起汇总到巡检看板。

### 修复与可靠性
- 修复 Grok 网页登录完成后浏览器被后台巡检关闭的问题。
- 账号卡片显示完整邮箱、Web / Build 分项额度和刷新入口。
- FlowMusic 自动续登改为优先走协议刷新，避免长时间挂机后会话过期。

## v2.1.0 — 2026-12-24

### 新功能
- **平台闭环与控制台运维**：大文件 `data:` 媒体自动落盘至 `data/assets/` 并提供读取端点；子 API Key 自动绑定 `client_id` 队列分组；重启后自动从 SQLite 预热近 7 天动态模型指标；MCP Server 升级至 `1.2.0`（11 个工具）；控制台新增折叠式运维工具栏（路由预检 / 30 天统计 / 子 API Key / 脱敏诊断包）。
- **多 API Key 与 OpenAPI 3.0.3**：新增哈希存储的子 API Key 轻管理与 `/openapi.json` 规范端点。
- **统计分析、资产索引与诊断包**：新增真实任务统计（`/api/v1-gateway/analytics`）、本地资产轻索引（`/api/v1-gateway/assets`）与一键脱敏诊断包（`/api/v1-gateway/diagnostics`）。
- **模型能力档案与智能路由 2.0**：支持 `balanced / free / fast / quality / stable / cost` 6 种路由策略与中文决策说明（`/api/v1-gateway/capabilities`、`/api/v1-gateway/route-preview`）。
- **上游同步与巡检**：同步 `Muse2API v1.6.20`、`Flow2API` 与 `AIStudio2API` 并加固 HTTP 400 内容策略免熔断；每日巡检统一使用冷门云端 cron（UTC `23:17`）。

### 修复与可靠性
- **账号会员等级与配额精准度**：修复 `Vids2API` `session_error` 被误报为在线的问题；按单模型精确计算 `available_accounts`（接入 `AIStudio2API` `callable_models`、`Gemini2API` `models`、`Flow2API` 等级规则、`Vids2API` 分模态配额、`Muse2API` 在线数）。
- **重启续登加固**：允许 `AIStudio2API / Gemini2API` 自动急救使用独立 Chrome Profile 兜底；修复仅定向急救 `Vids2API` 时缺 Profile / 采集异常被吞掉的问题；统一三端（`:18991 / :18992 / :18993`）管理员 Token 401 静默重登重试；保留 `Vids2API` 非会话 Cookie 过期时间；开机代理未就绪时暂缓自动续登以防误触发退避冷却。
- **热路径与跨环境兼容**：优化 `/api/status` 回调链不再同步探测网关（`list_emails()`）；修复队列零耗时返回 `None` 的问题；修复英文 Windows `cp1252` 编码输出、8.3 短路径比较与 UI E2E 等待竞态。

### 工程化与重构
- 完成取消/超时/幂等、有界公平队列调度、标准目录结构与安全数据迁移备份。
- 补齐主流 AI Agent 规则入口（`AGENTS.md` 唯一主规范 + `CLAUDE.md` / `GEMINI.md` 等）并同步项目架构、维护与队列存储文档。
- 完善 CI/CD（并发控制、核心与 Playwright Edge UI E2E、`.gitleaks.toml` 精准豁免）、Issue/PR 模板、`.github/release.yml`、`dependabot.yml` 与 `CODE_OF_CONDUCT.md`，远端 CI 与 Windows 打包流程双绿验证通过。

## v2.0.0 — 2026-12-23

- 品牌重塑为 **PrismGate（棱镜网关）**，更新 Logo/ICO 与中英文 README。
- 落地双主题 Design System（Obsidian Prism 暗色 / Crystal Daylight 浅色）与 3 层极简桌面端重构。
- 接入 Colab 算力台增强与多模态模型兼容修复，放宽 `Flow2API` pydantic 约束兼容打包。

## v1.0.1 — 2026-12-22

- 新增 UI 代理配置与自动检测，Windows 便携包精简约 43MB，核心模块进一步拆分解耦。

## v1.0.0 — 2026-12-22

- 首个 All-in-One Windows 便携版发布（内嵌 Python 3.12 运行时）。
