# PrismGate Microkernel v3 插件开发指南

PrismGate 采用 **Microkernel v3（微内核 + 万物皆插件）** 架构：宿主只负责微内核生命周期、安全验签、隔离调度与 UI 渲染，所有 AI 服务、界面主题、扩展面板和网关钩子均以标准包协议接入。开发者无需修改宿主源码，通过脚手架、离线测试夹具、本地自动热重载与静态安全体检即可完成全链路开发，并借助 Ed25519 签名聚合注册表或 GitHub Topic 自动分发给客户端用户。

---

## 一、四种插件形态与三层体系

### 1. 四种插件形态（`pluginKind`）

| `pluginKind` | 形态定位 | 运行方式与安全边界 | 典型用途 |
| --- | --- | --- | --- |
| **`provider`**（默认） | AI 服务插件 | 声明式 `openai-http` 由宿主直接解释（零代码执行）；代码插件 `webProvider` 运行在独立 Node 子进程中，经 JSON-RPC 2.0 通信并受 `--permission` 与整包 SHA-256 校验保护 | 接入文本 / 图像 / 视频 / 语音 / 音乐模型、网页订阅产品或外部 CLI / 算力平台 |
| **`theme`** | 纯零 XSS CSS Token 主题 | **零 JS 执行**，仅允许声明 `--prism-[a-z0-9-]` CSS 自定义属性，严格过滤 `url()`、`expression()`、`@import`、`javascript:` 与标签/括号字符 | 自定义暗色/亮色视觉配色、品牌皮肤与高对比度主题 |
| **`panel`** | 零 XSS 声明式 UI 面板 | **零 JS/HTML 执行**，通过 JSON Schema 声明 `stats`、`notice`、`kv`、`table`、`markdown` 五类受控块，由宿主 `DeclarativePanelView` 安全渲染 | 工作台状态看板、配额概览、团队提示板或只读监控视图 |
| **`middleware`** | 网关洋葱钩子 | 基于微内核 `pre-route`、`post-generate`、`on-task-error` 三阶段洋葱模型（`ctx, next`），支持随 Scope 挂载与逆序幂等卸载 | 路由重写、请求审计、响应后处理与统一错误处理 |

### 2. 三层插件体系

| 层级 | 来源与标识 | 分发与更新机制 |
| --- | --- | --- |
| **1. 内置开关（Core）** | 宿主内置 8 项核心模块（`core.overview`、`core.routes`、`core.tasks`、`core.analytics`、`core.access`、`core.storage`、`core.mcp`、`core.themes`） | 由 `core-plugins.ts` 管理 Scope 生命周期，支持在客户端「插件 → 内置功能」按项开关，或一键切换工作区预设（`full` / `gateway-minimal` / `creator-studio`） |
| **2. 官方签名仓（Official）** | `prismgate-dev/prismgate-plugin-<id>`（独立仓维护，包名 `@prismgate/plugin-<id>`） | 经聚合注册表 `prismgate-dev/plugin-registry` 双 CDN + Ed25519 离线验签后下发，支持一键热更新、Canary 启动自检自动回滚与恢复内置基线 |
| **3. 社区插件（Community）** | 任意公开 GitHub 仓库添加主题标签 `topic:prismgate-plugin` | 自动发现并过滤官方仓，客户端默认展示来源风险提示、声明权限、文件清单与 SHA-256 摘要，支持预览安装、提交更新检测与版本回滚 |

> 运行时目录解析严格遵循 **`dev > override > installed > builtin`** 四层优先级栈：本地开发热挂载（`dev`）可无侵入覆盖任意官方热覆盖（`override`）、社区已安装（`installed`）或内置基线（`builtin`）。

---

## 二、标准目录结构与清单协议

```text
prismgate-plugin-demo/
├── package.json         # 必需：包元数据、files 白名单与 prismGate 指针
├── prism-plugin.json    # 必需：Microkernel v3 插件清单
├── README.md            # 必需：使用说明（客户端安全渲染 Markdown）
├── icon.svg             # 推荐：48×48 纯静态 SVG（≤ 16 KiB，禁脚本与外链）
├── CHANGELOG.md         # 可选：更新日志（客户端详情页折叠展示）
├── index.mjs            # provider 代码插件必需：入口文件
└── lib/                 # 可选：最多 2 级安全子目录（禁 node_modules 与隐藏路径）
    └── helper.mjs
```

