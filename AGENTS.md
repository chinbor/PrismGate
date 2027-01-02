# PrismGate AI Agent 协作规范

本文件是面向所有主流 AI Agent（Codex、Claude Code、Gemini、Cursor、GitHub Copilot 等）的唯一事实源。开始修改前请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

---

## 1. 启动与上下文检查

先看 [产品原则](PRODUCT.md)、[架构边界](ARCHITECTURE-PRINCIPLES.md) 与 [当前计划](ROADMAP.md)。按 [验收标准](ACCEPTANCE.md) 区分测试层级，证据索引见 [验证记录](VERIFICATION.md)。

### 低干预协作

1. 开工先核对已授权目标、排除项、可用渠道与预算、完成条件。沿用同一任务已确认的决定，缺少非关键偏好时选可逆方案并注明。用户只要求验收时仅留证。已要求修复并核验时，自动执行复现、写回归、最小修复、独立复核、重新构建和分仓提交，无需逐步确认。
2. 一人负责集成。并行按仓库和文件划分所有权，独立复核者只读，报告复现步骤和影响。构建、打包及同一真实任务的提交各由一个执行方负责。订阅不可用时改派已授权渠道，先核对上次执行结果。
3. 遇到状态未知、疑似重复扣费、意外权限或凭据暴露，暂停相关动作并通知负责人。其余互不依赖的工作继续。仅在需要新增费用、外部发布授权、不可逆操作、改变产品边界或用户独有凭据时请求缺失的决定。不要因换人或换会话重复询问。
4. 每一轮用 [验收标准](ACCEPTANCE.md) 记录基线和结果。交接时留下当前提交、产物摘要、未闭环项、下一项可执行动作与停止条件。真实任务编号仅留本机受控存储。中断后先查原任务，不能把“超时”当成“未提交”。
5. 发布前由集成者运行 `npm run release:check`，用对应提交在全新目录打包并验收解压件。只在用户已授权的发布范围内操作。不要降低验收标准、改写失败证据或用模拟通过代替真机。

1. 在仓库根目录执行 `git status -sb`，确认当前分支与未提交改动；严禁整文件回滚、清理他人未提交改动或直接推送 `main`。
2. 仓库结构与职责见 [docs/architecture.md](docs/architecture.md)，服务/模型/MCP 工具精确清单以 [docs/inventory.md](docs/inventory.md) 和源码为准。
3. 本仓库为独立开源项目，不要假设本机存在其他相邻项目仓库。

---

## 2. 架构与代码红线

- **保持宿主与产品插件零耦合**：仓库内 `plugins/` 仅保留 9 个 `core-*` 核心模块。产品插件由市场安装，不再把官方产品插件放进主仓。禁止在 `packages/gateway/src/`、`desktop/src/` 或 SDK 中按产品名硬编码分支。零耦合门禁见 `tests/unit/zero-coupling-guard.test.mjs`。
- **协议冻结与「3 次法则」（防渐进耦合）**：开发任意具体插件期间，宿主源码默认只读冻结；复杂业务流程一律使用已公开原语（`accountPrompt.extraFields` 6 种基础表单类型、`configSchema`、`metrics[]`/`quotas[]` 与动态面板 `panelQuery / panelAction`）在插件内解决，禁止为单一插件顺手给宿主补字段。确需扩展 `protocolVersion: 1` 时，必须单独立项并满足：① 至少 2–3 个不同品类插件共同需求（3 次法则）；② 用陌生虚构插件写正反回归测试；③ 严格向后兼容；④ 显式更新协议契约锁与领域词棘轮测试 `tests/unit/protocol-contract-lock.test.mjs` 及公开文档。
- **严格区分插件安全边界**：声明式 HTTP 提供方、主题和静态面板只解析清单，不执行包内脚本。代码提供方、动态面板和中间件在独立 Node 子进程运行。进程隔离不等于安全沙箱，仅运行可信代码。未声明权限的外部代码提供方会以完整本机权限运行。
- **仅监听本机回环**：所有本地服务仅绑定 `127.0.0.1`，禁止暴露局域网/公网监听；本机 HTTP 调用使用直连（跳过系统代理）。HTTP 插件远端地址必须使用 HTTPS，仅本机回环可用 HTTP。
- **热路径禁阻塞 IO**：`status()` 及快速状态探针只读内存缓存或轻量本地状态，禁止在热路径发起同步外部网络探测或启动浏览器。
- **凭据最小暴露与脱敏**：任何返回给前端、日志、测试夹具、截图、提交记录的数据都严禁包含真实密钥、Cookie、Token、邮箱或密码。Gitleaks 豁免仅允许在 `.gitleaks.toml` 按具体 `commits + paths + regexes` 精准配置。
- **资源与测试隔离**：SQLite 连接显式 `close()`；测试必须使用临时目录、临时端口和假凭据，严禁改写用户真实数据目录、账号或开机自启项。可用 `PRISMGATE_NEXT_HOME` 和 `PRISMGATE_API_PORT=0` 隔离测试实例。
- **跨平台兼容**。Node 脚本按 UTF-8 读写，路径用 `path.resolve()`，Playwright 异步断言使用 `waitFor` 或 `waitForFunction`。
- **渠道隔离**。不同提供方和授权方式的账号池独立。插件只为已确认的渠道和能力声明自动路由，不把缺少授权的订阅请求静默转到付费通道。各产品的专属规则在对应插件仓维护。

---

## 3. Node 开发与验收

- 代码插件入口消费宿主注入的 provider 工厂。账号的本地存储按插件隔离。声明式包仅解析清单。不得调用旧运行时或从网页导出登录凭据。
- 路由、任务、资产、密钥见 `packages/gateway/src/routes.ts` 和 `packages/gateway/src/executor.ts`。修改后至少运行 `npm run test:unit`；完整验收运行 `npm test`。
- 修改 MCP 工具或能力清单来源后，运行 `node scripts/generate-inventory.mjs`，检查 `docs/inventory.md`。CI 使用 `--check`。
- 打包时运行 `node desktop/stage.mjs <空目录>`。便携包测试运行 `node tests/e2e/portable.test.mjs <成品目录>`。不要将工作目录、账号文件、旧二进制或运行中产生的数据带入发布包。
- 重启前确认没有进行中的任务。仅按端口和路径终止本仓实例。开发启动前先 `npm run build`。联调时把 `PRISMGATE_NEXT_HOME` 和 Electron `--user-data-dir` 指到临时目录，并设置 `PRISMGATE_API_PORT=0`。
- 交付注明真实服务、模拟服务和未验证能力的区别。没有完成等价验证之前，保留原始数据与迁移参考。
