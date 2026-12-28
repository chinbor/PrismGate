> 本文仅记录已退役的旧管理器，端口、启动命令和功能列表不适用于当前版本。

<p align="center">
  <img src="assets/logo.png" width="96" height="96" alt="PrismGate Logo" />
</p>

<h1 align="center">PrismGate（棱镜网关）</h1>

<p align="center">
  <b>简体中文</b> | <a href="README.en.md">English</a>
</p>

> 纯本机运行的 All-in-One 多模态 **AI 网关总控台 + OpenAI 兼容统一聚合网关 + 本机 MCP Server**（原 `GatewayManager`）。

[新版桌面工作区](desktop/README.md) · [插件市场和开发指南](docs/plugin-market.md) · 在桌面端选择「插件市场 → 内置产品 → 离线示例」，可预览 Flow 视频扩展。社区清单和 GitHub 发现仅在手动同步时联网。

---

## 这是什么？（一句话看懂）

`PrismGate` 把你手里的 **Google AI（AI Studio / Gemini / Flow / Flow Music / Google Vids）+ Muse AI + Grok（Web / Build）+ Google Colab 云端 GPU** 全部聚合成 **1 个纯本机 OpenAI 兼容接口（`http://127.0.0.1:18999/v1`）** 和 **1 个本机 MCP Server**。

- **普通创作者**：双击启动，登一次账号就能在任意支持 OpenAI 接口的聊天客户端、绘图/视频工作台里免费调用文本、生图、生视频、作曲、配音、抠图与数字人口播。
- **AI Agent 开发者**：支持 `auto/*` 智能免积分优先路由、多网关容灾、低风险防封自动续登，以及零依赖 stdio MCP Server（即插即用接入 Claude Code / Codex / Cursor）。

## 界面预览

| 主控制台（7 大内置网关 + Colab 算力 + 实时日志） | `/v1` 统一聚合网关监控 |
| :---: | :---: |
| ![主控制台](docs/images/dashboard.png) | ![聚合网关监控](docs/images/v1-gateway.png) |

---

## 核心特性

- **All-in-One 多网关生命周期总控台**
  - 随包提供 **7 大 2API 网关**（`AIStudio2API`、`Gemini2API`、`FlowMusic2API`、`Flow2API`、`Vids2API`、`muse2api`、`Grok2API`），Windows Release 安装包直接内置嵌入式 Python 3.12 与编译好的二进制，**零宿主机依赖解压即用**。
  - 看门狗进程自愈、大日志自动裁剪、**首次启动环境自检（`🧪 自检`）**、**面板科学上网代理自动探测**（`7897 / 7890 / 10808 / 10809`），以及 **5 合 1 Google 账号低风险防封托管**（健康态自动跳过防覆盖、纯协议优先续签、连续失败 3 次自动熔断退避）。
  - 桌面端原生 `pywebview` 窗口 + 系统托盘常驻（`--no-window` 支持静默隐藏，点击托盘随时唤出）。
- **Colab 开源算力工具箱（13 个 `/v1` 虚拟模型，CPU 0 CU + T4 秒开 + A100 复用分层）**
  - **免费 CPU（0 CU）**：`colab/video-to-gif`（高清循环 GIF）、`colab/kokoro-tts`（82M 极速旁白）、`colab/whisper-srt`（字级 SRT 字幕）、`colab/stem-split`（Demucs 人声分离）。
  - **经济 T4（3 秒秒开）**：`colab/voice-clone`（F5-TTS 音色克隆）、`colab/talking-sonic`（Sonic + `spandrel` RealESRGAN 2x 超分数字人口播）、`colab/music-acestep`（带歌词人声歌曲）、`colab/sdxl-lightning`（4 步极速生图/LoRA）、`colab/ltx-video`（2B 极速分镜视频）、`colab/upscale-rife`（`spandrel` RealESRGAN_x2plus AI 真超分）、`colab/foley`（MMAudio 画面拟音）、`colab/rmbg`（透明 PNG 抠图）。
  - **高阶 A100（网页连后自动复用）**：`colab/talking-minimax-h3`（ComfyUI v3 + MiniMax-H3 `int8_convrot` 精品数字人口播，算力台右上角提供一键直达 Colab 网页端 A100 Notebook）。
  - 内置多账号 CU 智能选号与 **空闲自动释放守护**（默认 30 分钟自动销毁闲置 VM 防烧额度）。这 13 个 `colab/*` 虚拟模型已包含在 `GET /v1/models` 目录中，不再与目录总数重复相加（完整离线清单见 [docs/inventory.md](docs/inventory.md)）。
