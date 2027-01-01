# 参与 PrismGate 开发

欢迎通过报告问题、改进文档、修复代码或开发插件参与贡献。报告问题时请说明版本、复现步骤、预期结果和实际表现；安全问题请按 [安全报告流程](SECURITY.md)私下报告，不要公开真实凭据或日志。

## 本地开发

项目的桌面、后台、测试和发布流程基于 Node.js 24；桌面应用使用 Electron、React 和 Tailwind CSS v4。请在仓库根目录执行以下命令：

```powershell
npm ci --prefix desktop
node desktop/node_modules/electron/install.js
npm run build
$session = Join-Path ([IO.Path]::GetTempPath()) ("prismgate-dev-" + [guid]::NewGuid())
$env:PRISMGATE_NEXT_HOME = Join-Path $session "service"
$env:PRISMGATE_API_PORT = "0"
node desktop/node_modules/electron/cli.js desktop "--user-data-dir=$session/profile"
```

在自己的 Fork 中创建功能分支，并在修改前检查 `git status -sb`。项目架构和协作约束分别见 [架构说明](docs/architecture.md) 和 [AGENTS.md](AGENTS.md)。

## 发布前检查

在仓库根目录执行 `npm run release:check`，检查发布材料、静态规则、类型、清单、构建、单元、集成和桌面交互。Windows x64 上准备候选包时使用 PowerShell 7 执行 `npm run release:candidate`，它会从干净提交执行上述检查、创建独立压缩包、解压验收并将提交号与摘要保存到新的 `release/` 子目录。已有包不会被覆盖。该命令不打标签、不发布、不使用真实账号。

在 [验收记录](VERIFICATION.md) 追加真实结果时标明候选提交和摘要。只改变验收记录时保留原构建标识。发布前核对目标提交的 CI、插件来源和适用渠道，详见 [验收标准](ACCEPTANCE.md)。

## 项目结构

| 目录 | 职责 |
| --- | --- |
| `packages/gateway/` | 纯 Node 网关核心：路由、任务执行、账号调度、媒体预览、存储治理、插件注册与独立进程宿主 |
| `desktop/` | Electron 桌面壳、隔离网页会话、托盘、受控 preload、React 界面及 MCP 入口 |
| `packages/ui/` | 主题与共享界面原语 |
| `packages/plugin-sdk/` | 插件协议、单一校验源 `validation.mjs`、类型声明 `index.d.ts`、开发辅助工具与 CLI |
| `plugins/` | 仓库内仅保留 9 个 `core-*` 核心模块。产品插件由市场安装，不随主仓内置 |
| `biome.json` | 根目录统一的 Biome 静态检查配置 |
| `scripts/` | 插件脚手架、能力清单生成、官方插件拉取和源码打包 |
| `tests/` | 单元、集成与桌面端到端测试 |
| `docs/` | 架构、插件开发和能力清单等文档 |

宿主管理生命周期、路由、任务、存储和授权，产品能力由插件提供。保持宿主与产品解耦，避免按产品名在宿主中硬编码分支。社区代码插件在独立 Node 子进程运行；进程隔离不等于安全沙箱，仅运行可信代码。

