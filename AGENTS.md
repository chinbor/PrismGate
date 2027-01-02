# PrismGate AI Agent 协作规范

本文件是面向所有主流 AI Agent（Codex、Claude Code、Gemini、Cursor、GitHub Copilot 等）的唯一事实源。

---

## 1. 30 秒启动协议（按需加载，不盲读全仓）

每次新会话或切换模型，严格按以下顺序启动：

1. 执行 `git status -sb`，确认当前分支、HEAD 与未提交改动；严禁整文件回滚、清理他人未提交改动或直推 `main`。
2. 执行 `npm run agent:resume`（若本机 `/.cache/agent/current.json` 存在，以此恢复用户原话、任务信封、已拍板决定与阻塞项）。
3. 阅读一页现状 [docs/NOW.md](docs/NOW.md) 与本文件红线。
4. 按任务领域执行 `npm run context -- <领域>`（或改完后执行 `npm run context -- --changed`）按需加载相关文档、测试与审查项，无需开工通读全部历史文档。
5. 本仓库为独立开源项目，不要假设本机存在其他相邻项目仓库。

### 事实源优先级（冲突时高优先级覆盖低优先级）

1. **源码与测试**（`packages/plugin-sdk/validation.mjs`、`index.d.ts`、`packages/gateway/src/`、契约锁测试）
2. **机器生成物**（[docs/inventory.md](docs/inventory.md)、`scripts/context-map.json`）
3. **手写现行说明**（[ARCHITECTURE-PRINCIPLES.md](ARCHITECTURE-PRINCIPLES.md)、[docs/architecture.md](docs/architecture.md)、[docs/plugin-development.md](docs/plugin-development.md)、[docs/NOW.md](docs/NOW.md)）
4. **计划与历史证据**（[ROADMAP.md](ROADMAP.md)、[VERIFICATION.md](VERIFICATION.md) —— 仅作背景或验收档案，不得当成现行实现）

---

## 2. 低干预自治与唯一暂停闭集

开工后先在心里或本机检查点固化**任务信封**（`goal` / `mode: verify | fix | implement | docs | release-prep` / `scope` / `done_when` / `budget` / `assumptions`），默认一口气跑到可验收态，不在中途向用户询问可逆技术细节。

### 按模式定义默认终点

| `mode` | 默认自主执行链 | 禁止行为 |
| --- | --- | --- |
| `verify` | 隔离复现 → 留脱敏证据 → 结论（通过/失败/受阻/未测） | **严禁**擅自转入修复、调参或顺手改产品代码 |
| `fix` / `implement` | 复现/设计 → 写回归测试 → 最小实现 → `npm run context -- --changed` 对应测试 → 必要构建 → 更新上下文 | 严禁红灯交差或“只看代码不跑测试” |
| `docs` | 对齐事实源更新文档 → 跑对应 `--check` 门禁 | 严禁编造未验证的能力结论 |
| `release-prep` | 仅在已授权范围内跑 `npm run release:check` 与全新目录打包验收 | 严禁未经授权推送、打标签或发版 |

### 唯一允许暂停的 5 类情况（闭集，其余一律不停）

1. **新增未授权费用或预算未知**（含租用云算力、付费 API 调用）。
2. **不可逆操作或边界变更**：删除用户数据、直推/强推 `main`、对外发布、改变产品边界或扩展 `protocolVersion: 1` 公开协议。
3. **缺少用户独有凭据**、交互登录或系统授权弹窗。
4. **状态未知且存在安全/资金风险**：疑似重复扣费、静默丢任务、意外权限或凭据暴露（仅暂停受影响动作，其余互不依赖的工作继续；中断后先查原任务，不能把“超时”当成“未提交”）。
5. **用户目标根本矛盾**且不同解释会改变公开行为。

> 缺少非关键偏好时一律选**保守可逆默认值**并写入交付包 `assumptions`。禁止因命名风格、要不要写测试、要不要跑单测或换会话重问已确认决定而打断用户；仍有已授权动作可执行时，禁止以“要不要我继续？”收尾。

### 异步交付包（用户离开屏幕也能一次验收）

每次阶段结束固定按以下 6 项汇总（并视需要用 `npm run agent:state -- save` 更新本机检查点）：
- **结论**：可合并 / 候选 / 受阻 / 未完成
- **变更与产物**：分支、提交号或工作区摘要
- **验证证据**：实际跑过的命令、通过数、区分真实服务与模拟服务
- **假设与排除项**：采用的可逆默认、未测项、明确排除项
- **资源与清理**：实际费用与计费资源回收状态（离线开发记 `0 费用`）
- **待决定事项**：`无`，或集中列出命中暂停闭集的事项

---

## 3. 架构、协议与安全红线

