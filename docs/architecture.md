# PrismGate 系统架构与插件协议

本文档面向人类开发者与 AI Agent 共同阅读，描述 PrismGate 当前的真实分层架构、插件解耦协议、数据流与安全边界。离线服务、模型与 MCP 工具的精确计数由 `scripts/generate_inventory.py` 自动维护，见 [inventory.md](inventory.md)。

---

## 1. 总体分层架构

```mermaid
flowchart TB
  subgraph UI["Electron 桌面端 (desktop/src/main.ts, tray.ts, index.tsx)"]
    Win["React 19 + Tailwind 4 渲染层 (Sandbox)"]
    Tray["系统托盘 (单击直开主窗 / 右键菜单)"]
    IPC["Preload IPC 桥 (contextIsolation)"]
  end

  subgraph Daemon["独立常驻后台 (desktop/src/service.ts, routes.ts, packages.ts)"]
    RPC["内部控制面 RPC (127.0.0.1 随机端口 + Bearer Token)"]
    V1["统一外部 API 网关 (127.0.0.1:18998/v1)"]
    DB["SQLite 配置与路由库 (gate.sqlite)"]
    HTTPExt["外部插件 HTTP 转发器 (openai-http)"]
  end

  subgraph Host["零产品耦合插件宿主 (desktop/worker.py)"]
    Loader["动态插件加载器 (扫描 plugins/*/prism-plugin.json)"]
    Engine["/v1 任务队列、子密钥鉴权、资产归属、日志与备份 (core/*)"]
  end

  subgraph Plugins["独立自包含产品插件包 (plugins/*)"]
    P1["Google 生态 5 插件 (flow / flowmusic / aistudio / gemini / vids)"]
    P2["Google Colab 插件 (colab · 13 个开源算力模型 + A100 Notebook 指引)"]
    P3["Grok 插件 (grok · 独立浏览器多账号)"]
    P4["Muse 插件 (muse · 独立浏览器多账号)"]
  end

  subgraph Gateways["底层本地子网关 (gateways/*)"]
    GW["7 个 2API 子网关 (Go / Python)"]
  end

  Win --> IPC --> RPC
  Tray --> IPC
  RPC --> DB
  RPC --> Loader
  V1 --> HTTPExt
  V1 --> Engine
  Loader --> Plugins
  Plugins --> GW
  Engine --> GW
```

### 核心设计原则
1. **前后台解耦**：桌面端退出后，独立 Node 后台（`service.cjs`）和底层子网关继续运行；再次启动桌面端自动通过 `runtime.json` 复用已有后台实例。
2. **宿主零产品耦合**：`desktop/worker.py` 不直接导入或分支判断任何具体产品（无 `google` / `colab` / `grok` / `muse` 硬编码），所有产品状态、模型目录、试运行、服务启停、账号托管和指引卡片均通过插件驱动协议动态分发。
3. **内外插件双安全模型**：
   - **内置产品插件**（`plugins/<id>/`）：受仓库信任的独立包，通过 `entry: "driver.py"` 实现统一驱动接口。
   - **外部市场插件**（npm / GitHub / 本地目录）：严格禁止 `entry` 字段与脚本执行，仅允许声明式裁剪或 `adapter: "openai-http"` + `runtime.baseUrl` 标准 HTTP 协议接入。

---

## 2. 独立插件包结构与驱动协议 v1

### 2.1 目录结构
仓库根目录 `plugins/` 下每个子目录均为独立标准 npm 包（以 `_` 开头的 `_shared/` 为共享协议底座）：

```text
plugins/
├── _shared/
│   ├── protocol.py        # PluginContext、BasePluginDriver、通用状态汇总与启停工具
│   └── google_driver.py   # Google 生态 5 插件共享的 Chrome Profile 账号同步驱动基类
├── flow/
│   ├── package.json       # 标准 npm 元信息（prismGate.manifest）
│   ├── prism-plugin.json  # 插件协议清单（含 family / capabilities / service / entry）
│   └── driver.py          # 实现 create_driver(ctx) -> BasePluginDriver
├── flowmusic/             # 独立开启 FlowMusic 前台续签重试
├── aistudio/
├── gemini/
├── vids/
├── colab/                 # 13 个开源算力模型 + A100 网页端/本地 Notebook 导入指引
├── grok/                  # 独立 GrokAccounts 驱动（默认开放 Web / Build）
└── muse/                  # 独立 MuseAccounts 驱动
```