当前核心模块为 `core-overview`、`core-playground`、`core-routes`、`core-tasks`、`core-analytics`、`core-access`、`core-mcp`、`core-storage`、`core-backup`。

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
```

`npm run lint` 使用根目录 [biome.json](biome.json) 执行 Biome 规则检查（禁用格式化器，重点拦截未使用导入/变量、不可达代码、`var`、`debugger`、重复对象键与可变 `let`）。`npm test` 会依次构建并运行单元、集成和端到端测试。零耦合门禁包含在 `npm run test:unit` 中，对应 [tests/unit/zero-coupling-guard.test.mjs](tests/unit/zero-coupling-guard.test.mjs)：宿主、SDK 与核心模块源码不得硬编码产品插件 ID、厂商域名或专属页面选择器。

`docs/inventory.md` 列出 9 个内置核心模块和 MCP 工具。修改核心模块清单或 MCP 工具后，先运行 `npm run inventory` 更新 [能力清单](docs/inventory.md)，再检查生成结果。请在 PR 中如实说明通过、失败和未运行的检查，以及真实服务与模拟服务的验证范围。

测试应使用临时目录、临时端口和假凭据，显式关闭 SQLite 连接，不得改写用户的真实数据或账号。本地服务仅绑定 `127.0.0.1`，本机 HTTP 调用应直连并跳过系统代理。状态探针的热路径不要执行阻塞网络请求或启动浏览器。

## 插件开发与社区入驻

在仓库根目录使用脚手架和严格预检：

```powershell
$lab = Join-Path ([IO.Path]::GetTempPath()) ("mist-http-" + [guid]::NewGuid())
npm run plugin:new -- mist-http --template http --name "雾港接口" --dir "$lab"
npm run plugin:check -- "$lab" --strict
```

[插件开发与入驻指南](docs/plugin-development.md)介绍插件类型、协议、权限声明、调试和社区发现流程。把插件放到公开 GitHub 仓库并添加 topic `prismgate-plugin` 后，注册表会自动发现并写入签名索引。普通社区插件无需向主仓提交收录清单。请在插件说明与权限声明中如实说明计费、网络、外部 CLI 和地区限制。

## 独立插件仓库本地开发与热挂载调试

- 产品插件和社区插件维护在各自仓库。主仓 `plugins/` 只放 9 个核心模块，日常开发不要把产品插件写回主仓。
- **方式一：环境变量 `PRISMGATE_DEV_PLUGINS`**（可填多个目录，也可直接填包含多个插件仓库的父目录）。路径用分号、逗号或换行分隔，不要用冒号，以免拆开 Windows 盘符：

```powershell
# Windows PowerShell
$env:PRISMGATE_DEV_PLUGINS = "D:\path\to\mist-desk;D:\path\to\mist-panel"
$env:PRISMGATE_NEXT_HOME = Join-Path ([IO.Path]::GetTempPath()) "prismgate-dev-home\service"
$env:PRISMGATE_API_PORT = "0"
npm run build
node desktop/node_modules/electron/cli.js desktop "--user-data-dir=$env:TEMP/prismgate-dev-home/profile"
```

```bash
# macOS / Linux
export PRISMGATE_DEV_PLUGINS="/path/to/mist-desk;/path/to/mist-panel"
export PRISMGATE_NEXT_HOME="/tmp/prismgate-dev-home/service"
export PRISMGATE_API_PORT=0
npm run build
node desktop/node_modules/electron/cli.js desktop --user-data-dir=/tmp/prismgate-dev-home/profile
```

- **方式二：根目录 `.prismgate-dev.json`**（已加入 `.gitignore`，不入库）：

```json
{
  "plugins": [
    "../mist-desk",
    "../mist-panel"
  ]
}
```

- **完整开发闭环**：在独立插件仓库改代码 → 用开发挂载在隔离数据目录中验证 → `npm run plugin:check -- <插件目录>` 静态核验 → 独立仓库提交推送。声明式 HTTP 提供方不能热挂载，请改用本地目录安装或 SDK 的 `serve`。

## 安全与提交规范

- 禁止提交真实 API Key、Cookie、Token、密码、邮箱、数据库或本地运行数据；日志、测试夹具、截图与提交记录也必须脱敏。使用假凭据和虚构示例。
- 文件使用无 BOM 的 UTF-8 编码，禁止提交 UTF-8 BOM。检查插件文件时可使用上述严格预检。
- 检查 `git status --short` 和待提交差异，避免带入个人配置、浏览器资料或无关生成文件。Gitleaks 误报仅按 [AGENTS.md](AGENTS.md) 的规定精确豁免。
- 推荐使用 Conventional Commits，例如 `fix: 修复插件状态显示` 或 `docs: 更新开发指南`。

## 提交 Pull Request

推送功能分支并创建 PR，按照 [PR 模板](.github/pull_request_template.md)说明变更目的、范围、类型、影响和风险，尤其标明插件协议、鉴权隔离或路由是否受影响。填写验证结果。界面变更可附脱敏截图。请等待 CI 检查，并根据审查反馈更新 PR。

面向 `main` 的 CI 目前包括：

- Windows：安装依赖、`lint`、`inventory:check`、`npm test`、Windows 打包和便携包测试
- 源码导出后的类型检查与构建
- Ubuntu / macOS：`lint`、`typecheck`、`inventory:check`、`build`、`test:unit`（该组失败不阻断）
- Gitleaks 密钥扫描