- **OpenAI 兼容统一多模态聚合层（`/v1/*`）**
  - 统一文本对话（真流式 SSE + 工具调用透传）、文/图生图、文/图/多图参考生视频、视频续写、AI 作曲、TTS 语音合成与 ASR 语音转写。
  - **跨平台媒体输出标准化**：自动代下载受限外链图片/音频为标准 `data:<mime>;base64,...`（支持 `response_format="url"` 透传），并将 MP4/M4A 音频自动转码为通用 MP3。
  - **参数归一化与前置校验**：自动将 OpenAI `size` 换算为 `aspect_ratio`。视频普通参考图使用 `images`/`image`；`first_frame`/`last_frame` 仅用于目录显式支持的 Flow I2V 首尾帧，且必须先有首帧。Muse、Vids、Grok、Gemini、AIStudio 等非 Flow I2V 模型请改用 `images`，即使图片是外部 URL。仅尾帧、与 `images` 混用或不支持该角色时直接秒返 `400`。同时承接 `negative_prompt`、`n`、`video_media_id` 等参数。
  - **SQLite 轻量持久化**：异步任务状态落盘至 `data/databases/v1-tasks.db`，支持并发排队控制与取消任务。
- **智能路由与动态模型生命周期治理**
  - **`auto/*` 语义化场景别名**：`auto/chat-best`、`auto/chat-fast`、`auto/image-best`、`auto/video-best`、`auto/video-ref`、`auto/music-best`、`auto/tts-best`，按「免积分优先 → 高阶兜底」自动选型与多网关容灾。
  - **三分类错误治理**：自动区分「确认下架 / 404」（临时下架并定期复探）、「订阅权限受限 / 403」（按账号池是否含 Pro/Ultra 动态显隐）与「临时波动 / 429 / 5xx」（3~5 分钟内存短熔断，供 `auto/*` 快速切换）。
  - **人工最高优先级覆盖**：支持在 `data/settings.json` 中热配置 `v1_disabled_models`（强制禁用）与 `v1_pinned_models`（强制保留）。
- **零依赖本机 MCP Server（`mcp_server.py`）**
  - 开箱即用的 stdio JSON-RPC 2.0 服务，声明 11 个工具，让 Claude Code、Codex、Cursor、Antigravity 等 AI Agent 直接调用模型查询、生图、生视频、作曲、配音、音频转写（ASR），以及能力查询、路由预检、统计和任务管理。

---

## 系统架构