### 2.2 清单字段（`prism-plugin.json`）

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `id` | 是 | 唯一插件标识（小写字母/数字/短横线） |
| `version` | 是 | SemVer 版本号，必须与 `package.json` 一致 |
| `protocolVersion` | 是 | 固定为 `1` |
| `name` | 是 | 界面展示名称 |
| `family` | 否 | 生态/厂商分组名（界面按此字段动态分组，默认 `扩展平台`） |
| `service` | 否 | 对应底层服务 ID（默认 `<id>2api`） |
| `adapter` | 是 | 内置插件同 `id`；外部插件为内置插件 ID 或 `"openai-http"` |
| `capabilities` | 是 | 能力数组：`text` / `image` / `video` / `music` / `speech` / `audio` / `web` / `build` |
| `entry` | 仅内置 | 驱动入口文件（如 `"driver.py"`）；外部扩展严禁使用此字段 |
| `runtime` | 外部 HTTP | `{"type": "openai-http", "baseUrl": "https://..."}`（禁止包含凭据） |

### 2.3 驱动接口（`BasePluginDriver`）
每个内置插件的 `driver.py` 导出 `create_driver(ctx: PluginContext) -> BasePluginDriver`，实现以下标准方法：

- `status() -> dict`：返回 `{ id, running, account: { total, ready, warn, disabled, state, summary }, guides? }`。
- `guides() -> list[dict]`：返回插件自带的运维指引卡片（如 Colab A100 受 CLI 503 限制时提供一键网页打开 `MiniMax_H3_A100.ipynb` 与定位本地 `.ipynb` 文件），前端通用渲染。
- `models() -> list[dict]`：返回模型列表（支持附带 `computeTier`、`notebookUrl` 等元信息）。
- `test_model(model, prompt) -> dict`：执行单模型在线试运行。
- `power(op: "start" | "stop") -> bool`：启停本地子网关或管理会话。
- `accounts(op, args)`：支持 `accounts` / `login` / `sync` / `poll` / `submitCode` / `toggleAccount` / `removeAccount`；原始凭据严禁透传到返回值。
- `prepare_execute()`：`/v1` 请求执行前的轻量准备钩子（如绑定 Colab 客户端）。

---

## 3. 核心业务流与存储边界

### 3.1 请求路由与 `/v1` 接口
- 统一入口：`http://127.0.0.1:18998/v1/*`（`models`、`chat/completions`、`images/generations`、`images/tasks`、`videos`、`audio/tasks`、`audio/speech`、`audio/transcriptions`、`tasks/:id/cancel`、`assets/:id`）。
- 鉴权：仅接受 `Authorization: Bearer <subkey>`（通过 `core/api_keys.py` 校验，返回归属 `principal`），跨密钥无法互查/取消任务或下载资产。
- 路由组：`group/<name>` 支持 `priority`（按顺序取首个在线模型）、`manual`（固定首项）、`session`（按 `X-Session-Id` 一致性哈希）。
- 幂等与落盘：支持 `Idempotency-Key` 防重复入队；任务状态独立保存在 `$PRISMGATE_NEXT_HOME/tasks.db`（同时对历史任务库保持只读兼容）。

### 3.2 关键目录与安全红线
- **运行态目录**：桌面端运行态默认位于便携目录 `data/desktop/service` 或 `$PRISMGATE_NEXT_HOME`，包含 `gate.sqlite`、`tasks.db`、`runtime.json`（权限 `0600`）。
- **IPC 安全**：Electron 渲染进程开启 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`；`openUrl` 仅允许 `https://`，`revealFile` 仅允许定位仓库 `notebooks/*.ipynb`。
- **脱敏要求**：日志查看器（`core/log_manager.py`）与配置备份（`core/settings_backup.py`）均默认脱敏，不包含真实 Cookie、API Key 或令牌。

### 3.3 服务与能力基准
当前仓库包含 **7 个底层本地 2API 网关**（其中 **5 个 Google 账号托管服务** + **2 个独立账号服务** Grok2API / muse2api）、**13 个 Colab 开源算力虚拟模型**（`colab/*`）及 **11 个本机 MCP 工具**（含 `transcribe_audio`），完整明细以自动生成的 [inventory.md](inventory.md) 为准。
