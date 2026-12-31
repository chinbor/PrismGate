# 参与 PrismGate 开发

欢迎通过报告问题、改进文档、修复代码或开发插件参与贡献。报告问题时请说明版本、复现步骤、预期结果和实际表现；安全问题请按 [安全报告流程](SECURITY.md)私下报告，不要公开真实凭据或日志。

## 本地开发

项目的桌面、后台、测试和发布流程基于 Node.js 24；桌面应用使用 Electron、React 和 Tailwind CSS v4。请在仓库根目录执行以下命令：

```powershell
npm ci --prefix desktop
node desktop/node_modules/electron/install.js
npm run dev --prefix desktop
```

在自己的 Fork 中创建功能分支，并在修改前检查 `git status -sb`。项目架构和协作约束分别见 [架构说明](docs/architecture.md) 和 [AGENTS.md](AGENTS.md)。

## 项目结构

| 目录 | 职责 |
| --- | --- |
| `packages/gateway/` | 纯 Node 网关核心（`src/` 16 个模块：路由、任务执行、账号调度防风控、媒体预览、存储治理、三层插件注册表、独立进程插件宿主与 JSON-RPC 2.0） |
| `desktop/` | Electron 桌面壳、隔离网页会话（`src/profiles.ts`）、托盘与受控 preload、模块化 React 界面（`src/pages/` 12 个页面、`src/modals/` 6 个弹窗）及 MCP 入口 |
| `packages/ui/` | 双主题 Design System 与共享原语组件 |
| `packages/plugin-sdk/` | 插件协议、单一校验源 `validation.mjs`、TypeScript 类型声明 `index.d.ts`、开发辅助工具与 CLI |
| `plugins/` | 按产品组织的 7 个官方内置 Node ESM 插件包（含 `icon.svg`，零宿主硬编码） |
| `biome.json` | 根目录统一的 Biome 静态检查配置 |
| `config/` | 配置及插件市场提交记录、生成索引 |
| `scripts/` | 插件开发、清单生成、市场索引和打包工具 |
| `tests/` | 单元、集成与桌面端到端测试 |
| `docs/` | 架构、插件开发和能力清单等文档 |

宿主管理生命周期、路由、任务、存储和授权，产品能力由插件提供。保持宿主与产品解耦，避免按产品名在宿主中硬编码分支。社区代码插件在独立 Node 子进程运行；进程隔离不等于安全沙箱，仅运行可信代码。

## 构建与验证

根据改动范围选择验证，提交 PR 前至少完成模板要求的静态检查、构建、单元测试、集成测试与清单检查；涉及桌面交互时运行端到端测试：

```powershell
npm run lint
npm run typecheck
npm run build
npm run test:unit
npm run test:integration
npm run test:e2e
npm run inventory:check
node scripts/build-market.mjs --check
```

`npm run lint` 使用根目录 [biome.json](biome.json) 执行 Biome 规则检查（禁用格式化器，重点拦截未使用导入/变量、不可达代码、`var`、`debugger`、重复对象键与可变 `let`）。`npm test` 会依次构建并运行单元、集成和端到端测试。修改插件、模型或 MCP 工具后，先运行 `npm run inventory` 更新 [能力清单](docs/inventory.md)，再检查生成结果。市场提交记录变更后运行 `node scripts/build-market.mjs` 生成索引，再执行上述市场检查。请在 PR 中如实说明通过、失败和未运行的检查，以及真实服务与模拟服务的验证范围。

测试应使用临时目录、临时端口和假凭据，显式关闭 SQLite 连接，不得改写用户的真实数据或账号。本地服务仅绑定 `127.0.0.1`，本机 HTTP 调用应直连并跳过系统代理。状态探针的热路径不要执行阻塞网络请求或启动浏览器。

## 插件开发与社区入驻

在仓库根目录使用脚手架和严格预检：

```powershell
npm run plugin:new -- demo-web --template web --name "Demo Web"
npm run plugin:check -- ./demo-web --strict
```

[插件开发与入驻指南](docs/plugin-development.md)介绍插件类型、协议、权限声明、调试和社区精选 PR 流程。入驻时使用完整 40 位小写 GitHub 提交 SHA 或精确 npm 版本，在 `config/market-submissions.json` 添加记录，生成并一并提交 `config/plugin-market.json`；在插件说明与权限声明中如实说明计费、网络、外部 CLI 和地区限制。

## 独立插件仓库本地开发与热挂载调试（方案 A）

- **唯一开发真相源**：8 个官方插件维护在独立仓库 `prismgate-dev/prismgate-plugin-*`，个人/社区插件维护在各自仓库（公开仓库添加 `topic:prismgate-plugin` 自动发现）。主仓 `PrismGate/plugins/` 仅作为主程序发版时的**随包离线基线**，日常开发不要直接修改主仓 `plugins/`。
- **方式一：环境变量 `PRISMGATE_DEV_PLUGINS`**（可填多个目录，也可直接填包含多个插件仓库的父目录）：

```powershell
# Windows PowerShell
$env:PRISMGATE_DEV_PLUGINS = "D:\path\to\prismgate-plugin-muse;D:\path\to\prismgate-plugin-autodl"
npm run dev --prefix desktop
```

```bash
# macOS / Linux
export PRISMGATE_DEV_PLUGINS="/path/to/prismgate-plugin-muse:/path/to/prismgate-plugin-autodl"
npm run dev --prefix desktop
```

- **方式二：根目录 `.prismgate-dev.json`**（已加入 `.gitignore`，不入库）：

```json
{
  "plugins": [
    "../prismgate-plugin-muse",
    "../prismgate-plugin-autodl"
  ]
}
```

- **完整开发闭环**：在独立插件仓库改代码 → PrismGate 插件详情页点击 **`重载代码`** 零打包即时真机验证 → `npm run plugin:check -- <插件目录>` 静态核验 → 独立仓库提交推送与发版 → 发版前运行 `node scripts/sync-official-plugins.mjs` 或在 GitHub Actions 手动触发 **`Sync Official Plugins`** 工作流同步随包离线基线（自动提 PR，不直推 `main`）。

## 安全与提交规范

- 禁止提交真实 API Key、Cookie、Token、密码、邮箱、数据库或本地运行数据；日志、测试夹具、截图与提交记录也必须脱敏。使用假凭据和虚构示例。
- 文件使用无 BOM 的 UTF-8 编码，禁止提交 UTF-8 BOM。检查插件文件时可使用上述严格预检。
- 检查 `git status --short` 和待提交差异，避免带入个人配置、浏览器资料或无关生成文件。Gitleaks 误报仅按 [AGENTS.md](AGENTS.md) 的规定精确豁免。
- 推荐使用 Conventional Commits，例如 `fix: 修复插件状态显示` 或 `docs: 更新开发指南`。

## 提交 Pull Request

推送功能分支并创建 PR，按照 [PR 模板](.github/pull_request_template.md)说明变更目的、范围、类型、影响和风险，尤其标明插件协议、鉴权隔离、路由或市场索引是否受影响。填写验证结果；社区插件入驻还需完成模板中的附加清单。界面变更可附脱敏截图。请等待 CI 检查，并根据审查反馈更新 PR。
