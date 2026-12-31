# PrismGate 插件生态开发与入驻指南

PrismGate 采用 **「宿主零产品硬编码 + 标准包协议 + 进程/账号隔离 + 官方独立仓库 & 社区 GitHub Topic 两层发现」** 的插件生态体系。开发者无需修改宿主代码，只需遵循本指南即可构建自己的插件，并给仓库打上 `prismgate-plugin` 主题标签即可自动出现在客户端「社区插件」目录中。

---

## 一、两层插件模型与类型选型

PrismGate 只有 **2 类插件**：
1. **官方插件（Official）**：由 `prismgate-dev` 在独立仓库 `https://github.com/prismgate-dev/prismgate-plugin-<id>`（带 topic `prismgate-official-plugin`）维护，主仓 `plugins/<id>/` 保留随包离线快照。客户端直接查询官方仓库检测新版，支持无需重发主程序的一键热更新与一键「恢复内置版」。
2. **社区插件（Community）**：统一由 GitHub 公开主题 `topic:prismgate-plugin` 自动发现（自动过滤官方插件仓库），客户端固定展示安全风险提示横幅，支持图标展示、能力筛选、排序、提交更新检测、预览安装/升级与回滚。

| 插件类型 | `adapter` | 适用场景 | 鉴权方式 | 发现方式 |
| --- | --- | --- | --- | --- |
| **声明式 HTTP 插件** | `openai-http` | 接入任意 OpenAI 兼容 API、中转站或推理平台（零代码纯配置） | `api-key` | GitHub `topic:prismgate-plugin` / 手动导入 |
| **社区代码插件 (`webProvider`)** | 与 `id` 同名 + `entry` | 适配网页订阅产品、自定义协议、外部 CLI 或异步算力 | `web` / `web+api-key` | GitHub `topic:prismgate-plugin` / 手动导入 |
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

## 五、独立插件仓库本地开发与热挂载调试（方案 A）

### 1. 两层架构与唯一真相源定位
- **独立插件仓库是唯一开发真相源**：8 个官方插件独立维护在 `prismgate-dev/prismgate-plugin-*`，个人与社区插件维护在各自的公开/私有仓库（公开仓库打上 `topic:prismgate-plugin` 即可被客户端自动发现）。
- **主仓 `plugins/` 仅作随包离线基线**：`PrismGate/plugins/` 用于主程序发版时提供开箱即用的离线快照，**日常插件开发不要直接修改主仓 `plugins/`**，避免出现双份代码分叉。

### 2. 本地热挂载配置（二选一）

通过以下任意方式挂载本地独立插件仓库后，PrismGate 会以 `layer: 'dev'` 覆盖同名官方/社区插件，并在插件列表与详情页显示 **`本地开发`** 标签和挂载目录：

**方式一：环境变量 `PRISMGATE_DEV_PLUGINS`**（支持多个路径，也支持直接传一个包含多个插件仓库的父目录）

Windows PowerShell：
```powershell
$env:PRISMGATE_DEV_PLUGINS = "D:\path\to\prismgate-plugin-muse;D:\path\to\prismgate-plugin-autodl"
npm run dev --prefix desktop
```

macOS / Linux：
```bash
export PRISMGATE_DEV_PLUGINS="/path/to/prismgate-plugin-muse:/path/to/prismgate-plugin-autodl"
npm run dev --prefix desktop
```

**方式二：根目录 `.prismgate-dev.json`**（已在 `.gitignore` 中忽略，不会误提交入库）

在 `PrismGate` 仓库根目录新建 `.prismgate-dev.json`：
```json
{
  "plugins": [
    "../prismgate-plugin-muse",
    "../prismgate-plugin-autodl"
  ]
}
```

### 3. 完整开发与同步闭环
1. **改代码**：在独立插件仓库中修改源码（`index.mjs`、`prism-plugin.json`、`README.md`、`icon.svg` 等）；
2. **零打包即时验证**：打开 PrismGate 插件详情页，点击 **`重载代码`** 即可热重载最新代码与模型列表（无需重启或重新安装）；
3. **静态核验**：运行 `npm run plugin:check -- <插件目录> --strict` 确认协议、文件白名单、无 BOM UTF-8 与 `icon.svg` 全部合规；
4. **独立仓提交发版**：在独立插件仓库提交、推送并打标签发版；
5. **同步随包离线基线**（仅主程序发版前执行）：在主仓运行 `node scripts/sync-official-plugins.mjs [pluginId]`，或在 GitHub Actions 手动触发 **`Sync Official Plugins`** 工作流（可选填单个 `plugin_id`，留空同步全部 8 个官方插件），自动校验并创建/更新 PR 合入 `main`。

> 移除 `.prismgate-dev.json` 中的对应条目或取消设置 `PRISMGATE_DEV_PLUGINS` 并重启后，插件会自动恢复为随包基线或已安装版本；处于本地开发挂载模式时，详情页会隐藏「卸载」按钮以防误删。

---

## 六、发布社区插件（GitHub Topic 自动发现）

PrismGate 社区插件统一采用 **无服务端 GitHub Topic 自动发现机制**，无需向主仓提 PR 人工登记：

### 1. 发布步骤

1. 将插件推送到公开 GitHub 仓库（确保根目录有 `package.json`、`prism-plugin.json`、`README.md`，推荐附带 `icon.svg` 与 `CHANGELOG.md`）；
2. 本地通过严格预检：`npm run plugin:check -- ./your-plugin --strict`；
3. 在 GitHub 仓库右侧 **About → Topics** 添加主题标签：
   ```text
   prismgate-plugin
   ```
4. 任何 PrismGate 用户在客户端打开 **「产品插件 → 社区插件」** 即可实时搜到你的仓库（自动加载仓库 `icon.svg` 与 `prism-plugin.json` 中的名称、版本、能力和简介，标为 `社区开源` / `未审核`，支持点击「查看源码 ↗」核对代码与权限后再安装）。

### 2. 版本升级与回滚机制
- 社区插件作者直接将新提交推送到仓库默认分支（建议同步更新 `version` 与 `CHANGELOG.md`）；
- 已安装旧版的用户在客户端「已安装 → 社区插件」会自动通过 `checkTopicUpdates` 检测到新提交，点击 **「预览更新」** 即可对比 Changelog / GitHub 提交记录与权限差异并一键升级；
- 升级后旧版目录快照会保留为回滚副本，用户可在插件详情页一键 **「回滚至上一版本」**（回滚前同样核对旧快照整包 SHA-256）。

### 3. 官方插件维护与热更新
- 8 个官方插件分别维护在 `https://github.com/prismgate-dev/prismgate-plugin-<id>`（带 topic `prismgate-official-plugin`）；
- 独立仓库发布新版后，客户端通过 `discover('official')` 自动发现新版本并在「已安装 → 官方插件」亮起 **`有更新 vX.Y.Z`**，用户可无需重发桌面应用一键热更新，或随时在详情页一键 **「恢复内置版」**；
- 主仓维护者可使用 `node scripts/sync-official-plugins.mjs [id]` 将官方独立仓库最新文件同步回主仓 `plugins/<id>/` 离线快照，并运行 `node scripts/build-market.mjs` 更新静态兜底索引。

### 4. 企业 / 团队私有静态注册表
将生成的 `plugin-market.json` 托管到任意无凭据 HTTPS 静态地址，启动桌面端前设置：
```bash
PRISMGATE_MARKET_URL=https://plugins.example.org/plugin-market.json
```
指定后回退市场查询将只读取该注册表。

---

## 七、安全边界与常见 CI 驳回排查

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