```text
┌──────────────────────────────────────────────────────────────────────┐
│ 上层调用方（纯本机 127.0.0.1）                                         │
│ ├─ 桌面创作客户端 / 自定义脚本 / OpenAI SDK   → http://127.0.0.1:18999/v1 │
│ └─ AI Agent（Claude Code / Codex / Cursor）  → python mcp_server.py   │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ Bearer Token (data/settings.json)
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│ PrismGate (http://127.0.0.1:18999)                                   │
│ ├─ 服务守护与 Web/桌面控制台 (/api/* + ui/)                            │
│ ├─ 账号健康探测、自动续登与订阅分层同步                                 │
│ ├─ /v1 统一聚合层 (auto/* 路由 / 容灾 / 参数归一化 / SQLite 任务持久化)  │
│ └─ 模型健康与动态生命周期账本 (短熔断 / 权限显隐 / 下架隐藏)             │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ 127.0.0.1 直连（绕过系统代理）
                                   ▼
┌──────────────────────────────────────────────────────────────────────┐
│ 底层本地 2API 网关（由 config/services.json 声明，可自由增删）                 │
│ ├─ AIStudio2API  (:2048)   文本 / 生图 / 视频 / 音乐 / TTS            │
│ ├─ Gemini2API    (:8007)   Gemini Web 文本 / 生图 / 视频 / 音乐       │
│ ├─ FlowMusic2API (:8008)   Lyria 音乐生成                             │
│ ├─ Flow2API      (:8009)   Google Flow 高阶生图 / 视频 / 视频续写     │
│ ├─ Vids2API      (:8687)   Google Vids 免打码生图 / 视频 / 语音       │
│ ├─ muse2api      (:18610)  Muse AI 文本 / 生图 / 视频（独立账号）     │
│ └─ Grok2API      (:8010)   Grok Web/Build（独立账号）                 │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 快速开始

### 方式一：下载 Windows 开箱即用安装包（推荐）

前往 [GitHub Releases](https://github.com/chinbor/PrismGate/releases) 下载最新版 `PrismGate-v*-windows-amd64.zip`（内置 `PrismGate.exe` + 7 大网关 + 嵌入式 Python 3.12 运行时，**无需安装 Python / Go / Node.js**），解压到短路径目录（如 `D:\PrismGate`）双击 `PrismGate.exe` 启动即可。

### 下载后 5 步上手（怎么配代理、怎么登全部账号）

| 步骤 | 在哪点 | 做什么 & 为什么要做 |
| :---: | :--- | :--- |
| **① 配代理** | 顶栏 **`⚙ 设置`** → `🔍 自动探测` | **说明**：这里的“科学上网代理”用于访问 **Google 系网关、Muse AI、Grok 与 Colab**（自动探测 Clash Verge `:7897`、Clash `:7890`、v2rayN `:10808` 等）。如果你在海外或已开 TUN 全局模式，留空直连即可。 |
| **② 登 Google 系（5 网关一次搞定）** | 顶栏 **`账号`** | 添加你的 Google 邮箱 → 点 `🌐 登录` 在独立 Chrome 窗口完成登录 → 点 `🔄 同步`，**一次自动同步到 AIStudio / Gemini / Flow / FlowMusic / Vids 全部 5 个网关**，后续后台自动低风险保活续登。 |
| **③ 登 Grok（可选）** | 顶栏 **`账号`** → **`Grok 多账号`** | Grok 使用独立账号，不走 Google 体系。点 `添加账号` 后，在该账号自己的独立浏览器先登录 [grok.com](https://grok.com)，窗口会保持打开并继续完成同一账号的 Build 授权。当前只开放 Web 和 Build；Console 按量通道不提供导入、刷新或调用。 |
| **④ 登 Muse AI（可选）** | 顶栏 **`账号`** → **`Muse 多账号`** | Muse AI 使用独立账号（免费生图/视频主力，不走 Google 账号体系）。推荐点击 **「网页登录（免插件）」** 在每号独立隔离的 Chrome 窗口直接登录 `muse.ai`，进入工作区后自动导入并校验可用性；会话失效时可直接点卡片 **「网页续登」** 复用该账号独立环境一键重登。同时保留原有 Muse2API 浏览器扩展（内置 **1.0.5**）作为兼容入口（本页绝不接收或回显 Cookie/密码）；**健康检测（「检测可用性」）不等于成功续期**，日常续期请使用「尝试续期 / 全部尝试续期」。 |
| **⑤ 拿接口地址接入** | 顶栏 **`🔌 聚合网关`** | 复制 **Base URL**（`http://127.0.0.1:18999/v1`）和 **API Key**，粘贴到任意支持 OpenAI 接口的客户端、脚本或视频工作台即可使用全部模型！（如需 Colab 开源算力，在主表 `Google Colab` 行点 **`⚡ 算力台`** 授权即可。） |

