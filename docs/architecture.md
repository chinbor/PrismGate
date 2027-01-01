# PrismGate 架构

本文描述 `3.0.0-beta.2` 的当前实现。产品插件不在本仓库的 `plugins/` 中维护，由市场安装。内置核心模块清单见 [inventory.md](inventory.md)。

## 整体结构

```mermaid
flowchart TB
  UI["desktop React 界面"] --> Preload["preload 受控 IPC"]
  Preload --> Main["Electron 主进程"]
  Main --> Tray["托盘 / 网页会话"]
  Main --> RPC["管理 RPC 127.0.0.1 随机端口"]
  Client["本机客户端 / MCP"] --> API["网关 127.0.0.1:18998"]
  RPC --> GW["packages/gateway"]
  API --> GW
  GW --> Host["PluginHost 独立插件进程"]
  Host --> Plugins["已安装 / 热覆盖 / 开发挂载插件"]
  GW --> Store["gate.sqlite / tasks.db / assets"]
  UI --> SharedUI["packages/ui"]
  Host --> SDK["packages/plugin-sdk"]
```

| 路径 | 职责 |
| --- | --- |
| `packages/gateway/` | 纯 Node 网关：路由、执行、调度、插件宿主、存储、更新 |
| `desktop/` | Electron 主进程、托盘、preload、React 界面、MCP 入口 |
| `packages/plugin-sdk/` | 插件协议、校验、脚手架和测试辅助 |
| `packages/ui/` | 主题和基础 React 组件 |
| `plugins/core-*` | 9 个内置核心模块的展示清单 |
| `scripts/` | 清单生成、官方插件拉取、源码打包、插件开发辅助 |

网关模块：`service.ts` 生命周期与 RPC；`routes.ts` 对外 HTTP；`executor.ts` 任务与子密钥；`account-scheduler.ts`、`entitlements.ts`、`health.ts` 调度；`plugin-host.ts`、`plugin-registry.ts` 插件加载；`code-install.ts`、`packages.ts` 安装与市场；`core-plugins.ts`、`event-bus.ts` 内置模块与事件；`task-checkpoint.ts` 检查点；`storage-manager.ts` 存储治理；`app-updater.ts`、`registry-client.ts` 更新与签名索引；`redaction.ts` 脱敏；`media-preview.ts` 受控预览；`dev-plugins.ts` 开发挂载；`changelog.ts` 变更日志截取；`analytics.ts`、`archive.ts` 统计与旧库只读。

## 进程模型

1. **Electron 桌面**：主进程负责窗口、托盘、文件选择和隔离网页会话。渲染进程只通过 preload 调用受控 IPC。便携包把 `userData` 设为解压目录下的 `data/desktop`。
2. **独立后台**：主进程拉起 Node 进程运行 `service.cjs`。后台用 `service.lock.sqlite` 保证同一数据目录只有一个实例。管理接口监听 `127.0.0.1` 随机端口，令牌写在 `runtime.json`。对外网关默认 `127.0.0.1:18998`。
3. **插件进程**。代码插件、中间件和动态面板在独立 Node 子进程中通过 JSON-RPC 2.0 通信。默认空闲约 120 秒后退出。初次受理的异步任务可申请最长 15 分钟的保活期，轮询不延长该期限。HTTP 声明式插件由宿主直接转发，不拉起插件进程。
4. **MCP**：客户端启动 `desktop/mcp.mjs`，再用子密钥访问本机网关。

关闭窗口默认隐藏到托盘，后台继续运行。完全退出会停止已验证的后台进程。

## 一次请求的完整流程

1. 客户端向网关发送带 Bearer 子密钥的请求。带 `Origin` 的请求会被拒绝。
2. 网关校验子密钥哈希，得到调用方身份。
3. 若带 `Idempotency-Key` 且命中已有异步任务，直接返回该任务当前状态。
4. 新的生成请求依次执行 `pre-route`、`pre-generate` 钩子。
5. 按模型名解析目标：直连 `插件ID/模型名`、`auto/*` 或 `group/*`。
6. 在候选账号中选出可用账号，必要时按可重试失败切换。
7. 执行路径是插件 `execute`，或宿主向 HTTP 插件转发。
8. 异步任务先写入 `tasks.db`，再提交上游。成功后的媒体尽量落到 `assets/`。
9. 终态触发 `post-generate` 或 `on-task-error`，并向订阅插件发布任务事件。

