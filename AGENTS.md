# PrismGate AI Agent 协作规范

本文件是面向所有主流 AI Agent（Codex、Claude Code、Gemini、Cursor、GitHub Copilot 等）的唯一事实源。开始修改前请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

---

## 1. 启动与上下文检查

先看 [产品原则](PRODUCT.md)、[架构边界](ARCHITECTURE-PRINCIPLES.md) 与 [当前计划](ROADMAP.md)。按 [验收标准](ACCEPTANCE.md) 区分测试层级，证据索引见 [验证记录](VERIFICATION.md)。

- 开工时写明本轮目标、允许变更的文件、预算与停止条件。用户的最新授权优先。计划中尚未授权的事项不自动执行。
- 验收只验证目标。发现问题先保存脱敏证据并登记，只有获得相应修复或优化授权后才进入实现。不要替用户改产品定位、架构原则或放宽验收阈值。
- 分工时指定文件归属。汇总时只报告完成项、阻塞项、费用和待决策项。不同版本、模拟结果和真实产物分开统计。

1. 在仓库根目录执行 `git status -sb`，确认当前分支与未提交改动；严禁整文件回滚、清理他人未提交改动或直接推送 `main`。
2. 仓库结构与职责见 [docs/architecture.md](docs/architecture.md)，服务/模型/MCP 工具精确清单以 [docs/inventory.md](docs/inventory.md) 和源码为准。
3. 本仓库为独立开源项目，不要假设本机存在其他相邻项目仓库。

---

## 2. 架构与代码红线

- **保持宿主与产品插件零耦合**：仓库内 `plugins/` 仅保留 9 个 `core-*` 核心模块。产品插件由市场安装，不再把官方产品插件放进主仓。禁止在 `packages/gateway/src/`、`desktop/src/` 或 SDK 中按产品名硬编码分支。零耦合门禁见 `tests/unit/zero-coupling-guard.test.mjs`。
- **严格区分插件安全边界**：声明式 HTTP 提供方、主题和静态面板只解析清单，不执行包内脚本。代码提供方、动态面板和中间件在独立 Node 子进程运行。进程隔离不等于安全沙箱，仅运行可信代码。未声明权限的外部代码提供方会以完整本机权限运行。
- **仅监听本机回环**：所有本地服务仅绑定 `127.0.0.1`，禁止暴露局域网/公网监听；本机 HTTP 调用使用直连（跳过系统代理）。HTTP 插件远端地址必须使用 HTTPS，仅本机回环可用 HTTP。
- **热路径禁阻塞 IO**：`status()` 及快速状态探针只读内存缓存或轻量本地状态，禁止在热路径发起同步外部网络探测或启动浏览器。
- **凭据最小暴露与脱敏**：任何返回给前端、日志、测试夹具、截图、提交记录的数据都严禁包含真实密钥、Cookie、Token、邮箱或密码。Gitleaks 豁免仅允许在 `.gitleaks.toml` 按具体 `commits + paths + regexes` 精准配置。
- **资源与测试隔离**：SQLite 连接显式 `close()`；测试必须使用临时目录、临时端口和假凭据，严禁改写用户真实数据目录、账号或开机自启项。可用 `PRISMGATE_NEXT_HOME` 和 `PRISMGATE_API_PORT=0` 隔离测试实例。
- **Windows / 跨平台兼容**：面向终端输出中文的 CLI 脚本调用 `sys.stdout.reconfigure(encoding="utf-8", errors="replace")`；路径比对统一 `.resolve()`；Playwright 异步断言使用 `waitFor` / `wait_for_function`。
- **Grok 渠道约束**：Grok 独立于 Google 账号池，默认仅开放 Web / Build，Console、实时语音与独立音乐未经验收不得加入自动路由。

---

## 3. Node 开发与验收

- 代码插件入口消费宿主注入的 provider 工厂。账号的本地存储按插件隔离。声明式包仅解析清单。不得调用旧运行时或从网页导出登录凭据。
- 路由、任务、资产、密钥见 `packages/gateway/src/routes.ts` 和 `packages/gateway/src/executor.ts`。修改后至少运行 `npm run test:unit`；完整验收运行 `npm test`。
- 修改 MCP 工具或能力清单来源后，运行 `node scripts/generate-inventory.mjs`，检查 `docs/inventory.md`。CI 使用 `--check`。
- 打包时运行 `node desktop/stage.mjs <空目录>`。便携包测试运行 `node tests/e2e/portable.test.mjs <成品目录>`。不要将工作目录、账号文件、旧二进制或运行中产生的数据带入发布包。
- 重启前确认没有进行中的任务。仅按端口和路径终止本仓实例。开发启动前先 `npm run build`。联调时把 `PRISMGATE_NEXT_HOME` 和 Electron `--user-data-dir` 指到临时目录，并设置 `PRISMGATE_API_PORT=0`。
- 交付注明真实服务、模拟服务和未验证能力的区别。没有完成等价验证之前，保留原始数据与迁移参考。
