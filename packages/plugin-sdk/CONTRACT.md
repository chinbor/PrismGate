# PrismGate `protocolVersion: 1` 黑盒插件行为契约（CONTRACT）

> 本文件是面向外部插件开发者与 AI Agent 的**自包含公开行为契约**，随 `@prismgate/plugin-sdk` 一起分发。开发插件时仅消费本契约与 SDK 公开 API，**不需要也禁止查阅或修改 PrismGate 宿主源码**。

---

## 1. 清单（`prism-plugin.json`）与分发包（`package.json`）

- 编码：无 BOM UTF-8；单文件 ≤ 256 KiB；整包 ≤ 2 MiB；代码插件 `package.json.files` 最多 40 项（须含 `prism-plugin.json` 与入口文件；代码提供方还须含 `README.md`）。
- 版本：`package.json.version === prism-plugin.json.version`（三段数字 `x.y.z`）；`protocolVersion` 必须为数字 `1`。
- 形态（`pluginKind`，默认 `provider`）：`provider` | `theme` | `panel` | `middleware`。
- 能力（`capabilities`）：`text` | `image` | `video` | `music` | `speech` | `audio` | `transcribe` | `web` | `build`。
- 权限（`permissions`）：`network`（最多 16 个域名，支持 `*.example.com`，不带协议/端口）、`browser`（boolean）、`filesystem`（`none` | `plugin-data` | `host`）、`cli`（最多 8 个命令名）。未声明 `permissions` 的外部代码提供方将以完整本机权限运行并触发安全警告，`--strict` 会直接拦截。

---

## 2. 生命周期时序

```text
安装预览（只解析清单，不执行代码）
  → 启用 → 启动独立进程（代码插件 / 动态面板 / 中间件）
  → status(ctx)（热路径，只读本地缓存，禁阻塞外网或拉起浏览器）
  → 登录 / accounts(ctx, op, args) / syncWebAccount / deviceAuthStart+Poll
  → models(ctx, args) / refreshModels(ctx, args)
  → endpoint(ctx, { accountId })
  → execute(ctx, req)（首次提交 200/202 → 轮询带 req.task & req.remote → 终态）
  → cancel(ctx, { id })（可选）
  → 升级排空 drain（默认最长 90s） / 空闲回收（默认 120s，可由 keepAliveMs 最长延至 15min）
  → 卸载（若仍有在途或带 remote 的 unknown 任务，宿主会拒绝卸载）
```

---

## 3. 完整 RPC 与导出接口

### 3.1 代码提供方（`provider`）
支持两种等效导出写法（运行态宿主自动提供 `@prismgate/plugin-sdk` 虚拟模块解析，插件无需携带 `node_modules`）：
1. **标准 ESM 直接导入（推荐）**：`import { webProvider, failoverError } from '@prismgate/plugin-sdk'; export default webProvider({ ... });`
2. **工厂参数注入（兼容写法）**：`export default ({ provider, webProvider, buildCookieHeader, cookieMap, failoverError }) => webProvider({ ... });`

各厂商专属网页身份提取或签名算法一律由对应插件仓自包含维护，宿主与 SDK 不再提供任何厂商专属适配器。

| 方法 | 必填 | 说明 |
| --- | --- | --- |
| `status(ctx)` | 是 | 返回 `{ running: boolean, account: AccountSummary, id?, guides?, webUrl?, accountDriver?, usage?, defaultUrl?, supportsWebAuth? }`；禁阻塞 IO |
| `accounts(ctx, op, args)` | 是 | 账号管理操作，标准 `op` 闭集：`accounts`（列表）、`addAccount`、`updateAccount`、`toggleAccount`、`removeAccount`、`sync`、`revealIdentity`（设备授权类可额外支持 `login`、`poll`、`submitCode`） |
| `models(ctx, args?)` | 是 | 返回 `ModelInfo[]`，`args` 可含 `{ accountId?, pausedAccountIds?, force? }` |
| `refreshModels(ctx, args?)` | 否 | 强制刷新模型目录 |
| `endpoint(ctx, { accountId })` | 否 | 返回 `{ execution: 'plugin', accountId, ... }`（走插件 `execute`）或 `{ execution: 'openai-http', accountId, baseUrl, apiKey }`（由宿主转发） |
| `execute(ctx, req)` | 否 | 执行同步/异步推理或轮询（详见第 4 节） |
| `cancel(ctx, { id })` | 否 | 取消指定任务 |
| `syncWebAccount(ctx, args)` | 否 | 同步网页登录会话与 Cookie |
| `webAuthConfig(ctx?)` | 否 | 返回 `{ webUrl?, cookieDomains, requiredCookies, externalBrowserAuth? }` |
| `deviceAuthStart(ctx, args?)` | 否 | `accountDriver: 'device-oauth'` 发起设备授权，返回授权码/验证链接 |
| `deviceAuthPoll(ctx, args?)` | 否 | `accountDriver: 'device-oauth'` 轮询设备授权状态 |
| `onEvent(ctx, event)` | 否 | 订阅 `contributes.events` 中的脱敏系统事件（单次默认超时 5s） |

### 3.2 动态面板（`panel` + `entry: "index.mjs"`）
- 导出 `panelQuery(ctx, args) => PluginPanelSchema`（1–24 个块：`notice` / `stats` / `kv` / `table` / `markdown` / `actions` / `form`）
- 导出 `panelAction(ctx, { actionId, payload }) => { ok, schema?, ... }`