### 方式二：从源码运行（开发者）

- **Python 3.10+**（核心 HTTP 与 `/v1` 聚合层仅依赖标准库）
- **可选依赖**（桌面窗口与托盘图标）：`pywebview`、`pystray`、`Pillow`
- **可选工具**：`ffmpeg`（用于将 `.m4a` / MP4 容器音频自动转为通用 MP3，加入 `PATH` 即可自动识别）

```bash
git clone https://github.com/chinbor/PrismGate.git
cd PrismGate

# 安装桌面端与托盘可选依赖（仅做纯命令行 API 中转时可跳过）
pip install -r requirements.txt

# 新安装可直接启动。旧版用户请先退出管理器，再迁移并自动备份
python -m core.layout migrate
```

> 首次启动时，若 `data/settings.json` 中的 `v1_api_key` 为空，程序会自动生成高强度随机密钥（`gm_...`）并写回本地 `data/settings.json`。

### 3. 启动服务

```bash
# 方式 A：带原生桌面窗口与系统托盘启动
python app.py

# 方式 B：静默托盘模式（后台隐藏原生窗口，随时从托盘唤出）
python app.py --no-window
```

启动后访问控制台：`http://127.0.0.1:18999/`。

详见[任务队列、幂等重试与数据恢复](docs/queue-and-storage.md)。

### 环境变量（可选）

| 环境变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `GM_PROXY_URL` | 外链媒体代下载与远端更新检查使用的 HTTP 代理（海外直连可设为空字符串 `""`） | `http://127.0.0.1:7897` |
| `GM_MEDIA_PROXY` | 单独覆盖 `/v1` 外链媒体代下载代理（优先于 `GM_PROXY_URL`） | 继承 `GM_PROXY_URL` |
| `GM_V1_MAX_CONCURRENT` | `/v1` 异步媒体任务最大并发数 | `4` |
| `GM_V1_MAX_PENDING` | 最大排队数 | `64` |
| `GM_V1_GATEWAY_CONCURRENT` | 每个网关的并发上限 | 全局上限 |
| `GM_V1_MODEL_CONCURRENT` | 同网关同模型的并发上限 | 全局上限 |
| `GM_V1_ACCOUNT_CONCURRENT` | 显式指定 email 的任务并发上限，网关内部自动分配的账号不可见 | `1` |
| `GM_V1_FLOW_CONCURRENT` | `flow2api` 网关并发信号量上限 | `1` |
| `GM_V1_TASK_TIMEOUT` | 单个异步任务超时秒数 | `1080` |
| `GM_V1_CORS_ORIGINS` | 仅面向 `/v1/*` 与受保护媒体读取的明确 CORS 来源白名单（逗号分隔，优先于 `data/settings.json` 中的 `v1_cors_allowed_origins`；拒绝 `*` 与 `null`） | 空（默认拒绝所有跨域） |
| `GM_V1_PUBLIC_BASE_URL` | 对外返回落盘大媒体绝对地址时使用的可信基址（如反向代理地址，优先于 `v1_public_base_url`；服务端不信任任意 `Host` 头） | `http://127.0.0.1:18999` |

---

### Grok 多账号托管

1. 在「设置 → 管理后台密码」统一设置用户名、密码和本机免登录，启动 Grok2API 后打开顶栏「账号 → Grok 多账号」。已有统一凭据会自动同步到首次安装的 Grok 后台。如果曾在 Grok 单独改密，需在设置中填写原密码核验。同步不会修改订阅账号或 API 密钥。
2. 点「添加账号」后，会打开该账号自己的独立浏览器。先登录 grok.com，窗口保持打开并继续完成同一账号的 Build 授权。登录成功后显示完整邮箱，SSO 失效时用该账号自己的环境自动续登。
3. 账号卡片按 Web / Build 分行显示状态和额度，支持重新登录、刷新、停用和删除。历史 Console 账号仅保留兼容解析，不会出现在托管列表，也不能导入或刷新。
4. 当前只开放 Web 和 Build。Console 按量通道的导入、额度刷新和自动操作会在本地直接拒绝，不会请求上游；`PRISMGATE_GROK_CHANNELS` 含 Console 时也不会改走该通道。

