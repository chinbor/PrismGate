# PrismGate 插件开发与发布

适用于 **PrismGate 3.0.0-beta.2**（`protocolVersion: 1`）。**外部插件开发完全黑盒，不需要查阅或修改 PrismGate 宿主源码。**

- **完整公开行为契约**（生命周期、RPC 全表、`execute` 信封、错误码与 `PROTOCOL_GAP.md` 缺口上报协议）：见 [CONTRACT.md](../packages/plugin-sdk/CONTRACT.md)。
- **仓外独立开发（推荐）**：在宿主侧运行 `npm run plugin:pack-sdk` 打出 `@prismgate/plugin-sdk` `.tgz` 包，在独立插件仓安装后直接使用 `npx prismgate new | check | test | serve`，无需克隆宿主源码。
- **本仓快捷命令**：以下 PowerShell 示例也可在 PrismGate 仓库根目录通过 `npm run plugin:*` 直接运行。

## 先跑一个动态面板

这个例子在临时目录创建「雾灯台」，无需安装桌面依赖、注册账号或调用上游。后续命令沿用同一终端里的 `$lab`。

```powershell
$lab = Join-Path ([IO.Path]::GetTempPath()) ("mist-desk-" + [guid]::NewGuid())
npm run plugin:new -- mist-desk --template panel-dynamic --name "雾灯台" --dir "$lab"
npm run plugin:check -- "$lab" --strict --security --json
npm run plugin:test -- "$lab" --strict --security
npm test --prefix "$lab"
npm run plugin:dev -- "$lab"
```

看到 `ok: true` 和标题为「雾灯台」的 `schema` 就跑通了。改一下 `index.mjs` 中的提示文字，再执行最后一行。这个命令会在当前进程加载代码，只对自己编写或已审查的目录使用。它检查各模板的入口，动态面板会实际调用一次 `panelQuery`，不会启动桌面。

要在界面里看效果，可从「插件 → 安装插件 → 本地目录」选择 `$lab`，核对预览后安装并启用。频繁修改时用下文的开发挂载，避免反复安装。要长期开发，请把生成的目录移到自己的源码仓库，更新 `$lab`。

脚手架默认不写 `minHostVersion`。面向本 Beta 时，请在 `prism-plugin.json` 补上 `"minHostVersion": "3.0.0-beta.1"` 或实际兼容的更低版本。

## 选模板

`--dir` 指向尚不存在的目录，父目录需已存在。`--name` 设显示名，`--family` 设分组名称。省略 `--template` 默认生成 `http`。HTTP 模板可用 `--baseUrl` 指定接口根地址。

| `--template` | `pluginKind` | 适合的任务和入口 |
| --- | --- | --- |
| `http` | `provider` | 接入兼容 OpenAI 的 HTTP 服务。用 `--baseUrl` 指定接口根地址，宿主负责转发，无代码入口 |
| `web` | `provider` | 需要自定义登录、模型发现或执行协议。用 `index.mjs` 的 `webProvider` 工厂起步 |
| `theme` | `theme` | 在清单里定义配色、明暗变体和特效，无代码入口 |
| `panel` | `panel` | 展示固定说明、指标和表格，直接编辑 `panel.schema` |
| `panel-dynamic` | `panel` | 需要刷新、按钮或表单。`index.mjs` 导出 `panelQuery` 和按需实现的 `panelAction`。`dynamic-panel` 是别名 |
| `middleware` | `middleware` | 要观察调用或修改允许变更的正文。`index.mjs` 导出 `middleware` |

模板生成的地址、会话条件和模拟返回值仅用于演示。发布前换成自己的实现，删除会把上游失败伪装成成功的示例回显。**此版本不支持插件流式输出**，请返回完整结果。

## 写清单

`package.json` 描述分发包，`prism-plugin.json` 描述插件契约。两份文件使用无 BOM 的 UTF-8。只写对应形态支持的字段，检查器会拒绝未知顶层字段。规则见 [清单检查器](../packages/plugin-sdk/check.mjs)、[字段校验](../packages/plugin-sdk/validation.mjs) 和 [类型声明](../packages/plugin-sdk/index.d.ts)。