### 3.3 中间件（`middleware` + `entry: "index.mjs"`）
- 导出 `middleware(ctx, hook, payload)`，`hook` 为 `pre-route` | `pre-generate` | `post-generate` | `on-task-error`（默认超时 1.5s，上限 5s；失败暂停 30s；不可改写受保护的模型/账号/计费/幂等字段）。

---

## 4. `execute(ctx, req)` 同步与异步信封

### 请求字段（`req`）
- `model`：目标模型 ID（不含插件前缀）
- `kind`：请求类别（`chat` | `image` | `video` | `audio` | `transcribe`）
- `accountId` / `profileId` / `revision` / `webRevision`：宿主选定的账号上下文（插件不得私自换号）
- `body`：标准化请求正文（仅首次提交传入）
- `runId`：本次本地任务/运行标识（可选）
- `task` / `remote`：**当 `req.task` 有值时表示轮询已有任务**，插件必须只用 `req.remote` 查询原上游任务，严禁重新提交！

### 响应字段（`PluginExecuteResult`）
- **同步成功**：`{ status: 200, body: { ... } }`
- **异步受理**：`{ status: 202, state: 'processing', remote: '<非空上游任务号>', keepAliveMs?: 720000, body: { status: 'processing' } }`
  - `remote` 必须是可恢复的非空字符串（不能是 `.` 或 `..`）。
  - `keepAliveMs` 仅在首次 202 响应生效，上限 15 分钟，轮询不续期。
- **异步终态**：`{ status: 200, state: 'succeeded' | 'failed' | 'cancelled', body: { ... } }`
- **状态未知**：`{ status: 200, state: 'unknown', remote?: '...', body: { ... } }`（禁止自动重提）
- **会话失效信号**：`markSessionFailure: 'expired' | 'verification' | 'network' | 'error'`

---

## 5. 故障转移与错误码契约

| 场景 | 插件应返回 | 宿主行为 |
| --- | --- | --- |
| 明确未受理限流 / 权限拒绝（重放安全） | `failoverError({ status: 429 \| 403, cooldownScope: 'model' \| 'account', retryAfterMs: 60000 })` | 按 `cooldownScope` 冷却并切号重试 |
| 已受理、带任何任务号/输出/不确定信号 | **禁止返回 `retryable: true`**；显式 `retryable: false` 或返回 `202` / `unknown` | **受理证据优先于 429 与 `retryable: true`**，宿主严禁换号重提 |
| 网页会话变更冲突 | `status: 409`, `body: { code: 'WEB_SESSION_CHANGED', retryable: false }` | 提示刷新会话，不盲目重发 |
| 账号额度耗尽 | 账号 `quotaState: 'exhausted'` 或单分项 `enforcement: 'hard'` | 调度器跳过该账号 |

### CLI 校验错误码（`prismgate check --json`）
- `PG_PACKAGE_HEADER_INVALID`：`package.json` 包名/版本/`prismGate.manifest` 或 `protocolVersion` 非法
- `PG_MANIFEST_IDENTITY_INVALID`：插件 `id` 或 `name` 非法/命中保留字
- `PG_MANIFEST_UNKNOWN_FIELD`：清单包含当前形态不支持的顶层字段
- `PG_MANIFEST_CAPABILITIES_INVALID`：`capabilities` 为空、重复或含未定义能力
- `PG_MANIFEST_FILES_INVALID`：代码插件 `package.json.files` 缺失必需文件或超限
- `PG_HTTP_MANIFEST_INVALID`：声明式 HTTP 插件 `adapter`/`runtime` 配置非法

---

## 6. 公开原语速查（不改宿主完成复杂交互）

| 需求 | 使用的公开原语 |
| --- | --- |
| 登录凭据、下拉选模板、开关、数字/长文本附加项 | `accountPrompt.extraFields`（支持 `string` / `password` / `number` / `boolean` / `select` / `textarea`，持久化到 `account.meta`） |
| 插件级全局设置 | `configSchema` / `contributes.settings`（`boolean` / `string` / `color` / `number` / `select`） |
| 账号余额、配额、状态说明展示 | `AccountInfo.metrics[]` + `quotas[]` + `note`（历史算力字段已废弃，禁止依赖或扩增） |
| 多步运维、实例管理、探测初始化等复杂交互 | 插件自带动态面板（`panelQuery` + `panelAction`） |

---

## 7. 协议缺口上报协议（`PROTOCOL_GAP.md`）

当你在黑盒开发插件时认为上述公开原语无法满足需求，**严禁修改或假设宿主源码**。唯一合法动作是在插件仓库根目录生成 `PROTOCOL_GAP.md` 并**立即停止**：

```yaml
kind: prismgate.protocol-gap
protocolVersion: 1
pluginId: <你的插件ID>
pluginKind: provider | panel | middleware | theme
goal: <一句话产品目标>
attemptedPrimitives:
  - accountPrompt.extraFields
  - configSchema
  - panelQuery/panelAction
  - metrics/quotas
whyInsufficient: <引用本契约条款号，不得引用宿主源码路径>
neededCapability: <需要的通用能力，禁止出现厂商名或宿主内部函数名>
generality: <还有哪 2-3 个不同品类插件共同需要；若仅本品类则填“仅本品类，不满足 3 次法则”>
repro:
  fixture: <最小清单与调用序列>
  expected: <期望契约行为>
  actual: <prismgate check / prismgate test 实际输出>
stop: true
```