### 文件安全限制
- 仅允许 `.mjs`、`.json`、`.md`、`.svg` 四类无 BOM UTF-8 文本文件；
- 最多 **40 个文件**、单文件 ≤ **256 KiB**、整包 ≤ **2 MiB**、最多 **2 级子目录**；
- `icon.svg` 禁止 `<script>`、`<foreignObject>`、`on*=` 事件与外部 `href`；
- 建议显式声明 **`minHostVersion`**（如 `"1.0.0"`），宿主在加载/升级前校验协议兼容性，避免旧版宿主激活不兼容插件。

### 清单核心示例

#### 1. `theme` 主题插件（零 XSS CSS Token）

```json
{
  "id": "my-theme",
  "name": "Aurora Dark",
  "version": "1.0.0",
  "protocolVersion": 1,
  "minHostVersion": "1.0.0",
  "pluginKind": "theme",
  "summary": "低眩光深空蓝暗色主题。",
  "theme": {
    "id": "aurora-dark",
    "name": "极光暗夜",
    "mode": "dark",
    "tokens": {
      "--prism-bg-base": "#090d16",
      "--prism-bg-surface": "#0f1524",
      "--prism-accent": "#6366f1",
      "--prism-accent-bright": "#818cf8"
    }
  }
}
```

#### 2. `panel` 声明式 UI 面板（零 XSS Schema）

```json
{
  "id": "my-panel",
  "name": "Quota Board",
  "version": "1.0.0",
  "protocolVersion": 1,
  "minHostVersion": "1.0.0",
  "pluginKind": "panel",
  "summary": "只读声明式工作台状态面板。",
  "panel": {
    "id": "quota-board",
    "label": "配额看板",
    "group": "extensions",
    "order": 10,
    "schema": {
      "title": "资源概览",
      "description": "由宿主安全渲染的纯声明式界面。",
      "blocks": [
        {
          "type": "notice",
          "tone": "info",
          "text": "所有面板内容均为 JSON Schema 数据，不会执行第三方脚本。"
        },
        {
          "type": "stats",
          "items": [
            { "label": "状态", "value": "正常", "hint": "声明式示例" }
          ]
        }
      ]
    }
  }
}
```

#### 3. `provider` 代码插件（`webProvider` + `minHostVersion`）

```json
{
  "id": "demo-web",
  "name": "Demo Web",
  "family": "社区扩展",
  "version": "1.0.0",
  "protocolVersion": 1,
  "minHostVersion": "1.0.0",
  "adapter": "demo-web",
  "entry": "index.mjs",
  "accountDriver": "web",
  "capabilities": ["text", "audio"],
  "summary": "运行在独立进程中的社区适配器插件。",
  "permissions": {
    "network": ["example.com"],
    "cli": [],
    "browser": false,
    "filesystem": "plugin-data"
  }
}
```

---

## 三、脚手架生成插件模板

使用 `@prismgate/plugin-sdk` 提供的 CLI（或主仓 `npm run plugin:new`）可一键生成符合规范的插件骨架：

```bash
# 1. 生成纯零 XSS 主题插件
prismgate-plugin new my-theme --template theme --name "Aurora Dark"

# 2. 生成零 XSS 声明式 UI 面板插件
prismgate-plugin new my-panel --template panel --name "Quota Board"

# 3. 生成独立进程 webProvider 代码插件（含 index.mjs、icon.svg、README.md 与 permissions 样例）
prismgate-plugin new my-web --template web --name "Demo Web"

# 4. 生成零代码声明式 openai-http 插件
prismgate-plugin new my-http --template http --name "Demo HTTP" --baseUrl https://api.example.com/v1
```

在 PrismGate 主仓内开发时，也可直接通过脚本入口运行：

```bash
npm run plugin:new -- my-theme --template theme --name "Aurora Dark"
npm run plugin:new -- my-panel --template panel --name "Quota Board"
npm run plugin:new -- my-web --template web --name "Demo Web"
```

---

## 四、离线单元测试（`@prismgate/plugin-sdk/testing`）

无需启动 Electron 或真实账号，即可用 `@prismgate/plugin-sdk/testing` 在 `node:test` 中对 `webProvider` 插件做离线单元验证：

```js
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMockPluginContext, createMockWebFetch } from '@prismgate/plugin-sdk/testing';
import createPlugin from './index.mjs';

test('discoverModels 与 execute 离线单测', async () => {
  const plugin = createPlugin();
  const mockFetch = createMockWebFetch([
    {
      match: 'https://example.com/api/chat',
      method: 'POST',
      response: { status: 200, body: { reply: 'hello from mock' } },
    },
  ]);

  const ctx = createMockPluginContext({
    pluginId: 'my-web',
    fetch: mockFetch,
    accounts: [{ id: 'acc-1', label: '测试账号', cookies: { session_id: 'demo-cookie' } }],
  });

  const models = await plugin.discoverModels(ctx);
  assert.ok(Array.isArray(models) && models.length > 0);

  const res = await plugin.execute({
    ctx,
    model: models[0].id,
    prompt: '你好',
  });
  assert.equal(res.status, 200);
  assert.equal(mockFetch.calls.length, 1);
});
```