## `/v1` 统一 API 速查

所有 `/v1/*` 端点均使用标准 `Authorization: Bearer <v1_api_key>` 鉴权。

| 方法与路径 | 用途 |
| :--- | :--- |
| `GET /v1/models` | 列出全部可用模型、`auto/*` 智能别名、健康度与 `supported_params` |
| `POST /v1/chat/completions` | 文本对话 / 多模态识图 / 工具调用（支持 `stream: true` 真流式 SSE） |
| `POST /v1/images/generations` | 同步生图（支持 `size` 自动换算、`n` 多图、`negative_prompt`）。参考图只接受 `images` 或单值 `image`；非空 `reference_image` 返回 400，请改用 `images` |
| `POST /v1/images/tasks` & `GET /v1/images/tasks/{id}` | 异步生图 / 图生图任务（支持多网关容灾）。参考图只接受 `images` 或单值 `image`；非空 `reference_image`（含与 `images`/`image` 混传）在入队前返回脱敏 400，不占用幂等键、不派发上游。同一幂等键若已有原任务，仍按原任务重放 |
| `POST /v1/videos` & `GET /v1/videos/{id}` | 异步文生视频 / 首尾帧 / 多图参考 / 视频续写（`video_media_id`）。普通参考图用 `images`/`image`；`first_frame`/`last_frame` 只开放给显式支持的 Flow I2V。非 Flow 模型请改用 `images`。规范图片短引用 `/v1/assets/{id}` 仅在已验证主体且能完整传图时于内存展开。仅尾帧、字段混用、别名、Colab、参考视频与无法安全转发的请求返回脱敏 400 |
| `POST /v1/audio/tasks` & `GET /v1/audio/tasks/{id}` | 异步音乐生成 / TTS 任务 |
| `POST /v1/audio/speech` | OpenAI 标准 TTS（直接返回 `audio/wav` 或 `audio/mpeg` 二进制流） |
| `POST /v1/audio/transcriptions` | 音频转写 ASR（返回 `{"text": "..."}`） |
| `GET /v1/assets/{id}` | 受保护读取本地落盘大媒体资产（遵循 `/v1` 鉴权，不把密钥放 URL） |
| `POST /v1/tasks/{id}/cancel` | 取消排队中或处理中的异步任务 |

### 浏览器前端跨域接入示例（如 PrismCanvas）

PrismGate 默认关闭跨域（不返回 `Access-Control-Allow-Origin`），且**仅对 `/v1/*` 数据接口与受保护媒体读取（`/v1/assets/{id}` 及兼容旧入口 `/api/v1-gateway/assets/{id}`）启用白名单 CORS**；管理接口 `/api/*` 始终不开放跨域。

接入 PrismCanvas 等本地前端时，请先在浏览器地址栏或开发者工具执行 `window.location.origin` 确认其实际来源（不要假设固定端口），然后通过以下任一方式配置明确来源白名单（拒绝 `*`、`null` 或带路径的值）：

- **方式 A：编辑 `data/settings.json`**（按实际来源填写，重启或重新加载生效）：

```json
{
  "v1_cors_allowed_origins": [
    "http://localhost:<PrismCanvas实际端口>",
    "http://127.0.0.1:<PrismCanvas实际端口>"
  ]
}
```

- **方式 B：启动前设置环境变量**（优先级高于 `data/settings.json`）：

