# PrismGate 插件生态开发与入驻指南

PrismGate 采用 **「宿主零产品硬编码 + 标准包协议 + 进程/账号隔离 + 无服务端 GitHub 市场」** 的插件生态体系。开发者无需修改宿主代码，只需遵循本指南即可构建自己的插件，并通过 GitHub Topic 或 PR 入驻 PrismGate 插件市场。

---

## 一、插件类型与选型矩阵

| 插件类型 | `adapter` | 适用场景 | 鉴权方式 | 是否可入驻社区精选 |
| --- | --- | --- | --- | :---: |
| **声明式 HTTP 插件** | `openai-http` | 接入任意 OpenAI 兼容 API、中转站或推理平台（零代码纯配置） | `api-key` | ✅ |
| **社区代码插件 (`webProvider`)** | 与 `id` 同名 + `entry` | 适配网页订阅产品、自定义协议、外部 CLI 或异步算力（如 `prismgate-plugin-colab`） | `web` / `web+api-key` | ✅ |
| **本机共享协议插件** | `node-stdio` | 通过 JSON-RPC 接入本机受限沙箱工具（`--permission`） | `none` | 本地导入 |
| **能力裁剪插件** | 已有内置插件 ID | 基于内置适配器裁剪特定模型/能力做场景化封装 | 复用宿主适配器 | 本地导入 |

---

## 二、标准插件目录结构与文件白名单

```text
prismgate-plugin-demo/
├── package.json         # 必需：npm 包元数据与 files 白名单
├── prism-plugin.json    # 必需：PrismGate 协议清单（不含长篇文档）
├── README.md            # 必需：插件使用说明（客户端安全渲染 Markdown）
├── icon.svg             # 推荐：插件专属矢量图标（48×48，≤ 16 KiB，禁用脚本与外链）
├── CHANGELOG.md         # 可选：版本更新日志（客户端自动折叠展示）
├── index.mjs            # 代码插件必需：入口文件（与 manifest.entry 一致）
└── lib/                 # 代码插件可选：最多支持 2 级安全子目录（禁止 node_modules 与隐藏目录）
    └── helper.mjs
```

### 文件安全限制（由本地 CLI 与 GitHub Actions CI 双重校验）
- 仅允许 `.mjs`、`.json`、`.md`、`.svg` 四类文本文件；
- 支持最多 **2 级相对子目录**（如 `lib/helper.mjs`、`lib/sub/util.mjs`），严禁 `..`、反斜杠、`node_modules/`、隐藏路径与 Windows 保留文件名；
- 代码插件最多 **40 个文件**、单文件 ≤ **256 KiB**、整包 ≤ **2 MiB**；
- `icon.svg` ≤ **16 KiB**，必须为纯 `<svg>...</svg>`，禁止 `<script>`、`<foreignObject>`、`on*=` 事件或外部 `href`；
- **所有 JSON 文件必须使用无 BOM 的 UTF-8 编码**（Windows PowerShell 5.1 下勿用 `Set-Content -Encoding UTF8`，建议用编辑器或 Node 写入）。

---

## 三、完整清单参考

### 1. `package.json`

```json
{
  "name": "prismgate-plugin-demo",
  "version": "1.0.0",
  "license": "MIT",
  "type": "module",
  "main": "./index.mjs",
  "author": "your-github-handle",
  "repository": "https://github.com/your-org/prismgate-plugin-demo",
  "keywords": ["prismgate-plugin"],
  "files": [
    "prism-plugin.json",
    "README.md",
    "icon.svg",
    "index.mjs"
  ],
  "prismGate": {
    "manifest": "./prism-plugin.json",
    "entry": "./index.mjs"
  }
}
```

> 社区插件包名不得使用 `@prismgate/` 官方作用域；`version` 必须与 `prism-plugin.json` 完全一致（语义化版本 `x.y.z`）。

### 2. `prism-plugin.json`（声明式 `openai-http` 示例）

```json
{
  "id": "demo-http",
  "version": "1.0.0",
  "protocolVersion": 1,
  "name": "Demo HTTP",
  "family": "社区扩展",
  "adapter": "openai-http",
  "accountDriver": "api-key",
  "capabilities": ["text", "image"],
  "summary": "一句话说明该插件提供的模型与适用场景。",
  "riskNote": "第三方服务",
  "notices": [
    "计费与配额由上游平台独立核算。",
    "请勿在公开仓库提交任何 API Key。"
  ],
  "runtime": {
    "type": "openai-http",
    "baseUrl": "https://api.example.com/v1"
  }
}
```