运行测试：

```bash
node --test
```

> 离线夹具仅用于验证协议、请求组装、错误分支与存储交互；涉及真实登录态、配额或计费的行为仍需在桌面端真机联调验收。

### 3. 多账号池轮转与分模态冷却接入规范（Provider 必读）

宿主调度器不硬编码任何厂商错误文本。Provider 插件在 `execute()` 中捕获上游限流、配额耗尽、余额不足或库存不足时，必须将其翻译为标准故障转移信号（推荐使用 `@prismgate/plugin-sdk` 导出的 `failoverError`）：

```js
import { failoverError } from '@prismgate/plugin-sdk';

// 场景 1：仅当前模型/模态额度耗尽（例如生图额度用完，但对话仍可用）
return failoverError({
  code: 'IMAGE_QUOTA_EXHAUSTED',
  error: '当前账号生图额度已用尽，自动切换其他可用账号',
  cooldownScope: 'model',
  retryAfterMs: 5 * 60 * 1000,
});

// 场景 2：整号配额/余额耗尽（例如周总限额或钱包余额低于安全水位）
return failoverError({
  code: 'ACCOUNT_QUOTA_EXHAUSTED',
  error: '当前账号本周期额度已耗尽，冷却后自动恢复',
  cooldownScope: 'account',
  retryAfterMs: 5 * 60 * 1000,
});
```

关键边界约束：
- **防重复扣费**：异步任务（视频生成、云端算力推理等）一旦上游可能已受理，**严禁**返回 `retryable: true`，应返回 `status: 502` + `retryable: false`（如 `SUBMISSION_UNKNOWN`），由幂等键保护；
- **契约单测**：使用 `@prismgate/plugin-sdk/testing` 导出的 `assertFailoverContract(result, { cooldownScope })` 在单元测试中强制验证故障转移响应格式。

---

## 五、本地热挂载、300ms 自动热重载与诊断日志

### 1. 热挂载配置（二选一）

**方式一：环境变量 `PRISMGATE_DEV_PLUGINS`**（支持传入多个插件目录或父目录；Windows 下请用 `;` 或换行分隔）：

```powershell
$env:PRISMGATE_DEV_PLUGINS = "<plugins-workspace>/prismgate-plugin-muse;<plugins-workspace>/prismgate-plugin-autodl"
npm run dev --prefix desktop
```

```bash
export PRISMGATE_DEV_PLUGINS="/path/to/prismgate-plugin-muse:/path/to/prismgate-plugin-autodl"
npm run dev --prefix desktop
```

**方式二：仓库根目录 `.prismgate-dev.json`**（已加入 `.gitignore`，推荐日常开发使用）：

```json
{
  "plugins": [
    "../prismgate-plugin-muse",
    "../prismgate-plugin-autodl"
  ]
}
```

### 2. `fs.watch` 300ms 自动热重载
- 本地热挂载插件会由网关 `dev-plugins.ts` 监听目录变更，保存 `.mjs`、`.json`、`.md`、`.svg` 文件后自动触发 **300ms 防抖热重载**，刷新插件代码、清单与模型列表；
- 桌面端插件详情页标题栏会同时显示 **`本地开发`** 标签与绿色微标 **`自动热重载已开启`**，且仍保留手动 **`重载代码`** 按钮；
- 移除配置或环境变量并重启后，插件自动回退到随包基线或已安装版本；挂载模式下隐藏「卸载」按钮防止误删本地仓库。

### 3. 插件详情页「运行与开发日志」排查技巧
- 打开任意插件的 **「使用说明」** 页签并滚到底部，即可看到可折叠的 **「运行与开发日志」** 面板（对 `devMount` 插件默认展开，对普通插件点击后自动拉取）；
- 日志按级别以圆点区分颜色（`error` 红 / `warn` 琥珀 / `info` 柔和灰蓝），展示 `HH:MM:SS` 时间、来源标签（`RPC` / `热重载` / `生命周期` / `stderr`）、方法名、耗时（如 `42ms`）及脱敏后的消息正文；
- 支持一键 **`刷新日志`** 与 **`清空`**，适合排查：
  - 热重载防抖是否成功触发、是否存在语法或清单错误；
  - `discoverModels`、`execute`、`syncWebAccount` 等 RPC 调用耗时与报错栈；
  - 子进程 `stderr` 输出与生命周期重启原因（凭据、令牌与 Cookie 会自动脱敏）。