```powershell
$env:GM_V1_CORS_ORIGINS = "http://localhost:<PrismCanvas实际端口>,http://127.0.0.1:<PrismCanvas实际端口>"
```

- **读取受保护大媒体**：异步任务落盘的大媒体会返回可信绝对地址（默认 `http://127.0.0.1:18999/v1/assets/{id}`，如需自定义对外基址请显式设置 `v1_public_base_url` 或 `GM_V1_PUBLIC_BASE_URL`）。浏览器前端应使用 `fetch(url, { headers: { Authorization: "Bearer <API_KEY>" } })` 读取后转为 Blob URL，勿将密钥拼入 URL；PrismGate 桌面窗口内通过进程内桌面桥实现页内预览与受控保存，不向页面暴露主 Key。
- **子 API Key 权限范围**：`pgk-*` 子 Key 绑定的 `client_id` 仅用于队列调度分组与幂等键隔离，不提供跨子 Key 的任务/媒体租户隔离；所有有效未吊销子 Key 与主 Key 共享按随机 ID 读取 `/v1/assets/{id}` 及兼容旧入口 `/api/v1-gateway/assets/{id}` 的权限。幂等重放额外核对服务端主体，不能只靠相同 `client_id` 和 `Idempotency-Key` 重放其他 Key 的任务。同键冲突返回 409 后保持原键并核对已有任务。单用户控制台在人工确认后，用主 Key 和新键 `retry:<原任务ID>` 做历史重试的首次提交；这是新提交，随后同一重试键的再次确认才是重放。`client_id` 最长 128 字符，允许 64 位十六进制标识；绑定、请求头、历史预览和重试使用同一校验。历史接口只回传明确的客户端字段，不回传 `key_hash`、API Key 或内部主体标识。

### 调用示例

```bash
# 查看可用模型列表
curl -s http://127.0.0.1:18999/v1/models \
  -H "Authorization: Bearer YOUR_V1_API_KEY"

# 使用 auto/chat-best 发起流式对话
curl -N http://127.0.0.1:18999/v1/chat/completions \
  -H "Authorization: Bearer YOUR_V1_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "auto/chat-best",
    "stream": true,
    "messages": [{"role": "user", "content": "用一句话介绍 GatewayManager"}]
  }'
```

---

## 接入本机 MCP Server

`mcp_server.py` 零第三方依赖，自动读取 `data/settings.json` 中的 `v1_api_key`，提供 11 个工具：`list_models`、`generate_image`、`generate_video`、`generate_music`、`text_to_speech`、`transcribe_audio`、`get_capabilities`、`route_preview`、`get_analytics`、`get_task`、`cancel_task`。完整参数见 [docs/inventory.md](docs/inventory.md)。

在支持 MCP 的客户端配置中加入：

```json
{
  "mcpServers": {
    "gateway-manager": {
      "command": "python",
      "args": ["/path/to/GatewayManager/mcp_server.py"]
    }
  }
}
```

---

## 安全与隐私说明

- `GatewayManager` **仅设计用于本机回环地址（`127.0.0.1`）运行**，请勿直接暴露至公网。
- 所有密钥、账号配置、Cookie、任务数据库均位于 `.gitignore` 忽略清单中（如 `data/settings.json`、`data/accounts/account-profiles.json`、`data/databases/v1-tasks.db`）。
- 更多安全实践请查阅 [SECURITY.md](SECURITY.md)。

---

## 开发与贡献

- [贡献指南](CONTRIBUTING.md)涵盖本地环境、测试分层、调试与提交流程。
- [架构索引](docs/architecture.md)介绍模块边界和请求链路。[能力清单](docs/inventory.md)由源码与配置生成。
- [Agent 协作指南](AGENTS.md)说明自动化修改的边界与验收要求。

```powershell
python scripts/check.py
# 已安装 Playwright 和 Microsoft Edge 时，额外执行端到端测试
python scripts/check.py --e2e
```

---

## License

本项目基于 [MIT License](LICENSE) 开源。
