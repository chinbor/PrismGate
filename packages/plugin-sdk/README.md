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
