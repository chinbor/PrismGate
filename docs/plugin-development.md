# PrismGate 插件开发与入驻指南

PrismGate 采用「**宿主零耦合 + 标准 npm 包协议**」的插件架构。任何开发者都可以按照本指南开发社区插件，并通过 GitHub Topic 或 PR 入驻 PrismGate 插件市场。

---

## 一、插件类型一览

| 类型 | `adapter` | 适用场景 | 鉴权方式 |
| --- | --- | --- | --- |
| **声明式 HTTP 插件（推荐）** | `openai-http` | 接入任意 OpenAI 兼容 API、中转站或自建推理服务（纯配置，零代码） | `api-key` |
| **声明式能力裁剪插件** | 内置适配器 ID（如 `flow`） | 基于已有内置适配器裁剪能力或做场景化封装 | 复用宿主适配器 |
| **本机代码插件** | `node-stdio` | 通过标准输入输出（JSON-RPC）运行本机工具/本地模型（受 Node `--permission` 沙箱约束） | `none` |

---

## 二、标准插件目录结构

一个合规的 PrismGate 插件包只需要 3~4 个文件：

```text
my-prismgate-plugin/
├── package.json         # npm 包元数据（name / version / license / repository / files）
├── prism-plugin.json    # PrismGate 协议清单（协议版本、能力、运行时地址、摘要与注意事项）
├── README.md            # 插件使用说明（客户端「使用说明」页直接安全渲染 Markdown）
└── CHANGELOG.md         # （可选）版本更新日志，客户端自动折叠展示
```

### 1. `package.json`

```json
{
  "name": "@your-scope/prismgate-plugin-demo",
  "version": "1.0.0",
  "license": "MIT",
  "repository": "https://github.com/your-name/prismgate-plugin-demo",
  "files": [
    "prism-plugin.json",
    "README.md",
    "CHANGELOG.md"
  ],
  "prismGate": {
    "manifest": "./prism-plugin.json"
  }
}
```

### 2. `prism-plugin.json`

```json
{
  "id": "demo-provider",
  "version": "1.0.0",
  "protocolVersion": 1,
  "name": "Demo Provider",
  "family": "社区扩展",
  "adapter": "openai-http",
  "accountDriver": "api-key",
  "capabilities": ["text", "image"],
  "summary": "一句话介绍该插件提供的模型能力与适用场景。",
  "riskNote": "第三方服务",
  "notices": [
    "计费与配额由上游平台独立核算。",
    "请勿在公开仓库中提交任何 API Key。"
  ],
  "runtime": {
    "type": "openai-http",
    "baseUrl": "https://api.example.com/v1"
  }
}
```

**字段约束说明**：
- `version` 必须与 `package.json` 完全一致（语义化版本 `x.y.z`）。
- `protocolVersion` 固定为 `1`。
- `capabilities` 可选值：`text`、`image`、`video`、`music`、`speech`、`audio`、`web`、`build`。
- `runtime.baseUrl` 必须为不含凭据与查询参数的 `https://` 地址（本机调试允许 `http://127.0.0.1` / `localhost`）。
- 详细的使用步骤、参数说明、常见问题请写在 **`README.md`** 中，PrismGate 桌面端会直接渲染该 Markdown 文档。

---

## 三、本地脚手架与校验

在 PrismGate 仓库根目录可以使用内置脚手架快速创建与热校验插件：

```bash
# 1. 创建新插件模板
npm run plugin:new --prefix desktop

# 2. 本地校验并监听文件变更
npx @prismgate/plugin-sdk --watch
```

校验通过后，可在 PrismGate 桌面端点击「插件 → 安装插件 → 本地文件夹」直接导入预览与测试。

---

## 四、如何入驻 PrismGate 插件市场

目前提供两种面向社区用户的分发渠道：

### 方式 1：自动进入「GitHub 发现」（即时生效）

1. 将插件发布到公开的 GitHub 仓库，确保仓库根目录包含合规的 `package.json`、`prism-plugin.json` 与 `README.md`。
2. 在 GitHub 仓库的 **About → Topics** 中添加标签：
   ```text
   prismgate-plugin
   ```
3. 任意 PrismGate 用户在客户端切到「**插件 → GitHub 发现 → 同步目录**」即可实时搜索并一键预览安装你的插件。

### 方式 2：提交 PR 入驻社区插件市场

1. 将 `package.json`、`prism-plugin.json` 和非空的 `README.md` 放在公开 GitHub 仓库根目录或 npm 发布包根目录，每个文件最多 256 KiB。市场只收录通过 SDK 校验的声明式 `openai-http` 插件。服务地址必须使用 HTTPS，不能包含凭据、查询参数或片段，本地调试用 HTTP 地址不能入驻。
2. Fork [PrismGate](https://github.com/prismgate-dev/PrismGate)，在 [config/market-submissions.json](../config/market-submissions.json) 的 `community` 数组中追加一条记录。以下示例二选一，替换为实际包名和精确版本，或仓库地址和 40 位小写提交 SHA。

   ```json
   { "kind": "npm", "spec": "@your-scope/prismgate-plugin-demo@1.0.0", "tier": "verified" }
   ```

   ```json
   { "kind": "git", "spec": "https://github.com/your-name/prismgate-plugin-demo#0123456789abcdef0123456789abcdef01234567", "tier": "verified" }
   ```

3. 在仓库根目录使用 Node 24 运行以下命令。若列表含 npm 条目，先运行 `npm ci --prefix desktop --omit=dev --ignore-scripts` 安装归档读取依赖（已有桌面端依赖可跳过）。

   ```sh
   node scripts/build-market.mjs
   node scripts/build-market.mjs --check
   ```

4. 一并提交入驻文件和自动生成的 [config/plugin-market.json](../config/plugin-market.json)，在 PR 中说明功能、SDK 校验结果、计费和地区限制。GitHub Actions 会重新读取锁定版本、检查协议并比对索引。npm 归档还会核对 SHA-512。审核不会执行插件脚本。合并后用户可在插件市场同步目录。更新版本时替换原记录并重新生成索引。

### 独立注册表

将生成的 JSON 发布到静态 HTTPS 地址，启动桌面端前设置环境变量 `PRISMGATE_MARKET_URL` 指向该文件，例如 `https://plugins.example.org/plugin-market.json`。地址不能包含用户名或密码。指定后只访问该注册表，失败时不会切回公共目录。默认先读取 GitHub Raw，失败时尝试 jsDelivr。

客户端兼容 v1 的 `plugins` 和 v2 的 `community`、`official`。本机已有的官方插件按 ID 去重。请仅使用可信注册表，分级由目录提供，不能授予远程插件本地代码执行权限。GitHub Topic 搜索结果单独标为 `unverified`。

---

## 五、安全与审核规范

- 不得在清单、文档或运行时地址中硬编码任何密钥、Cookie 或私人代理。
- 声明式 `openai-http` 插件仅允许调用明确的公开 HTTPS 上游，客户端不会向插件暴露其他产品的账号或会话凭据。
- `README.md` 与 `CHANGELOG.md` 单个文件不得超过 `256 KiB`，客户端渲染器禁用原生 HTML 以防 XSS。