| 字段 | 约定 |
| --- | --- |
| `package.json` | 使用小写包名，保留 `prismGate.manifest` 指向 `./prism-plugin.json`。社区包不要使用 `@prismgate/` 作用域 |
| `id`、`name`、`family` | ID 以小写字母开头，含小写字母、数字或连字符，共 2–63 位。避开 `auto`、`group`、适配器名和系统保留名。显示名非空且最多 48 字符，`family` 可选 |
| `version`、`protocolVersion` | 两份文件的 `version` 相同，使用三段数字，如 `1.0.0`。插件清单的 `protocolVersion` 写数字 `1` |
| `pluginKind`、`minHostVersion` | 省略形态时按 `provider` 处理。最低宿主版本写单个版本号，可含预发布后缀，不写 `v` 或版本范围 |
| `summary`、`notices`、`riskNote` | 简介最多 400 字符，注意事项最多 20 条、每条最多 400 字符，风险提示最多 48 字符 |
| `usage` | 使用说明包含 `summary` 和 1–8 条 `steps`，可加 `note`。每项最多 400 字符的纯文本 |
| `panelIcon`、`prerequisites` | 前者为图标标识。后者最多 8 项，每项含 `kind`（`cli` 或 `env`）和 `name`，可加 `label`、`hint`、`optional`。仅 CLI 可加 `versionArgs`、`install`、`registry`、`postInstallHint` |

**版本陷阱**　`3.0.0-beta.1` 早于正式版 `3.0.0`。把 `minHostVersion` 写成 `3.0.0` 会被这个 Beta 拒绝。面向本版请写 `3.0.0-beta.1` 或实际兼容的更低版本。CLI 校验格式通过，仍要在目标宿主验证兼容性。

### 包含哪些文件

- 在 `package.json` 的 `files` 逐项列相对路径。代码插件最多 40 项，必须含 `prism-plugin.json` 和入口，代码提供方还必须列入 `README.md`。宿主另计 `package.json`。不要依赖开发目录中未分发的模块。
- 社区代码包使用 `.mjs`、`.json`、`.md`、`.svg`、`.ipynb`。路径用 `/`，最多三段（含文件名），禁止越界、符号链接、`node_modules` 和大小写重复。单文件最大 256 KiB，整包最大 2 MiB。`icon.svg` 最大 16 KiB，不含脚本、事件属性或外链。
- 声明式包只放静态文件。脚手架附带的 `check.mjs`、`validation.mjs` 和 `plugin.test.mjs` 供本地开发使用，保留在源码仓库即可。

### 权限与安装风险

**未声明 `permissions` 的外部代码提供方会触发「未声明权限，将以完整本机权限运行」警告，并以当前用户的完整本机权限运行。** 中间件、动态面板和 `node-stdio` 即使未声明权限，宿主仍以受限进程启动；扫描会提示未声明权限，但不会写成完整本机权限。严格校验会拒绝缺少声明的代码插件。独立进程主要隔离故障，扫描通过也不等于安全。

| `permissions` 字段 | 取值与用途 |
| --- | --- |
| `network` | 最多 16 个域名，每项最长 128 字符，可用 `*.mist.example`。不写协议、端口或路径。非空时网页桥会校验 `webFetch` 和 `webEval` 请求目标，受限代码插件进程内也会对 `globalThis.fetch` 启用域名白名单守卫（不拦截原生 socket / `node:http`） |
| `browser` | 布尔值，声明是否需要浏览器能力 |
| `filesystem` | `none`、`plugin-data` 或 `host`。只需保存少量状态时优先用 `ctx.store` |
| `cli` | 最多 8 个命令名，每项最长 48 字符。环境依赖的探测声明不会代替权限声明 |

