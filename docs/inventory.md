# PrismGate 离线能力清单

运行 `node scripts/generate-inventory.mjs` 更新。本表列出宿主内置核心模块。产品插件由市场安装，不随本仓库源码分发。

| 模块 | 标识 | 分类 | 默认启用 | 说明 |
| --- | --- | --- | --- | --- |
| API 接入 | `core.access` | 管理 | 是 | 管理 OpenAI 兼容网关地址、子密钥签发与客户端接入示例。 |
| 用量统计 | `core.analytics` | 管理 | 是 | 按时间统计模型调用次数、成功率与平均耗时。 |
| 配置与快照备份 | `core.backup` | 系统 | 是 | 管理配置快照、备份与旧版数据迁移。 |
| MCP & Skills | `core.mcp` | 协议 | 是 | 为外部 AI Agent 提供一键安装的 Agent Skill 与本机 MCP 工具接入配置。 |
| 工作台概览 | `core.overview` | 工作区 | 是 | 展示运行状态、网关地址、可用账号与近期任务。 |
| 多模态演练场 | `core.playground` | 工作区 | 是 | 在本机网关试用文本、图像、视频与音频模型。 |
| 路由策略 | `core.routes` | 工作区 | 是 | 配置多模型容灾队列、优先级回退与路由预检。 |
| 存储治理 | `core.storage` | 系统 | 是 | 管理隔离浏览器缓存、孤儿目录回收、资产配额与 SQLite 空间压缩。 |
| 任务与作品 | `core.tasks` | 工作区 | 是 | 查看历史生成任务、媒体预览与作品归档。 |

## MCP 工具

- `list_models`
- `generate_image`
- `generate_video`
- `generate_music`
- `text_to_speech`
- `transcribe_audio`
- `get_capabilities`
- `route_preview`
- `get_analytics`
- `get_task`
- `cancel_task`
