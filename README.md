<p align="center">
  <img src="./assets/logo.png" width="96" height="96" style="border-radius: 22px" alt="PrismGate Logo" />
</p>
<h1 align="center">PrismGate</h1>
<p align="center">
  <img src="https://img.shields.io/badge/version-3.0.0--beta.2-f05110?style=flat&amp;labelColor=17171c" alt="3.0.0-beta.2" />
</p>

PrismGate 是本机运行的多模态网关和桌面工作台。它把已安装插件提供的文本、图像、视频和音频能力汇总成 OpenAI 兼容接口，并提供 MCP 接入。适合需要在一台电脑上管理多个产品账号、给本机客户端或 Agent 提供统一调用入口的个人用户。

## Beta 状态

当前源码版本是 `3.0.0-beta.2`。桌面、后台、测试和发布流程使用 Node.js 24。测试期间接口和行为仍可能调整。

不能从旧 Python 版（2.x）自动升级，需要全新安装。旧版作品库可以只读打开，账号、密钥和未完成任务不会迁入。

## 主要功能

- **插件与市场**：安装官方插件、社区插件，以及本地目录、压缩包或 GitHub 链接。官方和已收录社区插件的索引使用 Ed25519 签名校验。
- **多账号调度**：同一产品可添加多个账号。请求按可用状态、档位、额度和空闲情况选择账号，并在可重试失败时切换。
- **路由策略**：配置 `group/*` 路由组，按手动、优先或会话策略转发。
- **任务与作品**：查看异步任务、预览本地媒体，并只读打开旧版作品库。
- **演练场**：在本机试用当前可用模型。在线试运行会向上游发送真实请求。
- **用量统计**：按时间窗口查看调用次数、成功率和耗时。
- **API 接入**：签发可撤销的 `pgk-` 子密钥，供本机客户端调用。
- **MCP**：通过 `desktop/mcp.mjs` 把本机网关暴露为 MCP 工具。
- **命令面板**：`Ctrl+K`（macOS 为 `⌘K`）搜索页面、宿主命令和插件命令。
- **主题和面板扩展**：安装声明式主题、面板和中间件插件。内置深色、浅色和跟随系统。

内置核心模块可在「插件 → 内置功能」逐项开关，也可用工作区预设一次切换。清单见 [docs/inventory.md](docs/inventory.md)。

## 安装与首次使用

当前便携包只提供 Windows x64。