`GET /v1/models` 只返回当前在线路由能解析的模型。插件声明的类别不代表该模型已经实测可用。

## 账号调度与路由

`AccountScheduler` 维护账号状态：`active`、`refreshing`、`expired`、`verification`、`cooldown`、`backoff`。额度状态为 `ok`、`low`、`exhausted`、`unknown`。

选号会排除停用、过期、验证中、冷却中和档位不够的账号，再按健康度和空闲情况排序。默认同产品并发上限为 1，全局为 2。插件应把上游限流、登录失效和验证要求翻译成协议信号；已受理的异步任务不得标成可重试。

路由组策略为 `manual`、`priority`、`session`。关闭 `core.routes` 后，`group/*` 不可用，直连模型仍可用。

已受理的异步查询绑定原账号和原上游编号，不跨号查询。

## 任务状态与检查点恢复

任务状态包括 `submitting`、`queued`、`running`、`processing`、`succeeded`、`failed`、`cancelled`、`unknown`。

异步任务在上游返回远端编号后写入 `task_checkpoints`。启动时 `reconcileTaskCheckpoints` 会：

- 丢掉与当前任务不匹配的检查点
- 把检查点中的远端编号补回任务
- 把仍停在 `submitting`、或 `running` 且没有远端编号的任务标为 `unknown` 或 `processing`

`unknown` 不会自动重提。界面和客户端需要按本地任务编号查询。后台没有自动续询循环。

插件进程里的在途 RPC 只存在内存。进程退出或应用更新后，这些调用会失败，需要先核对任务状态。

## 防重复提交

首次异步提交遇到 HTTP 429 且有受理迹象时，宿主保留原任务。只有明确字段中的唯一可信编号才能用于续查。状态未知时，调用方应保存本地任务号并按原任务查询，避免再次提交。

`POST /v1/images/tasks`、`/v1/videos`、`/v1/audio/tasks`、`/v1/audio/transcriptions` 支持可选 `Idempotency-Key`，最长 256 字符。键按子密钥隔离，随任务记录保留。

同一键、同一路径和同一 JSON 正文返回当前任务。对象键顺序不影响比较。不同正文返回 409。`unknown` 不自动重发，换键可能产生第二次上游调用。

提交前可用原密钥读取 `GET /api/v1-gateway/capabilities`，其中 `taskContract.idempotency.scopeId` 是当前库和当前调用方的范围标识。按键核对接口为：

- `GET /v1/idempotency/lookup`
- `POST /v1/idempotency/cancel`
- `POST /v1/idempotency/tasks/{id}/cancel`

这些接口需要原 Bearer、`X-Prism-Scope`、`Idempotency-Key` 和 `endpoint`。缺少范围返回 428，范围不符返回 409。

`tasks.db` 与 `tasks-continuity.db` 共同保存范围检查点。路径、文件身份或检查点不一致时会轮换范围。恢复或克隆数据目录后，首次启动可设置 `PRISMGATE_RESET_SCOPE=1`。整机快照同时回滚这两个文件时，本地无法识别，应人工核对，不要自动重提。

`POST /v1/tasks/{id}/cancel` 只允许同一调用方取消 `queued`、`running`、`processing`。取消不保证上游停止或退费。

## 插件生命周期

运行时目录按 `dev > override > installed > builtin` 解析。本仓库当前不附带产品插件基线，官方插件通过市场安装。