只申请实际需要的权限。外部代码提供方声明了权限、未要求 `host` 文件系统且没有 CLI 命令时，宿主以 Node 权限模式限制文件访问，`plugin-data` 允许写入专属目录。动态面板和中间件始终走受限启动路径。不要把域名和命令声明当成对任意网络请求或进程行为的强制过滤。权限与进程生命周期契约见 [CONTRACT.md](../packages/plugin-sdk/CONTRACT.md#1-清单prism-pluginjson与分发包packagejson)。

## 实现四种形态

### Provider

`capabilities` 必须非空、不重复，允许 `text`、`image`、`video`、`music`、`speech`、`audio`、`transcribe`、`web`、`build`。语音合成和转写模型的 `category` 分别用 `speech` 和 `transcribe`。`service` 是可选服务标识。

**HTTP 提供方**将 `adapter` 和 `runtime.type` 都设为 `openai-http`，用 `accountDriver: "api-key"`，不写 `entry`。`runtime.baseUrl` 最多 300 字符，不能带凭据、查询参数或片段。**远端必须使用 HTTPS，只有本机回环 `localhost`、`127.0.0.1`、`[::1]` 可用 HTTP，局域网 HTTP 会被拒绝。** 市场严格校验连回环也要求 HTTPS。

**代码提供方**用与 `id` 相同的 `adapter`，`entry` 写 `index.mjs`，不写 `runtime`。保留模板的默认导出工厂，让宿主注入 `webProvider` 等工具。配置 `webUrl` 与 `requiredCookies`，用 `discoverModels(ctx, account)` 返回模型列表，`execute(ctx, req)` 返回 `status` 和 `body`。按需实现 `extractSession` 与只读的 `readAccountInfo`。`status` 只读本地状态，避免启动浏览器或等待外网。

认证和执行分别决定。`accountDriver` 描述如何接入账号，代码提供方支持 `web`、`web+api-key`、`api-key`、`device-oauth`。自定义提供方的 `endpoint(ctx, { accountId })` 为选定账号返回执行方式，`execution` 不写在清单里。

| `endpoint` 返回值 | 宿主行为 |
| --- | --- |
| `execution: "plugin"` 和 `accountId` | 调用插件的 `execute`。API Key 或设备授权也能用自定义执行协议 |
| `execution: "openai-http"`、`accountId`、`baseUrl`、`apiKey` | 宿主向上游转发。密钥只在内部传递 |

旧接口的 `mode: "web"` 和 `mode: "stdio"` 仍走插件执行。不要更换宿主选定的账号。`accountPrompt`、`identityMissingHint`、`creditsDisplay` 可调整账号页文案，其中 API Key 提供方可通过 `accountPrompt.labelField`、`secretField`、`hideBaseUrl` 与 `extraFields`（支持 `string`、`password`、`number`、`boolean`、`select`、`textarea` 六种通用基础字段，值以平面字符串持久化到账号级 `account.meta`，`password` 在账号卡片上脱敏展示）自定义登录表单；超出静态表单的复杂交互应由插件动态面板承担，不再扩展宿主专用入口。`tiers` 用 `id` 和数值 `rank` 声明档位。`quotas` 分项默认只展示。要阻止超额调用须用 `enforcement: "hard"` 并指定模型或模态范围，整号耗尽用 `quotaState: "exhausted"`。

脚手架 `npm run plugin:new` 会在插件源码目录自动生成 `AGENTS.md`、`CLAUDE.md` 与 `GEMINI.md`（不打入分发包 `files`），提醒各类 AI Agent 在黑盒边界内仅消费公开 `protocolVersion: 1` 开发，不假设也不修改宿主代码。

需要借用隔离会话预览媒体时，用提供方顶层 `mediaHosts` 指定域名，格式同 `permissions.network`。仅在未声明时回退到 `permissions.network`。`contributes.mediaResolvers` 是贡献目录中的名称列表，不能代替预览域名授权。

### Theme

`theme` 包含 `id`、`name`、`mode`（`dark`、`light`、`dual`）。主题 ID 用 2–48 位小写字母、数字或连字符，避开 `default`、`dark`、`light`、`system`。用 `tokens` 定义 1–80 个 `--prism-` 开头的变量，值最多 120 字符。使用 `variants` 时同时提供 `dark` 和 `light` 两组变量。可选 `css` 受安全检查，禁止外链和导入。`effects.preset` 支持 `none`、`particles`、`aurora`、`grid-pulse`、`rain`、`spotlight`。

### Panel

`panel.label` 最多 24 字符。`group` 选 `workspace`、`manage` 或默认的 `extensions`，`order` 默认 100，可加 `icon`、`refreshable`。静态面板必须给出 `schema`，动态面板可用它提供初始内容。`schema.blocks` 含 1–24 个块，可用 `notice`、`stats`、`kv`、`table`、`markdown`、`actions` 和 `form`，字段见 [PluginPanelBlock](../packages/plugin-sdk/index.d.ts)。

动态面板必须声明 `entry: "index.mjs"`。`panelQuery(ctx, args)` 返回面板 schema，`panelAction(ctx, { actionId, payload })` 接收按钮或表单操作。对输入自行校验，返回新 schema 可刷新内容。界面由宿主渲染。

### Middleware

声明 `entry: "index.mjs"` 和非空、不重复的 `middleware.hooks`。`order` 默认 100，`timeoutMs` 是 1–5000 的整数，默认 1500。导出 `middleware(ctx, hook, payload)`，只返回需要合并的补丁。

- `pre-route`、`pre-generate` 可返回 `request.body` 补丁，已绑定报价的请求不接受此修改。
- `post-generate` 可返回 `result.body` 补丁。`on-task-error` 用于观察错误。
- 宿主保护模型、账号、计费和幂等字段。中间件执行失败时记录警告，暂停该中间件 30 秒，继续后续处理。

## 让面板接入工作台

将下面的字段合入「雾灯台」的 `prism-plugin.json` 顶层，替换原来的 `contributes`，保留其余字段。

```json
{
  "minHostVersion": "3.0.0-beta.1",
  "provides": ["mist.status"],
  "optionalDependencies": ["mist.clock"],
  "contributes": {
    "views": [{ "id": "mist-desk", "title": "雾灯台", "placement": "extensions", "order": 100 }],
    "commands": [
      { "id": "tasks", "title": "查看任务", "pageKey": "tasks" },
      { "id": "refresh", "title": "刷新雾灯台", "keywords": ["状态", "mist desk"], "panelId": "mist-desk", "actionId": "refresh" }
    ],
    "settings": [{ "key": "caption", "label": "提示文字", "type": "string", "default": "灯已亮" }],
    "events": ["task.finished"]
  }
}
```

将 `index.mjs` 替换为以下内容。重新运行开头的校验和测试。挂载后在「独立配置」修改提示文字，再执行「刷新雾灯台」。

```js
export function panelQuery(ctx) {
  const text = ctx?.config?.get()?.caption?.trim() || '灯已亮';
  return { title: '雾灯台', blocks: [{ type: 'notice', text: text.slice(0, 100) }] };
}

export function panelAction(ctx, { actionId }) {
  if (actionId !== 'refresh') throw Error('未知操作');
  ctx.store.save('lastAction', actionId);
  return { ok: true, schema: panelQuery(ctx) };
}

export function onEvent(ctx, event) {
  if (event.type === 'task.finished') ctx.store.save('lastFinish', event.timestamp);
}
```

### 贡献点和依赖

- `views` 和 `commands` 各最多 128 项。每项必填 `id` 和 `title`，各最长 128 字符。ID 在各自列表内唯一，用英文字母开头，后接字母、数字、`_`、`.` 或 `-`。视图可加 `icon`、`placement` 和有限数值 `order`。宿主会为面板补上同 ID 的视图声明。仅列出视图不会生成面板内容。
- 命令可带 `category`、`shortcut`、`description`。`keywords` 最多 10 项，每项去掉首尾空白后 1–32 个字符，允许内部空格。`shortcut` 用于提示，不要依赖它自动注册全局热键。
- `pageKey` 跳转到已启用的宿主内置页面（如 `overview`、`plugins`、`routes`、`tasks`、`usage`、`api`、`settings`、`playground`、`mcp`；完整列表见 [CONTRACT.md](../packages/plugin-sdk/CONTRACT.md)）。`panelId` 只能是本面板插件的 ID。`actionId` 只能由动态面板使用，与 `pageKey` 互斥。两个面板引用均以英文字母开头，最长 64 字符。命令调用 `panelAction` 时传空对象作为 `payload`，同时指定 `panelId` 会再打开面板。没有目标时打开插件详情。
- 顶层 `provides`、`requires`、`optionalDependencies` 各是最多 128 项的去重名称数组，单项 1–128 字符，不能含空白或 NUL。启用插件的 ID 和 `provides` 都可满足 `requires`。缺少必需项时，`ctx.contributions.list().missingDependencies` 给出提示。可选依赖缺失时自行降级。宿主不代装依赖，也不注入其他插件实例。
- `contributes.events` 可订阅 `account.changed`、`quota.changed`、`task.started`、`task.finished`、`task.failed`、`theme.changed`、`plugin.lifecycle`。启用的代码插件在独立事件进程中处理 `onEvent(ctx, event)`，事件含 `type`、毫秒 `timestamp` 和脱敏后的 `payload`。默认超时 5 秒。若有默认导出，须在实例化后的对象上提供 `onEvent`。不要靠模块全局变量与主进程共享状态。

### 配置和受控上下文

`configSchema` 和 `contributes.settings` 使用相同的字段数组。合并后最多 30 项，后者覆盖同名定义。每项有唯一 `key`、非空 `label` 和 `type`，可加 `description`、`placeholder` 和类型匹配的 `default`。键最长 64 字符，以英文字母或下划线开头，后续可含数字、点和连字符，禁用 `__proto__`、`constructor`、`prototype`。

支持 `boolean`、`string`、`color`、`number`、`select`。数字可设 `min`、`max` 和正数 `step`。下拉框必须有非空 `options`，每项含 `label` 和唯一字符串 `value`。不要把凭据放在配置里。

| [宿主注入的 ctx](../packages/plugin-sdk/context.mjs) | 用法 |
| --- | --- |
| `manifest`、`store.read(key)`、`store.save(key, value)` | 读取本插件清单和保存插件状态，不依赖宿主数据库结构 |
| `config.get()` | 读取默认值与有效保存值的合并结果。升级遗留的无效值会被忽略，新保存的非法值会被拒绝 |
| `accounts.list()` | 读取本提供方账号快照，含 `revision`，可能含凭据。禁止原样记录、展示或转发 |
| `accounts.update(id, revision, patch)` | 同步条件更新。补丁不得含 `id`、`revision` 或原型相关键。返回 `false` 时重新读取并核对，不能盲目覆盖。面板和中间件的列表为空，更新返回 `false` |
| `lifecycle.isRunning()`、`contributions.list()` | 检查启停开关，查询公开贡献和缺失依赖 |
| `webFetch`、`webEval` | 提供方的可选网页能力。先检查是否可用，只操作授权的会话，不导出登录凭据 |

## 异步任务与切号

如果插件返回后仍在本地执行作业，可在首次 `execute` 的结果顶层申请限时保活，例如

```js
return { status: 202, state: 'processing', remote: jobId, keepAliveMs: 720_000 };
```

宿主默认在没有在途调用 120 秒后回收插件。支持此字段的版本在首次响应后保留请求的时长，最长 15 分钟，不缩短默认空闲时间。多个任务取最晚截止时间，轮询不重新授予保活。该提示不能延长单次 RPC 超时、阻止主动退出或保证上游继续运行。旧宿主会忽略该字段。

插件应在提交前登记最小必要信息，将查询结果绑定原账号和本地任务，避免记录输入素材、凭据或原始日志。进程重启后先查已完成的结果或使用可恢复的上游编号。确实无法重连时需给出明确的状态和处置提示，不要重新提交或声称云端已停止。

以视频为例，客户端向 `POST /v1/videos` 提交，随后用本地任务 ID 请求 `GET /v1/videos/{id}`。实现 `execute(ctx, req)` 时**先区分查询和首次提交**。图片、音频任务和转写也使用异步执行分支，完整请求/响应信封与错误码契约见 [CONTRACT.md](../packages/plugin-sdk/CONTRACT.md#4-executectx-req-同步与异步信封)。

1. `req.task` 有值时只用 `req.remote` 查询原上游任务。宿主保留原账号、服务地址和模型，轮询不再传生成正文。不要切号、重建任务或把本地编号当作上游编号。
2. 首次请求确认受理后返回 `{ status: 202, remote: 'mist-job-7', body: { status: 'processing' } }`。`remote` 用可恢复的非空字符串，不能是 `.` 或 `..`。处理中必须有有效远端编号。宿主保存检查点并向客户端返回本地编号。
3. 仍在处理就继续返回处理中状态。完成时返回 `status: 200`，用 `state` 明确标注 `succeeded`、`failed` 或 `cancelled`，把结果放进 `body`。无法确认是否受理时用 `unknown`，保留核对线索，禁止自动重提。
4. 只有明确拒单且重放安全时才请求切号。可从工厂参数解构 `failoverError`，调用 `failoverError({ status: 429, cooldownScope: 'model', retryAfterMs: 60000 })`。它返回 `retryable: true`，也支持明确权限拒绝的 `403`。`model` 冷却当前账号的该模型，`account` 冷却整号。禁止重试时显式返回 `retryable: false`，不要靠省略字段阻止重试，宿主也会识别部分明确限流响应。
5. **受理证据优先于 429 和 `retryable: true`**。任务号、`remote`、`upstreamTaskId`、`X-Task-Id`、`Location`、错误消息里的 `Task ID`（含空格、全角冒号、路径、下划线开头或转义 JSON）、内嵌或带前缀的 JSON 任务号、受理或处理中标记、已有输出、结果未知等都会阻止重提，嵌套响应同样检查。超时、断线、5xx、验证挑战或已绑定报价时也不要自行换号。客户端应保留原幂等键和请求体，先核对任务状态。
6. 已安装代码插件升级时，旧进程停止接新请求，等待在途调用完成，默认排空上限 90 秒。开发热重载切换实例后，旧调用按各自超时收尾。排空不代表远端作业已结束。新版本要能识别旧 `remote`，排空超时先核对上游。

## 调试与测试

### 挂载到隔离桌面

先按[贡献指南](../CONTRIBUTING.md)安装桌面依赖并构建。沿用开头的 `$lab`，在专用 PowerShell 窗口运行。这里把 Electron 配置、网关数据和 API 端口都与日常实例分开。`NODE_ENV=test` 会跳过开机自启设置等生产行为，仅用来联调。

```powershell
$session = Join-Path ([IO.Path]::GetTempPath()) ("mist-run-" + [guid]::NewGuid())
$env:PRISMGATE_NEXT_HOME = Join-Path $session "service"
$env:PRISMGATE_API_PORT = "0"
$env:PRISMGATE_DEV_PLUGINS = $lab
$env:NODE_ENV = "test"
node desktop/node_modules/electron/cli.js desktop "--user-data-dir=$session/profile"
```

打开「雾灯台」，改动 `index.mjs` 保存后重新查询。在插件详情的「运行日志」查看热重载、生命周期、RPC 和标准错误。若有「重载代码」按钮也可手动触发。不要向标准输出写调试信息或打印凭据。结束前确认没有在途任务，在**测试实例**的托盘菜单选择「完全退出（停止网关）」，再关闭专用终端。

- `PRISMGATE_DEV_PLUGINS` 可指向插件目录或包含多个插件的一层父目录，用分号、逗号或换行分隔，所有系统都不按冒号拆分。源码开发也可在仓库根目录新建 `.prismgate-dev.json`，`plugins` 为路径数组。环境变量同 ID 优先。开发挂载优先于官方覆盖、已安装和内置版本，只挂可信目录。
- 已挂载目录默认监听 `.mjs`、`.js`、`.json`、`.svg`、`.md`，按插件防抖 300 毫秒。Windows 和 macOS 尝试递归监听。摘要和版本均未变时跳过。`PRISMGATE_DEV_WATCH` 设为 `0` 可关闭。新增目录、更改 ID 或移除挂载后重启该测试网关。
- **声明式 HTTP 提供方不支持开发挂载**。用「本地目录」安装，或用 [SDK CLI](../packages/plugin-sdk/README.md) 的 `serve` 联调。主题和静态面板支持开发挂载。
- `plugin:dev` 只提供简化的内存上下文。需要检查宿主权限、配置、真实生命周期或跨调用状态时，用隔离桌面。

### 写一个离线测试

在生成的 `plugin.test.mjs` 末尾追加下面的测试，沿用文件已有的 `test`、`assert` 和 `panelAction` 导入，再运行 `npm test --prefix "$lab"`。它检查修改后的面板能读取配置，并拒绝未知操作。

```js
test('雾灯台只执行已声明的刷新操作', () => {
  const ctx = { store: { save() {} }, config: { get: () => ({ caption: '晨雾' }) } };
  const result = panelAction(ctx, { actionId: 'refresh' });
  assert.equal(result.schema.blocks[0].text, '晨雾');
  assert.throws(() => panelAction(ctx, { actionId: 'erase' }), /未知操作/);
});
```

提供方测试可用 [testing.mjs](../packages/plugin-sdk/testing.mjs) 的 `createMockPluginContext` 注入模拟账号和网页响应，用 `assertFailoverContract` 检查拒单。至少覆盖明确拒单允许切号、已有任务号禁止重提和重启后只轮询。模拟通过不能证明真实账号能登录或生成。

## 发布与入驻

先同步两份版本号，补充 `README.md` 与更新说明，列明权限、依赖、计费、地区限制和已验证范围。用开头的 `--strict --security` 和离线测试检查最终目录。严格校验要求非空 README、社区包名合规、代码插件有权限声明。扫描结果为 `block` 时预检失败，`warn` 需要逐条复核，`pass` 也需要人工审查。安装前再核对来源、文件清单和摘要。

### 社区发现与签名索引

1. 将插件放在公开、未归档的独立 GitHub 仓库，默认分支根目录包含两份清单和全部分发文件。在仓库设置添加 topic `prismgate-plugin`。`package.json` 的 `keywords` 不能替代 GitHub topic。不要占用官方 ID 或添加官方专用 topic。
2. [plugin-registry](https://github.com/prismgate-dev/plugin-registry) 定期从 topic 自动发现插件。构建器取默认分支的完整 40 位提交 SHA，按该提交读取文件，计算 `bundleSha256` 并扫描。重复 ID 可能被跳过，高危社区包进入 `blocked`。每次构建固定一个快照，后续提交可能在下一次构建进入索引。
3. 注册表用 Ed25519 签署 `registry.json` 并发布 `registry.sig`。客户端默认优先读取签名索引中的社区列表，无可用条目时可回退到 GitHub topic 搜索。**两种来源的普通社区插件都未经人工审核**。签名用于校验索引来源和完整性，不能证明插件代码安全。

### 什么时候提 PR

注册表当前[构建脚本](https://github.com/prismgate-dev/plugin-registry/blob/main/scripts/build-registry.mjs)没有逐插件提交的收录清单，也没有通过 PR 获得人工认证的通道。普通发布无需向 PrismGate 主仓或注册表提 PR。若收录规则或校验逻辑误判，可向 [plugin-registry 提 PR](https://github.com/prismgate-dev/plugin-registry/pulls) 修正规则并附回归测试，供维护者审核。建议附插件仓库、固定提交、复现步骤、扫描结果和预期摘要，不提交签名或密钥。官方插件由维护者在组织下的独立仓库管理，使用专用 topic 和签名分发流程。
