# PrismGate

本地插件化多模态模型网关，内置 **Flow、Flow Music、AI Studio、Gemini、Vids、Google Colab、Grok、Muse** 8 个产品插件（位于根目录 `plugins/`），并支持通过 OpenAI 兼容 HTTP 运行时插件协议扩展外部平台。

每个产品在插件内独立管理多账号、模型目录、在线试运行与启停；关闭主窗口默认隐藏到系统托盘，单击托盘图标直接打开主窗口，退出桌面端后独立后台服务继续运行。

## 项目结构

```text
PrismGate/
├── plugins/               # 内置产品插件包（标准 package.json + prism-plugin.json）
├── desktop/               # Electron 桌面工作区、React/Tailwind UI、独立 Node/Fastify/SQLite 服务与 worker.py
├── core/                  # 账号托管、模型目录、任务队列、Colab 算力、安全备份与 /v1 协议核心
├── gateways/              # 各产品底层子网关运行时与启停脚本
├── config/                # 服务配置、示例模板与插件市场清单
├── scripts/               # 启动脚本、离线全检（check.py）、Windows 便携版打包脚本
├── tests/                 # 单元测试、集成测试与端到端测试
└── .github/workflows/     # CI（Python + Electron UI + Gitleaks）与 Windows 自动 Release
```

## 开始使用

1. 解压 Windows x64 便携包到有写权限的目录，打开 `PrismGate.exe`。源码开发见 [桌面说明](desktop/README.md) 与 [贡献指南](CONTRIBUTING.md)。
2. 在「插件 → 已安装」按生态分组或多模态能力筛选产品，点击进入详情启动服务、管理多账号登录态与在线试运行模型；在「插件 → 插件市场 / GitHub 发现」或右上角「安装插件」可通过 npm、Git 仓库或本地目录安装扩展。
3. 在「API 接入」创建子密钥，客户端 Base URL 填 `http://127.0.0.1:18998/v1`。可直接使用 `插件名/模型名`，或在「路由策略」建立 `group/组名`（支持优先、固定、会话粘性策略）。
4. MCP 客户端可通过 `runtime/python/python.exe mcp_server.py` 启动本机服务，使用 `GM_API_KEY_FILE` 指向只含子密钥的私有文件。不要把密钥提交到仓库。

## 测试与发布

- **桌面端与插件运行时测试**：`npm test --prefix desktop`
- **Python 离线全量检查**：`python scripts/check.py`（加 `--e2e` 同时运行端到端用例）
- **CI / Release**：推送到 `main` 或发起 PR 自动执行 `.github/workflows/ci.yml`（Python 单元/集成/E2E + Electron UI E2E + Gitleaks 密钥扫描）；推送 `v*` 标签自动触发 `.github/workflows/release-windows.yml` 构建全内置 Windows 便携版、执行独立目录首启验收并发布 GitHub Release 与 `SHA256SUMS.txt`。

## 产品能力

Grok 多账号由 Grok2API 托管；所有产品均在插件详情页展示实时账号状态与模型目录；MCP 声明了 11 个工具（含 `transcribe_audio`），详细清单见 [离线清单](docs/inventory.md)。安装外部扩展仅读取包声明与配置，不执行第三方包内脚本。