1. **安装**：预览 npm、GitHub 或本地包，核对来源和摘要后再写入 `installed-plugins/`。发现和预览不执行第三方脚本。同名但来源仓库、来源类型或包名变化会被拒绝，需先卸载。
2. **热升级排空**：替换代码插件前先 `drain`。默认最多等待 90 秒，让在途请求结束，再启动新版本。
3. **回滚**：升级前保留上一版本，并最多归档 5 份历史快照。新版本启动自检失败时恢复上一健康版本。也可回滚到指定快照。
4. **卸载**：排空并停止进程，删除安装记录。若该插件仍有提交中、处理中或结果未知且带远端编号的任务，卸载会被拒绝，避免失去查询能力。这类未知任务仍可按原远端编号继续查询或取消；任务结束或取消后再卸载。任务库无法读取时也会拒绝卸载。已写入的账号数据按现有卸载路径处理，不保证插件目录外的上游状态被撤销。

开发挂载使用 `PRISMGATE_DEV_PLUGINS` 或仓库根目录 `.prismgate-dev.json`。Windows 路径按分号、逗号或换行分隔。开发目录变更会防抖热重载。开发挂载中的插件不能走普通安装管理。

## contributes 与事件总线

插件可在清单中声明 `contributes.views`、`commands`、`settings`、`events`、`mediaResolvers`。面板清单里的 `panel` 会补成视图。桌面根据目录中的面板、主题和命令渲染扩展入口。

系统事件：

- `account.changed`
- `quota.changed`
- `task.started`
- `task.finished`
- `task.failed`
- `theme.changed`
- `plugin.lifecycle`

事件总线先做字段脱敏，再异步发给声明了对应事件的代码插件。单个订阅默认 5 秒超时。HTTP 插件和 `node-stdio` 包不接收这些事件。

## 四阶段中间件

钩子阶段为 `pre-route`、`pre-generate`、`post-generate`、`on-task-error`。查询已有任务进度时不再走生成前钩子。

中间件在独立进程中执行，默认超时 1.5 秒，上限 5 秒。失败后该中间件暂停 30 秒。补丁不能改写模型、账号、报价和幂等键等受保护字段。

## 命令面板与视图注册

核心页面由 `desktop/src/workbench/kernel.ts` 的视图表登记：概览、插件、路由策略、任务与作品、用量统计、API 接入、设置、演练场、MCP 服务。插件页和设置页始终可用。

内置模块启用后注册对应标签和「打开某页」命令。命令面板合并宿主命令、核心命令和已启用插件的 `contributes.commands`。快捷键是 `Ctrl+K` 或 `⌘K`。

声明式面板按 `panel.group` 和 `order` 进入工作区、管理或扩展分组。动态面板通过插件进程查询和执行动作。

## 存储与数据目录

后台目录由 `PRISMGATE_NEXT_HOME` 决定。桌面启动时会把它设为 `userData/service`。

| 文件或目录 | 内容 |
| --- | --- |
| `gate.sqlite` | 插件、账号、分组、偏好、核心模块开关 |
| `tasks.db` | 子密钥哈希、任务、资产索引 |
| `tasks-continuity.db` | 幂等范围检查点 |
| `assets/` | 本地落盘媒体 |
| `installed-plugins/` | 已安装插件及回滚快照 |
| `plugin-data/<id>/` | 声明了 `plugin-data` 写权限的插件目录 |
| `runtime.json` | 管理端口、令牌和进程号 |
| `web-bridge.json` | 网页桥端口和主令牌 |

`StorageManager` 可清理浏览器缓存、孤儿分区，并在手动操作时按默认 1 GiB / 30 天清理过期资产。后台自动维护只处理分区缓存，不按容量上限删除生成的图片和视频。有进行中的请求时会跳过自动维护。

本地资产通过 `/v1/assets/:id` 读取，支持 Range。预览代理会拦截私网地址，并按内容识别类型。

旧版 `v1-tasks.db` 只能由用户明确选择后只读打开，不进入公共 HTTP 路由。

## 更新链路

桌面检查 GitHub Releases。当前版本带预发布号时，改为读取 Release 列表，并忽略草稿。只接受 `PrismGate-Desktop-v<version>-windows-amd64.zip`。下载地址限制在 GitHub 相关域名；测试可允许本机 HTTP。

