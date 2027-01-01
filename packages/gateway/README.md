# `@prismgate/gateway`

PrismGate 的纯 Node 本地网关核心，独立于 Electron 桌面壳和 React 界面。版本与桌面应用一致，当前为 `3.0.0-beta.1`。

## 职责

- 在 `127.0.0.1` 提供 OpenAI 兼容网关和管理 RPC。
- 按插件与账号做路由、调度、任务落盘和资产读取。
- 加载代码插件、HTTP 声明式插件，以及主题、面板、中间件。
- 维护签名插件索引、安装回滚、开发热挂载和应用更新检查。

模块位于 `src/`。服务入口是 `src/service.ts`，由 `desktop/build.mjs` 或 `desktop/dev.mjs` 打包为 `desktop/dist/service.cjs`。

| 模块 | 作用 |
| --- | --- |
| `service.ts` | 后台生命周期、RPC、核心模块开关 |
| `routes.ts` | `/v1` 与 `/api/v1-gateway` 路由、鉴权、幂等 |
| `executor.ts` | 任务执行、子密钥、资产落盘 |
| `account-scheduler.ts`、`entitlements.ts`、`health.ts` | 账号状态、档位和冷却 |
| `plugin-host.ts`、`plugin-registry.ts` | 插件进程与四层目录解析 |
| `code-install.ts`、`packages.ts` | 安装、升级、回滚、市场发现 |
| `core-plugins.ts`、`event-bus.ts` | 内置模块、钩子、事件 |
| `task-checkpoint.ts` | 异步任务检查点 |
| `storage-manager.ts` | 缓存、孤儿分区、资产与数据库维护 |
| `app-updater.ts`、`registry-client.ts` | 应用更新与签名索引 |
| `redaction.ts` | 诊断脱敏 |

架构说明见 [docs/architecture.md](../../docs/architecture.md)。

## 构建

- 子模块可通过 `@prismgate/gateway/*` 或相对路径引用 `src/*.ts`
- 类型检查和代码检查由 `desktop/tsconfig.json` 与根目录 `biome.json` 覆盖