### 3. `prism-plugin.json`（社区 `webProvider` 代码插件示例）

```json
{
  "id": "demo-web",
  "version": "1.0.0",
  "protocolVersion": 1,
  "name": "Demo Web",
  "family": "社区扩展",
  "adapter": "demo-web",
  "entry": "index.mjs",
  "accountDriver": "web",
  "capabilities": ["text", "audio"],
  "summary": "基于独立进程的社区网页/CLI 适配器插件。",
  "notices": [
    "需先登录上游网页或绑定本地 CLI。"
  ],
  "permissions": {
    "network": ["example.com", "*.googleapis.com"],
    "cli": ["demo-cli"],
    "browser": false,
    "filesystem": "plugin-data"
  },
  "prerequisites": [
    {
      "kind": "cli",
      "name": "demo-cli",
      "label": "Demo CLI",
      "hint": "调用远端任务前请先安装 Demo CLI。",
      "command": "npm install -g demo-cli"
    }
  ]
}
```

### 字段速查表

| 字段 | 适用 | 说明 |
| --- | --- | --- |
| `id` | 必需 | 唯一标识，`^[a-z][a-z0-9-]{1,62}$`，不得与官方内置 ID 或保留字冲突 |
| `version` | 必需 | 语义化版本 `x.y.z`，须与 `package.json` 一致 |
| `protocolVersion` | 必需 | 固定为 `1` |
| `capabilities` | 必需 | 非空去重数组：`text` / `image` / `video` / `music` / `speech` / `audio` / `web` / `build` |
| `summary` | 推荐 | 单行简介（≤ 400 字），展示在插件列表与预览弹窗头部 |
| `notices` | 可选 | 字符串数组（≤ 20 条），在详情页折叠为「值得留意」 |
| `riskNote` | 可选 | 短风险徽标（≤ 48 字），如 `第三方服务`、`外部算力` |
| `permissions` | 可选 | 声明式权限核对清单：`network`（域名数组）、`cli`（命令名数组）、`browser`（布尔）、`filesystem`（`none` / `plugin-data` / `host`） |
| `prerequisites` | 可选 | 本机环境自检项数组（`kind: "cli" | "env"`），客户端详情页自动检测并展示「已就绪 / 缺失」及一键复制安装命令 |
| `externalBrowserAuth` | 代码插件运行时返回 | 若上游风控拦截 Electron 隐藏窗口，可在 `webAuthConfig` 中声明 `externalBrowserAuth: true` 并实现 `externalLogin` / `externalKeepalive` 接管正版浏览器登录与续登 |

---

## 四、5 分钟上手：脚手架、本地调试与严格预检

### 1. 生成插件模板

```bash
# 创建声明式 openai-http 插件
npm run plugin:new -- demo-http --template http --name "Demo HTTP" --baseUrl https://api.example.com/v1

# 创建社区 webProvider 代码插件（含 index.mjs、icon.svg、README.md 与 permissions 样例）
npm run plugin:new -- demo-web --template web --name "Demo Web"
```

### 2. 本地严格预检（与 GitHub Actions 审核规则一致）

```bash
# 校验单插件目录（--strict 开启入驻市场级别校验：检查 BOM、README、HTTPS、icon.svg 与整包 SHA-256）
npm run plugin:check -- ./demo-web --strict

# 监听模式实时校验
npm run plugin:check -- ./demo-web --watch
```

### 3. 在桌面端真机调试

1. 打开 PrismGate 桌面端 → **「产品插件」→ 右上角「安装插件」→「本地文件夹」**；
2. 选择插件根目录，在加宽的「确认安装」弹窗中核对图标、权限清单、文件列表、SHA-256 与 README；
3. 点击「确认安装」，随后进入该插件详情页测试 **环境自检 → 账号登录 → 模型发现 → 试运行 → 本地 `/v1` 路由调用**。

---

## 五、发布与入驻 PrismGate 插件市场

PrismGate 采用 **无服务端双源发现机制**，支持两种发布路径：

### 路径 A：GitHub 开源即时发现（无需提 PR）

1. 将插件推送到公开 GitHub 仓库（确保根目录有 `package.json`、`prism-plugin.json`、`README.md` 和推荐的 `icon.svg`）；
2. 在 GitHub 仓库右侧 **About → Topics** 添加主题标签：
   ```text
   prismgate-plugin
   ```