1. 从 [GitHub Releases](https://github.com/prismgate-dev/PrismGate/releases) 选择目标版本。本版文件名为 `PrismGate-Desktop-v3.0.0-beta.2-windows-amd64.zip`。解压到可写的新目录，打开 `PrismGate.exe`。不需要单独安装 Node.js。
2. 打开「插件」，安装需要的官方或社区插件，再按插件说明登录或填写 API Key。
3. 在「API 接入」创建子密钥。默认网关地址是 `http://127.0.0.1:18998/v1`，实际端口以界面显示为准。
4. 需要 MCP 时，按「MCP 服务」页给出的命令和路径配置客户端。

便携包把数据写在解压目录的 `data/` 下。请保护该目录。关闭窗口默认隐藏到托盘。

旧版 `v1-tasks.db` 可在「任务与作品」只读打开。单次详情预览有大小限制，旧账号和密钥不会导入。

## OpenAI 兼容接口

客户端使用 Bearer 子密钥访问本机回环地址。先在「API 接入」签发密钥，再设置环境变量：

```powershell
$env:PRISMGATE_API_KEY = "<你的 pgk- 子密钥>"
curl.exe --fail-with-body "http://127.0.0.1:18998/v1/models" -H "Authorization: Bearer $env:PRISMGATE_API_KEY"
```

对话示例。PowerShell 会改写命令行里的 JSON 引号，因此先把正文写入临时文件：

```powershell
$json = '{"model":"<插件ID>/<模型名>","messages":[{"role":"user","content":"你好"}]}'
[System.IO.File]::WriteAllText("$env:TEMP\prismgate-chat.json", $json)
curl.exe --fail-with-body "http://127.0.0.1:18998/v1/chat/completions" `
  -H "Authorization: Bearer $env:PRISMGATE_API_KEY" `
  -H "Content-Type: application/json" `
  --data-binary "@$env:TEMP\prismgate-chat.json"
```

常用路径：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health`、`/healthz` | 探活，不需要密钥 |
| `GET` | `/v1/models` | 当前可用模型 |
| `POST` | `/v1/chat/completions` | 对话 |
| `POST` | `/v1/images/generations` | 同步生图 |
| `POST` | `/v1/images/tasks` | 异步生图 |
| `POST` | `/v1/videos` | 异步视频 |
| `POST` | `/v1/audio/tasks` | 异步音频任务 |
| `POST` | `/v1/audio/speech` | 语音合成 |
| `POST` | `/v1/audio/transcriptions` | 转写 |
| `GET` | `/v1/assets/:id` | 读取本密钥名下的本地资产 |

异步任务可用 `Idempotency-Key` 防止重复提交。结果待确认时先查原任务，不要换键重提。细节见 [架构说明](docs/architecture.md)。

## MCP 接入

MCP 进程只连接 `127.0.0.1`。推荐把子密钥放进仅当前用户可读的文件，再用环境变量指向该文件。

便携包：

```json
{
  "mcpServers": {
    "prismgate": {
      "command": "runtime/node.exe",
      "args": ["desktop/mcp.mjs"],
      "env": {
        "PRISMGATE_API_BASE": "http://127.0.0.1:18998",
        "PRISMGATE_API_KEY_FILE": "<子密钥文件路径>"
      }
    }
  }
}
```

源码或开发目录把 `command` 换成 `node`，工作目录为仓库根目录，参数为 `desktop/mcp.mjs`。

可用变量：

| 变量 | 作用 |
| --- | --- |
| `PRISMGATE_API_BASE` | 本机网关地址，默认 `http://127.0.0.1:18998` |
| `PRISMGATE_API_KEY` | 子密钥 |
| `PRISMGATE_API_KEY_FILE` | 只含子密钥的文件路径 |
| `PRISMGATE_BASE_URL` | `PRISMGATE_API_BASE` 的别名 |
| `GM_BASE_URL`、`GM_API_KEY`、`GM_API_KEY_FILE` | 旧名称，仍然可用 |

工具列表见 [docs/inventory.md](docs/inventory.md)。「MCP 服务」页可关闭整个 MCP，或分别关闭生图、生视频和音频类工具。

## 从源码构建

需要 Node.js 24。在仓库根目录执行：

```powershell
npm ci --prefix desktop
node desktop/node_modules/electron/install.js
npm run build
```

开发时可设置独立数据目录，避免碰到已有安装：

```powershell
$env:PRISMGATE_NEXT_HOME = "$env:TEMP\prismgate-dev-home"
$env:PRISMGATE_API_PORT = "0"
```

`PRISMGATE_API_PORT=0` 表示由系统分配端口。源码启动桌面见 [CONTRIBUTING.md](CONTRIBUTING.md)。

其他常用变量：`PRISMGATE_NEXT_HOME`（后台数据目录）、`PRISMGATE_API_PORT`（网关端口，默认 `18998`）、`PRISMGATE_DEV_PLUGINS`（本地开发插件目录）。完整列表以实现和 [架构说明](docs/architecture.md) 为准。

## 已知限制

- 不能从旧 Python 版（2.x）自动升级，需要全新安装。
- 更新前请等待异步任务完成。部分插件的在途任务只保存在内存，更新会丢失。
- 本地生成的图片和视频不会因为达到容量上限而自动清理。可在设置的存储页手动清理过期资产。
- HTTP 插件地址必须是 HTTPS，仅本机回环可用 HTTP。
- 插件真流式输出和后台自动续询尚未支持。异步任务需要客户端或界面查询进度。
- 便携包目前只有 Windows。

## 文档

- [架构说明](docs/architecture.md)
- [内置模块与 MCP 清单](docs/inventory.md)
- [插件开发指南](docs/plugin-development.md)
- [插件 SDK](packages/plugin-sdk/README.md)
- [参与开发](CONTRIBUTING.md)
- [安全说明](SECURITY.md)
- [变更日志](CHANGELOG.md)
- [协作规范](AGENTS.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)

插件开发步骤以插件开发指南和 SDK 说明为准。本 README 不重复那些细节。

## 许可证

[MIT](LICENSE)
