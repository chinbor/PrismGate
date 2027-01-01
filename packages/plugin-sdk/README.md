# PrismGate 插件开发

需要 Node.js 24 和 npm。SDK 只用 Node 内置模块。安装本地压缩包后创建独立项目，进入目录就可以校验和打包。

```sh
npm install --offline --ignore-scripts ./prismgate-plugin-sdk-1.0.0.tgz
npx --no-install prismgate new my-provider --baseUrl https://api.example.com/v1
cd my-provider
npm test
npm pack
```

只需编辑 `prism-plugin.json`。统一本地 ID，包名可以改成自己的 npm scope。版本需与 `package.json` 一致。使用 `npm run dev` 监听两份文件，保存即校验。模板的发布包只含这两份清单，校验工具留在开发目录。不要把账号、密钥或令牌放进插件。

## 随包提供使用说明

在 prism-plugin.json 中增加可选的 usage。宿主将其渲染为「使用说明」标签页。summary 描述用途，steps 提供 1 到 8 条操作步骤，note 可选。每条均为不超过 400 字符的纯文本。更改说明后随插件发布，无需修改桌面代码。

~~~json
{
  "usage": {
    "summary": "把文字合成为语音。",
    "steps": ["添加服务密钥。", "刷新模型，选择支持的声音。"],
    "note": "请在服务商控制台核对用量。"
  }
}
~~~

说明仅用于介绍产品。账号的实际套餐、余额、到期日期只来自按账号查询的结果，不能写入使用说明作为默认权益。

## 本地联调

在安装 SDK 的父目录运行 `npx --no-install prismgate serve ./my-provider --watch`。可追加多个插件目录。端口默认随机，限定本机回环。服务仅解析清单，不执行插件包内脚本。每个插件在独立 Worker 中使用宿主提供的 HTTP 适配器。

通过进程环境注入以下配置，不要提交环境文件。

- `PRISMGATE_CLIENT_KEY` 是调用本地服务的独立 Bearer 密钥，至少 16 个可打印 ASCII 字符，不能包含空格。
- `PRISMGATE_ACCOUNTS` 是 JSON 对象，示例为 `{"my-provider":[{"baseUrl":"https://api.example.com/v1","apiKey":"<仅在本机填写>","enabled":true}]}`。按插件 ID 和完整地址匹配，使用首个启用账号。更新密钥需重启服务。

调用 `GET /v1/models` 获取 `my-provider/模型名`，用该名称调用 `POST /v1/chat/completions`。仅支持非流式 JSON 对话。上游需兼容 OpenAI 的模型列表和聊天接口。修改清单后自动更新，配置无效保留上一版。更换 ID 需要重启。多个线程共享一个进程，不能用作不受信任代码的安全沙箱。

## 受信任的内置适配器联调

在独立的 Node 项目中安装 SDK 和对应产品的 tgz，使用公共子路径加载工厂。调用方提供当前插件的 manifest 和独立 store，网页操作需要另外注入会话实现。只加载自己开发或审核过的代码。此接口适用于内置适配器开发，桌面市场不会执行这些入口。

```js
import { instantiate } from '@prismgate/plugin-sdk/instantiate';
import entry from '@prismgate/plugin-flow';
const plugin = instantiate(entry);
console.log(plugin.id);
```

## 宿主内的代码插件

认证由清单的 `accountDriver` 声明。`endpoint(ctx, { accountId })` 可以返回 `{ execution: 'plugin', accountId }`，让宿主调用插件的 `execute`。使用 API Key 或设备 OAuth 的插件也能走这条路径。返回 `{ execution: 'openai-http', accountId, baseUrl, apiKey }` 时，宿主负责转发。旧版 `mode: 'web'` 和 `mode: 'stdio'` 继续走插件执行。

- `ctx.config.get()` 返回当前插件的配置和 `configSchema` 默认值。面板和中间件也可继续读取 `ctx.config` 上的旧字段。
- `ctx.accounts.list()` 返回当前提供方的账号快照，可能包含凭据，禁止直接返回给前端或写入日志。`ctx.accounts.update(id, revision, patch)` 同步合并单条记录，成功返回 `true` 并生成新版本。返回 `false` 时请重新读取账号并核对状态。补丁不能包含 `id` 或 `revision`。面板和中间件没有提供方账号权限。
- `ctx.lifecycle.isRunning()` 反映插件的启停开关。旧的 `ctx.store` 仍可使用。
- 工厂可解构 `failoverError`，仅在明确拒单、允许切换账号重试时返回它。Google 网页辅助函数也可从 `@prismgate/plugin-sdk/google-web` 导入。

账号的 `quotas` 分项默认只用于展示，百分比请标注 `unit: '%'`。要限制调用，请在分项上声明 `enforcement: 'hard'`，并用 `modelId` 指定模型或用 `category`（也可用 `modality`）指定模态。简写 `scope` 接受模型 ID 或模态名。多个条件需同时匹配，未指定范围的分项不会阻断调用。例如 `{ label: '图片', remaining: 0, total: 10, enforcement: 'hard', category: 'image' }` 只会阻断图片模型。模型自己的 `quota.remaining` 为零时该模型不可用。整号耗尽时请显式返回 `quotaState: 'exhausted'`。

语音合成和转写模型请分别声明 `category: 'speech'` 和 `category: 'transcribe'`。需要借用隔离会话预览媒体时，清单可声明 `mediaHosts` 域名列表，支持 `*.example.com`。未声明时使用 `permissions.network`。声明式包可在 `package.json` 的 `files` 中逐项列出 JSON、Markdown 和 SVG 静态文件。