---

## 六、SAST 安全体检、`minHostVersion` 与签名注册表发布

### 1. SAST 静态安全体检

提交或发布前，建议同时执行严格模式与静态安全扫描：

```bash
# 标准严格预检（BOM、README、HTTPS、icon.svg 与整包 SHA-256）
npm run plugin:check -- ./my-web --strict

# SAST 静态安全体检（扫描动态 eval / Function、危险子进程、凭据外传与权限越界等风险）
npm run plugin:check -- ./my-web --security

# 开发期实时监听校验
npm run plugin:check -- ./my-web --watch
```

> `theme` 与 `panel` 声明式插件天生零 JS 执行，安全扫描直接判定为 `pass`。`provider` 代码插件若触发高危 SAST 发现项，请优先移除不必要能力或在 `permissions` 中如实声明并补充说明。

### 2. `minHostVersion` 协议兼容声明
- 在 `prism-plugin.json` 顶层填写 semver 字符串 `"minHostVersion": "1.0.0"`；
- 宿主在预检、安装、热更新与启动加载时都会校验当前宿主版本是否满足 `minHostVersion`，版本不足时在激活前明确拒绝并给出升级提示。

### 3. 官方签名聚合注册表 `prismgate-dev/plugin-registry` 与社区自动发现
- **官方聚合注册表**：`prismgate-dev/plugin-registry` 将官方插件元数据、完整 `fileList` 与整包 `bundleSha256` 聚合为 `registry.json` 并附带 `registry.sig`（**Ed25519 签名 + SHA-256**），通过双 CDN 镜像分发：
  1. GitHub Pages：`https://prismgate-dev.github.io/plugin-registry/registry.json`
  2. jsDelivr 镜像：`https://cdn.jsdelivr.net/gh/prismgate-dev/plugin-registry@gh-pages/registry.json`
- **客户端验签与构建期拉取**：
  - 运行时 `packages/gateway/src/registry-client.ts` 使用内置公钥（可用 `PRISMGATE_REGISTRY_PUBLIC_KEY` 覆盖）对原始字节执行离线验签，任一镜像失败自动回退下一镜像，篡改签名立即拒绝；
  - CI/发版构建期使用 `node scripts/fetch-official-plugins.mjs [outputDir] [pluginId] [--dry-run]` 拉取并校验 `Ed25519 + bundleSha256` 后再写入本地目录。
- **社区自动发现**：
  - 将插件推送到公开 GitHub 仓库，通过 `npm run plugin:check -- <dir> --strict --security` 后，在仓库 **About → Topics** 添加 **`prismgate-plugin`**；
  - 客户端在「插件 → 社区插件」即可自动发现，支持 `checkTopicUpdates` 检测新提交、对比权限与变更日志并一键升级/回滚。

---

## 七、常见校验驳回排查

| 报错现象 | 原因 | 解决办法 |
| --- | --- | --- |
| `包含 UTF-8 BOM` / `Unexpected token` | Windows PowerShell 5.1 默认写入了 UTF-8 BOM | 使用编辑器或 Node `writeFileSync(..., 'utf8')` 保存为无 BOM UTF-8 |
| `主题变量 ... 包含不安全的 CSS 内容` | `theme.tokens` 中出现 `url()`、`@import`、`expression()` 或非法字符 | 仅使用 `--prism-[a-z0-9-]` 与纯色值/尺寸/字体变量 |
| `面板第 N 个块格式无效` | `panel.schema.blocks` 使用了未支持的块类型或超长字段 | 仅使用 `stats`、`notice`、`kv`、`table`、`markdown` 五类受控块 |
| `minHostVersion 格式无效` | 写了非 semver 范围或空字符串 | 改为标准语义化版本，如 `"1.0.0"` |
| `代码插件清单无效` / `文件列表无效` | 缺 `README.md`、`prism-plugin.json` 或入口文件，或包含越界/深层路径 | 运行 `npm run plugin:check -- <dir> --strict` 定位问题文件 |
| `icon.svg 包含不允许的脚本、事件或外链属性` | SVG 中混入了 `<script>`、`foreignObject`、`on*=` 或外链 | 导出为纯静态 `<path>`/`<rect>`/`<circle>` SVG（≤ 16 KiB） |
| `Ed25519 签名或 SHA-256 校验未通过` | 聚合注册表内容被篡改或公钥与签名不匹配 | 核对镜像源与 `PRISMGATE_REGISTRY_PUBLIC_KEY`，切勿跳过验签 |
