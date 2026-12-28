# PrismGate

本地插件化多模态模型网关。将多个 Web 端 AI 产品的账号池、本地子网关与开源算力收口为统一、安全、可路由的本机 OpenAI 兼容 `/v1` API 与 MCP 服务。

- **内置 8 个独立产品插件**（位于根目录 `plugins/`）：`flow`、`flowmusic`、`aistudio`、`gemini`、`vids`、`colab`（Google 生态 6 个）、`grok`、`muse`。
- **外部插件扩展**：支持通过 npm、GitHub 仓库或本地目录安装 `openai-http` 运行时插件（仅声明配置，不执行第三方包内脚本）。
- **现代桌面与常驻托盘**：Electron + React + Tailwind 工作区，独立 Node/Fastify/SQLite 后台进程；关窗默认隐藏至系统托盘，单击托盘直开主窗，退出桌面端后后台服务继续在线。

---

## 目录导航

| 路径 | 职责 |
| :--- | :--- |
| `plugins/` | 独立自包含产品插件包（`package.json` + `prism-plugin.json` + `driver.py`）与 `_shared/` 驱动协议底座 |
| `desktop/` | Electron 桌面外壳、React/Tailwind 界面、独立 Node/Fastify/SQLite 后台与零产品耦合的 `worker.py` 插件宿主 |
| `core/` | `/v1` 统一任务引擎、账号同步与安全存储、子密钥鉴权、资产落盘、Colab 算力调度、日志与配置备份 |
| `gateways/` | 7 个底层产品子网关（Go / Python）及其独立启停与构建脚本 |
| `notebooks/` | Google Colab 高阶算力模板（如 `MiniMax_H3_A100.ipynb`） |
| `config/` | 服务注册表（`services.json`）、安全配置示例、插件市场清单与示例包 |
| `scripts/` | 启动脚本、全量离线检查（`check.py`）、清单生成器（`generate_inventory.py`）与 Windows 便携版打包脚本 |
| `tests/` | 单元测试（`tests/unit`）与端到端测试（`tests/e2e`） |

核心文档：
- 系统架构与插件开发协议：[docs/architecture.md](docs/architecture.md)
- 自动生成的离线能力清单：[docs/inventory.md](docs/inventory.md)
- AI Agent 协作规范：[AGENTS.md](AGENTS.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)

---

## 快速开始

### 1. 使用 Windows 便携版（推荐）
1. 从 GitHub Releases 下载并解压 `PrismGate-*-windows-*.zip` 到具备写权限的目录（自带嵌入式 Node 与 Python 运行时，零环境依赖）。
2. 双击运行根目录 `PrismGate.exe`。
3. 在「插件」页按生态分组（动态读取 `family`）或多模态能力筛选产品，点击进入详情完成多账号登录、服务启停、模型在线试运行或打开 Colab A100 Notebook。
4. 在「API 接入」页签发子密钥，将客户端 Base URL 指向 `http://127.0.0.1:18998/v1`。模型名支持直接指定 `插件名/模型名`，或在「路由策略」配置 `group/组名`（支持 `priority` 优先在线、`manual` 固定首项、`session` 会话粘性）。

### 2. 源码开发启动
前置要求：Python 3.12+、Node.js 24+。

```powershell
# 1. 创建并安装 Python 依赖
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 2. 安装并启动桌面端（自动拉起独立后台）
npm ci --prefix desktop
npm start --prefix desktop
```

### 3. MCP 客户端接入
本机 MCP Server（`mcp_server.py`）声明了 **11 个工具**（含 `transcribe_audio`，详见 [docs/inventory.md](docs/inventory.md)）。通过 `GM_API_KEY_FILE` 指向仅含子密钥的私有文件，切勿将密钥提交至仓库：

```powershell
runtime\python\python.exe mcp_server.py
```

---

## 常用验证命令

```powershell
# Python 编译 + 离线清单漂移校验 + 全量单元测试
python scripts/check.py

# 追加运行 Windows 端到端测试
python scripts/check.py --e2e

# Electron 桌面、托盘、路由组与外部插件运行时端到端测试
npm test --prefix desktop
```

---

## 产品能力与安全边界

- **本地最小暴露**：后台 RPC 与 `/v1` 接口严格仅监听 `127.0.0.1`，且拒绝浏览器跨域 `Origin` 请求。
- **独立账号隔离**：Grok 多账号由 Grok2API 独立托管；Google 生态各插件按产品单独关联与同步，互不误覆盖；原始 Cookie/Token 不离开驱动层。
- **插件安全隔离**：内置插件通过统一 `driver.py` 协议运行；外部市场安装的插件仅解析声明并走 `openai-http` 运行时，禁止执行第三方包内任意脚本。
- **CI / Release**：推送与 PR 自动触发 `.github/workflows/ci.yml`（Python 离线全检 + Electron UI E2E + Gitleaks 密钥扫描）；推送 `v*` 标签自动触发 `.github/workflows/release-windows.yml` 构建便携版并发布 Release 与 `SHA256SUMS.txt`。
