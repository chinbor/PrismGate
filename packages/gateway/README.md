# `@prismgate/gateway`

PrismGate 的纯 Node 本地多模态网关核心，独立于 Electron 桌面壳与 React 前端 UI。

## 核心职责

- **网关服务与路由**：Fastify HTTP 服务（`src/service.ts`）、路由匹配与能力分发（`src/routes.ts`）、任务执行与容错回退（`src/executor.ts`）、健康度追踪（`src/health.ts`）。
- **账号与本地提供方**：多账号调度与限流冷却（`src/account-scheduler.ts`）、本地 CLI/服务发现（`src/local-providers.ts`）、媒体预览代理（`src/media-preview.ts`）。
- **插件宿主与市场**：隔离插件运行宿主（`src/plugin-host.ts`）、插件包管理与市场索引（`src/packages.ts`、`src/plugin-registry.ts`、`src/code-bundle.ts`、`src/code-install.ts`、`src/changelog.ts`）。
- **数据与存储**：用量统计分析（`src/analytics.ts`）、归档打包（`src/archive.ts`）、存储目录与缓存清理（`src/storage-manager.ts`）。

## 构建入口

- 服务主入口：`src/service.ts`（由 `desktop/build.mjs` / `desktop/dev.mjs` 打包为 `desktop/dist/service.cjs`）
- 子模块按需导出：通过 `@prismgate/gateway/*` 或相对路径引用 `src/*.ts`
- 类型检查与代码检查：统一由 `desktop/tsconfig.json` 与根目录 `biome.json` 覆盖