3. 任何 PrismGate 用户在客户端打开 **「产品插件 → 发现插件 → GitHub 开源」** 即可实时搜到（标为 `未审核`，支持点击「查看源码 ↗」核对代码后再安装）。

### 路径 B：提 PR 入驻「社区精选」（CI 自动审核、锁定快照）

1. 获取插件的 **不可变快照**：
   - GitHub 仓库：完整 40 位小写提交 SHA，例如 `https://github.com/your-org/prismgate-plugin-demo#66b74e53dc8afd7e8e14aede8d88e952dc2ff970`；
   - 或 npm 包：精确版本号，例如 `prismgate-plugin-demo@1.0.0`。
2. Fork [prismgate-dev/PrismGate](https://github.com/prismgate-dev/PrismGate)，在 `config/market-submissions.json` 的 `community` 数组追加一条记录：
   ```json
   {
     "kind": "git",
     "spec": "https://github.com/your-org/prismgate-plugin-demo#66b74e53dc8afd7e8e14aede8d88e952dc2ff970",
     "tier": "verified"
   }
   ```
3. 在仓库根目录运行索引生成与校验：
   ```bash
   node scripts/build-market.mjs
   node scripts/build-market.mjs --check
   ```
4. 将 `config/market-submissions.json` 与自动生成的 `config/plugin-market.json` 一并提交 PR：
   - GitHub Actions（`.github/workflows/plugin-market-review.yml`）会自动拉取锁定提交/tarball、校验清单、文件白名单、`icon.svg`、`permissions`/`prerequisites` 及 SHA 完整性；
   - PR 合入 `main` 后即刻上线「**社区精选**」（客户端会自动将该仓库从「GitHub 开源」去重，避免重复展示）。

### 版本升级与回滚机制
- 发布新版本时，先将插件仓新提交推到 GitHub（或发新 npm 版），再提 PR 更新 `config/market-submissions.json` 中的 SHA/版本号并重跑 `node scripts/build-market.mjs`；
- 已安装旧版的用户在客户端「已安装」和「发现插件」会自动看到 **「可更新」** 提示，点击后在预览弹窗确认新旧版本/SHA 差异即可一键升级；
- 升级后旧版目录快照会保留为回滚副本，用户可在插件详情页一键 **「回滚至上一版本」**（回滚前同样核对旧快照整包 SHA-256）。

### 企业 / 团队私有静态注册表
将生成的 `plugin-market.json` 托管到任意无凭据 HTTPS 静态地址，启动桌面端前设置：
```bash
PRISMGATE_MARKET_URL=https://plugins.example.org/plugin-market.json
```
指定后客户端只读取该注册表，不再请求公共目录。

---

## 六、安全边界与常见 CI 驳回排查

### 安全边界说明
- **声明式 `openai-http` 插件**：零本地代码执行，仅按声明的 HTTPS 地址发起请求，账号隔离存储。
- **社区 `webProvider` 代码插件**：运行在独立 Node 子进程中，每次启动前强制复核目录内所有文件的整包 SHA-256（发现篡改即拒绝启动）。独立进程提供故障隔离与权限声明透出，但仍具备本机文件与网络访问能力，请务必如实填写 `permissions` 并在 README 中说明数据流向。

### 常见 CI 审核驳回排查

| 报错现象 | 原因 | 解决办法 |
| --- | --- | --- |
| `包含 UTF-8 BOM` / `Unexpected token` | Windows PowerShell 5.1 写入了 UTF-8 BOM | 改用 VS Code / Node `writeFileSync(..., 'utf8')` 保存为无 BOM UTF-8 |
| `需要 GitHub 仓库和 40 位提交 SHA` | `spec` 写了 `#main` 或短 SHA | 运行 `git rev-parse HEAD` 获取完整 40 位小写 SHA |
| `代码插件清单无效` / `文件列表无效` | 缺 `README.md` / `prism-plugin.json` / 入口文件，或包含不在白名单的扩展名/深层子目录 | 先跑 `npm run plugin:check -- <dir> --strict` 定位具体文件 |
| `icon.svg 包含不允许的脚本、事件或外链属性` | SVG 中混入了 `<script>`、`foreignObject`、`onload=` 或外链图片 | 导出为纯静态 `<path>`/`<rect>`/`<circle>` SVG（≤ 16 KiB） |
| `索引不同步，请运行 node scripts/build-market.mjs` | 只改了 `market-submissions.json` 未重新生成 `plugin-market.json` | 运行 `node scripts/build-market.mjs` 并一并提交 |
