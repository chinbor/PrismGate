# PrismGate AI Agent 协作规范

本文件是面向所有主流 AI Agent（Codex、Claude Code、Gemini、Cursor、GitHub Copilot 等）的唯一事实源。开始修改前请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

---

## 1. 启动与上下文检查

1. 在仓库根目录执行 `git status -sb`，确认当前分支与未提交改动；严禁整文件回滚、清理他人未提交改动或直接推送 `main`。
2. 仓库结构与职责见 [docs/architecture.md](docs/architecture.md)，服务/模型/MCP 工具精确清单以 [docs/inventory.md](docs/inventory.md) 和源码为准。
3. 本仓库为独立开源项目，不要假设本机存在其他相邻项目仓库。

---

## 2. 架构与代码红线

- **保持宿主零产品耦合**：具体产品逻辑（账号驱动、状态探测、模型元信息、运维指引）必须写在对应 `plugins/<id>/driver.py` 或 `plugins/_shared/` 中，禁止在 `desktop/worker.py` 或 `desktop/src/index.tsx` 中重新引入按产品名硬编码的分支。
- **严格区分内外插件安全边界**：仅内置插件允许使用 `entry`；外部市场安装插件（npm / GitHub / 本地目录）禁止执行包内任意脚本，只允许声明式裁剪或 `openai-http` 运行时。
- **仅监听本机回环**：所有本地服务与子网关仅绑定 `127.0.0.1`，禁止暴露局域网/公网监听；本机 HTTP 调用使用直连（跳过系统代理）。
- **热路径禁阻塞 IO**：`status()` 及快速状态探针只读内存缓存或轻量本地状态，禁止在热路径发起同步外部网络探测或启动浏览器。
- **凭据最小暴露与脱敏**：任何返回给前端、日志、测试夹具、截图、提交记录的数据都严禁包含真实密钥、Cookie、Token、邮箱或密码。Gitleaks 豁免仅允许在 `.gitleaks.toml` 按具体 `commits + paths + regexes` 精准配置。
- **资源与测试隔离**：SQLite 连接显式 `close()`；测试必须使用临时目录、临时端口和假凭据，严禁改写用户真实 `data/`、账号或开机自启项。
- **Windows / 跨平台兼容**：面向终端输出中文的 CLI 脚本调用 `sys.stdout.reconfigure(encoding="utf-8", errors="replace")`；路径比对统一 `.resolve()`；Playwright 异步断言使用 `waitFor` / `wait_for_function`。
- **Grok 渠道约束**：Grok 独立于 Google 账号池，默认仅开放 Web / Build，Console、实时语音与独立音乐未经验收不得加入自动路由。

---

## 3. 模块定位速查表

| 改动目标 | 核心文件 | 配套测试 |
| :--- | :--- | :--- |
| 内置产品插件与驱动协议 | `plugins/_shared/protocol.py`、`plugins/<id>/driver.py`、`plugins/<id>/prism-plugin.json` | `tests/unit/test_product_worker.py` |
| 插件宿主执行器 | `desktop/worker.py` | `tests/unit/test_product_worker.py` |
| 独立后台、路由组与外部 HTTP 插件 | `desktop/src/service.ts`、`desktop/src/routes.ts`、`desktop/src/packages.ts` | `desktop/test.mjs` |
| Electron 桌面、托盘与前端 UI | `desktop/src/main.ts`、`desktop/src/tray.ts`、`desktop/src/index.tsx`、`desktop/src/components.tsx` | `desktop/test.mjs` |
| `/v1` 任务引擎、鉴权、资产与路由 | `core/v1_gateway.py`、`core/task_queue.py`、`core/api_keys.py`、`core/asset_store.py` | `tests/unit/test_v1_gateway.py`、`tests/unit/test_task_queue.py` |
| Colab 开源算力与 A100 Notebook | `plugins/colab/driver.py`、`core/colab_client.py`、`core/colab_studio.py`、`notebooks/MiniMax_H3_A100.ipynb` | `tests/unit/test_colab_studio.py` |
| MCP Server 工具（11 个） | `mcp_server.py`、`docs/inventory.md`（脚本生成） | `tests/unit/test_mcp_server.py`、`tests/unit/test_inventory.py` |
| Windows 便携版打包与 CI/CD | `desktop/stage.mjs`、`scripts/windows_portable_bundle.py`、`.github/workflows/` | `tests/unit/test_windows_portable_bundle.py`、`desktop/portable-test.mjs` |

---

## 4. 交付与验收标准

1. **离线能力清单同步**：改动网关配置、`auto/*`、`colab/*` 或 MCP 工具后，必须运行 `python scripts/generate_inventory.py` 刷新 `docs/inventory.md`。
2. **必跑验证命令**：
   - Python 全检：`python scripts/check.py`（涉及端到端时加 `--e2e`）
   - 桌面与插件 E2E：`npm test --prefix desktop`
   - 便携版打包变动时：执行 `scripts/windows_portable_bundle.py check-stage` / `pack-zip` 并运行 `node desktop/portable-test.mjs <解压目录>`。
3. **本机服务重启规范**：重启前确认无进行中任务；仅按端口/路径终止本仓实例，不误杀其他进程；桌面启动统一使用 `scripts/启动管理器.ps1`。
4. **交付汇报**：明确列出变更摘要、实际执行的验证命令与通过数、以及任何未运行项或剩余风险。