自动更新必须拿到 `SHA256SUMS.txt` 并校验摘要；缺少该文件、下载失败或找不到对应条目时，禁止应用更新。更新说明优先使用 Release 正文，否则按标签读取 `CHANGELOG.md`，用 `extractChangelogRange` 截取版本区间。标题必须能被解析成版本号，例如 `## v3.0.0-beta.1 — 2027-01-02`。

应用更新前会要求后台空闲。仍有执行中的请求时中止更新。更新脚本替换程序文件，并保留 `data` 等数据目录。

## 签名插件索引

官方插件和已收录的社区插件元数据都来自签名注册表。默认依次尝试：

- `https://prismgate-dev.github.io/plugin-registry/registry.json`
- `https://cdn.jsdelivr.net/gh/prismgate-dev/plugin-registry@gh-pages/registry.json`

可用 `PRISMGATE_REGISTRY_URL` 指定镜像，必须是 HTTPS 或本机回环。客户端拉取同路径 `.sig`，用内置 Ed25519 公钥校验原始字节和 SHA-256。可用 `PRISMGATE_REGISTRY_PUBLIC_KEY` 覆盖公钥。签名缺失或校验失败即拒绝。

社区列表优先使用签名索引里的 `community` 条目。索引不可用或没有可用社区条目时，才回退到 GitHub `topic:prismgate-plugin` 搜索。两种来源的普通社区插件都未经人工审核。构建期可用 `node scripts/fetch-official-plugins.mjs` 拉取并校验官方插件文件。

## 安全边界

详见 [SECURITY.md](../SECURITY.md)。要点：

- 只监听本机回环。
- 客户端用可撤销子密钥，管理面用随机令牌。
- 未声明权限的代码插件以完整本机权限运行。
- `--permission` 不是通用沙箱。
- 诊断输出会脱敏，正常业务输出不会。

## 本机只读契约

带子密钥访问 `GET /v1/models` 或 `GET /api/v1-gateway/capabilities` 时，模型对象包含费用和额度字段。当前没有经核验的费用上限时，默认返回未知：

```json
{
  "billing": {"costType":"unknown","worstCaseCents":null,"currency":null,"source":null,"asOf":null},
  "quota": {"remaining":null,"unit":null,"source":null,"asOf":null}
}
```

`null` 表示未知，不能当成免费或无限额。`GET /api/v1-gateway/analytics?days=30` 只统计当前子密钥，窗口为 1 至 365 天。

## 隔离回环联调

只给由测试启动器控制的本地模拟服务使用。设置独立临时 `PRISMGATE_NEXT_HOME`，并在启动后台时传入 `PRISMGATE_LOOPBACK_QUOTE`。每次重启都需提供。`declaration` 必须来自操作者独立核验的测试夹具常量，禁止从模型发现、第三方清单或请求体自动复制。

```js
import { createHash } from 'node:crypto';
const env = {
  PRISMGATE_NEXT_HOME: gateHome,
  PRISMGATE_LOOPBACK_QUOTE: JSON.stringify({
    pluginId, modelId, category: 'image', baseUrl: upstream.baseUrl,
    apiKeySha256: createHash('sha256').update(upstreamTestKey).digest('hex'),
    expiresAt: Date.now() + 600_000,
    billing: declaration.billing, quota: declaration.quota,
  }),
};
```

仅允许 openai-http，精确匹配 `http://127.0.0.1:端口/v1`、插件 ID、未加前缀的模型 ID、类型和上游测试账号指纹。`expiresAt` 是毫秒时间戳，最多向前 15 分钟。费用必须是 `free`、`0`、`USD`。剩余额度必须为非负安全整数，单位为 `images` 或 `videos`。`billing` 和 `quota` 均需携带与测试夹具一致的 `source` 和 `asOf`。该配置只用于目录联调，不能证明任意本地转发服务免费，也不会限制上游扣费。

绑定报价目前只为上述受控回环夹具签发。`POST /api/v1-gateway/route-preview` 在证据充分时返回短时 `quoteToken`，提交时带 `X-Prism-Quote`。真实渠道没有可信上限时拒绝。普通不带报价的请求仍是兼容接口，不提供这层保护。
