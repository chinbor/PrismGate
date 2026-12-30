# PrismGate AI Agent 协作规范

本文件是面向所有主流 AI Agent（Codex、Claude Code、Gemini、Cursor、GitHub Copilot 等）的唯一事实源。开始修改前请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

---

## 1. 启动与上下文检查

1. 在仓库根目录执行 `git status -sb`，确认当前分支与未提交改动；严禁整文件回滚、清理他人未提交改动或直接推送 `main`。
2. 仓库结构与职责见 [docs/architecture.md](docs/architecture.md)，服务/模型/MCP 工具精确清单以 [docs/inventory.md](docs/inventory.md) 和源码为准。
3. 本仓库为独立开源项目，不要假设本机存在其他相邻项目仓库。

---

## 2. 架构与代码红线

- **保持纯 Node 插件包与宿主零耦合**：所有产品统一收口在 `plugins/<id>/`（标准 Node ESM npm 包，`index.mjs` 和清单），不再存在顶层 `gateways/` 目录；禁止在 `desktop/src/service.ts` 或 `desktop/src/index.tsx` 中重新引入按产品名硬编码的分支。
- **严格区分内外插件安全边界**：仅内置插件允许使用 `entry`；外部市场安装插件（npm / GitHub / 本地目录）禁止执行包内任意脚本，只允许声明式裁剪或 `openai-http` 运行时。
- **仅监听本机回环**：所有本地服务仅绑定 `127.0.0.1`，禁止暴露局域网/公网监听；本机 HTTP 调用使用直连（跳过系统代理）。
- **热路径禁阻塞 IO**：`status()` 及快速状态探针只读内存缓存或轻量本地状态，禁止在热路径发起同步外部网络探测或启动浏览器。
- **凭据最小暴露与脱敏**：任何返回给前端、日志、测试夹具、截图、提交记录的数据都严禁包含真实密钥、Cookie、Token、邮箱或密码。Gitleaks 豁免仅允许在 `.gitleaks.toml` 按具体 `commits + paths + regexes` 精准配置。
- **资源与测试隔离**：SQLite 连接显式 `close()`；测试必须使用临时目录、临时端口和假凭据，严禁改写用户真实 `data/`、账号或开机自启项。
- **Windows / 跨平台兼容**：面向终端输出中文的 CLI 脚本调用 `sys.stdout.reconfigure(encoding="utf-8", errors="replace")`；路径比对统一 `.resolve()`；Playwright 异步断言使用 `waitFor` / `wait_for_function`。
- **Grok 渠道约束**：Grok 独立于 Google 账号池，默认仅开放 Web / Build，Console、实时语音与独立音乐未经验收不得加入自动路由。

---

## 3. Node 开发与验收

- 内置入口消费宿主注入的 provider 工厂。账号的本地存储按插件隔离。市场包仅解析清单。不得调用旧运行时或从网页导出登录凭据。
- 路由、任务、资产、密钥见 desktop/src/routes.ts 和 desktop/src/executor.ts。修改后运行 npm test --prefix desktop。生产模式的 native-test.mjs 使用假上游和临时 SQLite。
- 修改插件、模型或 MCP 工具后，运行 node scripts/generate-inventory.mjs，检查 docs/inventory.md。CI 使用 --check。
- 打包时运行 node desktop/stage.mjs <空目录>。解压成品到新目录后运行 node desktop/portable-test.mjs <解压目录>。不要将工作目录、账号文件、旧二进制或运行中产生的数据带入发布包。
- 重启前确认没有进行中的任务。仅按端口和路径终止本仓实例。开发启动使用 npm run dev --prefix desktop。
- 交付注明真实服务、模拟服务和未验证能力的区别。没有完成等价验证之前，保留原始数据与迁移参考。
