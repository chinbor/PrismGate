# PrismGate 插件 SDK

本目录提供插件清单校验、类型声明、离线测试夹具和本地 CLI。需要 Node.js 24。SDK 只用 Node 内置模块，**尚未发布到 npm**。请在 PrismGate 仓库内使用，不要按已发布压缩包或 `npm install @prismgate/plugin-sdk` 的方式安装。

完整的插件开发、调试和入驻步骤见 [插件开发与发布](../../docs/plugin-development.md)。

## 仓库内用法

在 PrismGate 仓库根目录：

```powershell
npm run plugin:new -- mist-desk --template panel-dynamic --name "雾灯台" --dir "$env:TEMP\mist-desk"
npm run plugin:check -- "$env:TEMP\mist-desk" --strict --security
npm run plugin:dev -- "$env:TEMP\mist-desk"
```

也可以直接调用本目录 CLI：

```powershell
node packages/plugin-sdk/cli.mjs new mist-http --template http --name "雾港接口" --baseUrl https://api.mist.example/v1
node packages/plugin-sdk/cli.mjs check ./mist-http --strict --security
```

`--dir` 指向尚不存在的目录。模板包括 `http`、`web`、`theme`、`panel`、`panel-dynamic`（别名 `dynamic-panel`）和 `middleware`。生成目录里的 `check.mjs`、`validation.mjs` 和 `plugin.test.mjs` 只用于本地开发。

## CLI 命令

| 命令 | 作用 |
| --- | --- |
| `new <id>` | 生成插件骨架。可用 `--template`、`--name`、`--family`、`--dir`、`--baseUrl` |
| `check [目录]` | 校验清单和文件。`--strict` 做市场严格检查，`--security` 做静态扫描，`--watch` 监听变更 |
| `serve <目录...>` | 仅联调声明式 HTTP 插件。需要环境变量 `PRISMGATE_CLIENT_KEY` 和 `PRISMGATE_ACCOUNTS`，默认监听本机回环随机端口。`--watch` 在清单变化后重载。不支持流式响应 |

`serve` 通过进程环境注入配置，不要提交环境文件：

- `PRISMGATE_CLIENT_KEY`：调用本地服务的 Bearer 密钥，至少 16 个可打印 ASCII 字符，不能包含空格。
- `PRISMGATE_ACCOUNTS`：JSON 对象，例如 `{"mist-http":[{"baseUrl":"https://api.mist.example/v1","apiKey":"<仅在本机填写>","enabled":true}]}`。

## 导出概览

| 路径 | 内容 |
| --- | --- |
| `.`（`index.mjs`） | `webProvider`、`provider`、`failoverError`、账号摘要、测试夹具再导出等 |
| `./validation` | 清单字段、权限、贡献点、宿主版本兼容和安全扫描 |
| `./testing` | `createMockPluginContext`、`createMockWebFetch`、`assertFailoverContract` |
| `./instantiate` | 把默认导出工厂实例化成插件对象 |
| `./google-web` | 网页登录辅助函数 |
| `./entitlement` | 档位与配额判定 |

类型见 [index.d.ts](index.d.ts)。清单规则以 [validation.mjs](validation.mjs) 和 [check.mjs](check.mjs) 为准。

不要把账号、密钥或令牌放进插件。扫描通过不等于代码安全。