- **保持宿主与产品插件零耦合**：仓库内 `plugins/` 仅保留 9 个 `core-*` 核心模块。产品插件由市场安装，不再把官方产品插件放进主仓。禁止在 `packages/gateway/src/`、`desktop/src/` 或 SDK 中按产品名硬编码分支。零耦合门禁见 `tests/unit/zero-coupling-guard.test.mjs`。
- **协议冻结与「3 次法则」（防渐进耦合）**：开发任意具体插件期间，宿主源码默认只读冻结；复杂业务流程一律使用已公开原语（`accountPrompt.extraFields` 6 种基础表单类型、`configSchema`、`metrics[]`/`quotas[]` 与动态面板 `panelQuery / panelAction`）在插件内解决，禁止为单一插件顺手给宿主补字段。若插件能力受限，插件侧仅允许输出结构化 `PROTOCOL_GAP.md` 缺口单并停止。确需扩展 `protocolVersion: 1` 时，必须单独立项并满足：① 至少 2–3 个不同品类插件共同需求（3 次法则）；② 用陌生虚构插件写正反回归测试；③ 严格向后兼容；④ 显式更新协议契约锁与领域词棘轮测试 `tests/unit/protocol-contract-lock.test.mjs` 及公开文档（`packages/plugin-sdk/CONTRACT.md`、`docs/plugin-development.md`）。
- **严格区分插件安全边界**：声明式 HTTP 提供方、主题和静态面板只解析清单，不执行包内脚本。代码提供方、动态面板和中间件在独立 Node 子进程运行。进程隔离不等于安全沙箱，仅运行可信代码。未声明权限的外部代码提供方会以完整本机权限运行。
- **仅监听本机回环**：所有本地服务仅绑定 `127.0.0.1`，禁止暴露局域网/公网监听；本机 HTTP 调用使用直连（跳过系统代理）。HTTP 插件远端地址必须使用 HTTPS，仅本机回环可用 HTTP。
- **热路径禁阻塞 IO**：`status()` 及快速状态探针只读内存缓存或轻量本地状态，禁止在热路径发起同步外部网络探测或启动浏览器。
- **凭据最小暴露与脱敏**：任何返回给前端、日志、测试夹具、截图、提交记录的数据都严禁包含真实密钥、Cookie、Token、邮箱或密码。Gitleaks 豁免仅允许在 `.gitleaks.toml` 按具体 `commits + paths + regexes` 精准配置。
- **资源与测试隔离**：SQLite 连接显式 `close()`；测试必须使用临时目录、临时端口和假凭据，严禁改写用户真实数据目录、账号或开机自启项。联调时用 `PRISMGATE_NEXT_HOME`、`PRISMGATE_API_PORT=0` 与 Electron `--user-data-dir` 指向临时目录。根目录 `data/`、`logs/`、`dist/`、`release/`、`test-results/`、`/.cache/` 严禁提交。
- **跨平台兼容**：Node 脚本按无 BOM UTF-8 读写，路径用 `path.resolve()`，Playwright 异步断言使用 `waitFor` 或 `waitForFunction`。
- **渠道隔离**：不同提供方和授权方式的账号池独立。插件只为已确认的渠道和能力声明自动路由，不把缺少授权的订阅请求静默转到付费通道。各产品的专属规则在对应插件仓维护。

---

## 4. 开发、验证与上下文同步

| 改动范围 | 必跑命令 | 上下文同步要求 |
| --- | --- | --- |
| `packages/gateway/src/` | `npm run build` + `npm run test:unit` + 相关集成测试 | 改 MCP 工具或核心模块时运行 `npm run inventory` |
| `packages/plugin-sdk/` | `npm run test:sdk` + `npm run test:unit` + `npm run context:check` | 改公开协议须同步 `CONTRACT.md`、`docs/plugin-development.md` 与契约锁 |
| `desktop/` | `npm run lint` + `npm run typecheck` + `npm run test:e2e` | 变更 UI 交互时补对应 E2E 或单测 |
| 任意改动提交前 | `npm run context -- --changed`（查受影响测试与审查项） | 仅当阶段目标变化时更新 `docs/NOW.md`；**日常开发不强制改 `VERIFICATION.md`** |
| 发版 / 合入 `main` 前 | `npm run release:check` + 新目录 `node desktop/stage.mjs <空目录>` + `node tests/e2e/portable.test.mjs <成品目录>` | 验收与发布留证见 [ACCEPTANCE.md](ACCEPTANCE.md) 与 [VERIFICATION.md](VERIFICATION.md) |

- 重启或替换进程前确认没有进行中的任务，仅按端口和路径终止本仓实例。
- 交付必须注明真实服务、模拟服务和未验证能力的区别；没有完成等价验证之前，保留原始数据与迁移参考。
