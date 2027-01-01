# 提供方最小权限离线审计（Beta.2 R3）

以下是收紧权限前的历史快照。后续候选包与实机结果见[验收记录](../VERIFICATION.md)。Beta.2 已增加网页脚本目标域名检查。请求入口校验、页面子资源和进程直连的区别见[安全策略](../SECURITY.md)。

本记录只覆盖 5 个当前未声明 `permissions` 的已安装代码提供方：`flow`、`flowmusic`、`gemini`、`grok`、`vids`。结论来自公开清单、公开源码、SDK 校验和隔离临时副本上的假账号/桩实验。**离线通过不等于真机登录或生成成功。**

## 范围与停止条件

| 项 | 本次做法 |
| --- | --- |
| 宿主 | 工作区 PrismGate `3.0.0-beta.1`，分支 `beta2/verification-foundation`。对照了当前 `plugin-host.ts`、`profiles.ts`、SDK `validation.mjs` / `check.mjs` |
| 插件来源 | 本机已安装目录中的公开 `package.json`、`prism-plugin.json` 与 `files` 所列文件。只读复制到独立临时目录 |
| 未读取 | 账号库、Cookie、会话分区、用户素材、运行时数据库 |
| 未执行 | 真实登录、真实模型调用、浏览器窗口、外网请求、安装目录改写、仓库其他文件修改、提交或推送 |
| 唯一写入的仓库文件 | 本文 |
| 证据等级 | 静态清单/源码为 L0；离线协议与桩实验为 L1/L2 夹具。没有 L3 授权，也没有 L4 产物 |

实验结束后，5 个已安装目录公开文件的 SHA-256 与实验前一致。

## 宿主实际执行的边界

这些规则决定“拟清单”能否收紧权限，也决定哪些声明目前并不能强制过滤。

1. **未声明 `permissions` 的外部代码提供方不进入 Node `--permission`。** 当前这 5 个插件因此以完整本机权限运行。扫描会给出 `UNDECLARED_PERMISSIONS` 警告。
2. **声明了 `permissions`，且 `filesystem !== 'host'`，且 `cli` 为空时，** 外部提供方才会带 `--permission` 启动。`filesystem: 'none'` 不授予插件数据目录写权限；`ctx.store` 仍走宿主 RPC，不依赖插件自己写盘。
3. **`permissions.network` 只约束桌面网页桥的 `webFetch`。** 初始 URL 的主机名必须匹配名单。`webEval` 只检查 `browser !== false` 和 HTTPS，不按网络名单过滤页面地址。
4. **Node `--permission` 不限制网络。** 插件进程内的 `fetch()` 不受 `permissions.network` 约束。文档也写明：域名和命令声明不能当成对任意网络请求或进程行为的强制过滤。
5. **`mediaHosts` 只用于隔离会话预览。** 它与 `permissions.network` 分开校验。本次不建议为了省事把预览名单扩成 `*.google.com`。
6. **严格校验 `--strict` 会先拒绝 `@prismgate/` 官方作用域包名。** 这 5 个官方包即使补上权限，社区严格模式仍会失败。这与权限声明是分开的问题。

对照探针：未加 `--permission` 时，测试进程能读取临时金丝雀文件并拉起子进程；加上与宿主相同的限制后，这两类操作都被拒绝。该探针证明的是 Node 权限模式本身，不是这 5 个插件已经在真机桌面里完成同等限制。

## 建议清单总表

五个插件的公开源码都没有导入 `child_process` 或 `fs`。状态与配置走 `ctx.store` / `ctx.config`。因此最小文件系统建议为 `none`，不申请 CLI。五个都依赖网页会话；其中 SDK 的 `googleIdentity` 或插件自己的页面脚本会用到 `webEval`，因此 `browser` 建议为 `true`。若改成 `false`，身份识别和页面脚本会在桥上被拒绝。

| 插件 | 版本 | 当前声明 | 建议 `permissions` | 离线兼容 | 真机 |
| --- | --- | --- | --- | --- | --- |
| `flow` | 1.1.1 | 无 | 见下文 | 协议加载与空账号状态通过 | 未测 |
| `flowmusic` | 1.1.1 | 无 | 见下文 | 协议加载与空账号状态通过 | 未测 |
| `gemini` | 1.1.1 | 无 | 见下文 | 协议加载与空账号状态通过 | 未测 |
| `grok` | 1.2.1 | 无 | 见下文 | 协议加载与空账号状态通过 | 未测 |
| `vids` | 1.1.1 | 无 | 见下文 | 协议加载与空账号状态通过 | 未测 |

建议把 `cli` 省略，或写成空数组。不要声明 `filesystem: 'host'`，否则宿主不会启用 `--permission`。

---

## flow 1.1.1

**包摘要（当前安装副本）** `de13854870eb6716beada6a4b8ec02c1e1e2edf057850d1b385359e8f57e1fe5`

### 公开行为核对

| 面 | 观察 |
| --- | --- |
| CLI | 无 `child_process`，无 `prerequisites` |
| 文件系统 | 无 `fs` 导入。画幅配置读 `ctx.config` / `ctx.store`。参考图 L1 缓存在进程内 `Map` |
| 网络 | 源码主机：`flow.google.com`。清单 `mediaHosts`：`flow-content.google`、`*.googleusercontent.com`、`labs.google`、`storage.googleapis.com`。主路径是 `ctx.webEval`，页面内再 `fetch` 同源 RPC。参考图若为 URL，插件进程会直接 `fetch` |
| 浏览器 | `webEval` 执行额度查询、模型探测、生成与 reCAPTCHA 钩子。SDK `googleIdentity` 也会 `webEval` |
| Host RPC | `status` / `accounts` / `webAuthConfig` / `models` / `execute`。`webAuthConfig` 返回 `flow.google.com` 与 Google Cookie 域。存储键走宿主注入的账号与配置 |

当前非严格校验通过，但安全扫描为 `warn` / `UNDECLARED_PERMISSIONS`。宿主不会给它加 `--permission`。

### 建议声明

```json
{
  "network": [
    "flow.google.com",
    "labs.google",
    "flow-content.google",
    "*.googleusercontent.com",
    "storage.googleapis.com"
  ],
  "browser": true,
  "filesystem": "none"
}
```

`network` 覆盖源码主机和已声明的预览域名，便于以后若改走 `webFetch` 仍能通过桥。它**不能**阻止页面内 reCAPTCHA 或插件进程下载任意参考图 URL。

### 离线验证

- 临时副本补上上述声明后，非严格 `plugin:check` 通过，安全扫描 `pass`，无剩余发现。
- 无账号时，原始副本与受限副本都能完成 protocolVersion 1 握手；`status.running=false`，账号状态 `missing`；`accounts=[]`；`models=[]`。
- 假账号 + 本机桩桥：`models` 触发 `webEval https://flow.google.com/...`，桩返回空值后模型列表为空。没有访问未声明主机。
- 隔离 `PluginHost` 加载受限副本后，空账号 `status` / `accounts` 成功。

### 阻塞与未验证

- 未做真实 Google 登录、积分查询、生图或 Veo 视频。
- 参考图 URL 下载走插件进程 `fetch()`，收紧 `permissions.network` 后仍可能访问名单外地址。
- reCAPTCHA 与 Flow 页面子资源发生在浏览器会话内，不经过 `webFetch` 名单。
- 官方包名使 `--strict` 失败，原因是 `@prismgate/` 作用域，不是这份权限草案。

---

## flowmusic 1.1.1

**包摘要（当前安装副本）** `d80015feca669f25d4728625db6eb458f6a4d2f3d0d33f69b6d83904aba57bd3`

### 公开行为核对

| 面 | 观察 |
| --- | --- |
| CLI | 无 |
| 文件系统 | 无 `fs`。配置读 `ctx.config` / `ctx.store` |
| 网络 | 源码主机：`www.flowmusic.app`、`sb.flowmusic.app`。`mediaHosts`：`media.flowmusic.app`、`*.flowmusic.app`、`*.googleusercontent.com`、`storage.googleapis.com`。`httpFetch` 优先 `webFetch`，否则回退进程内 `fetch`。SSE 轮询优先进程内 `fetch`，失败再回退 `webFetch` |
| 浏览器 | 插件正文未直接调用 `webEval`。SDK `googleIdentity` 仍会为身份识别调用 `webEval` |
| Host RPC | 标准网页提供方方法。Cookie 域为 `flowmusic.app` / `www.flowmusic.app`。令牌刷新走 Supabase 主机 |

非严格校验通过，扫描 `warn` / `UNDECLARED_PERMISSIONS`。

### 建议声明

```json
{
  "network": [
    "www.flowmusic.app",
    "flowmusic.app",
    "*.flowmusic.app",
    "sb.flowmusic.app",
    "*.googleusercontent.com",
    "storage.googleapis.com"
  ],
  "browser": true,
  "filesystem": "none"
}
```

代码还读取未写入当前 `configSchema` 的 `baseUrl` / `supabaseBaseUrl`。若以后开放自定义 HTTPS 根地址，网络名单要同步扩展，否则 `webFetch` 会被桥拒绝。进程内 SSE `fetch` 目前不受该名单限制。

### 离线验证

- 补声明后非严格校验通过，扫描 `pass`。
- 空账号握手、`status`、`accounts`、`webAuthConfig`、`models` 与原始副本一致。
- 假账号没有 access token / Supabase Cookie 时，`discoverModels` 直接返回空列表，桩桥调用次数为 0。这只说明缺票时不会外呼，不能说明有票后的模型发现或出歌。
- 隔离 `PluginHost` 空账号加载成功。

### 阻塞与未验证

- 未验证真实登录、套餐/积分、模型目录、SSE 与音轨下载。
- 有票后的 `webFetch` 主机是否都能落在建议名单内，要等真机会话里的实际 URL。
- 进程内 `fetch` 回退仍是网络过滤缺口。
- `--strict` 仍因官方作用域失败。

---

## gemini 1.1.1

**包摘要（当前安装副本）** `9b8ed195fc3df88b0b16d18de990536adcad91d1cbb3233751b23a069098bcef`

### 公开行为核对

| 面 | 观察 |
| --- | --- |
| CLI | 无 |
| 文件系统 | 无 `fs`。配置读 store/config。分发文件含 `session.mjs` |
| 网络 | 源码主机：`gemini.google.com`。图片结果只抽取 `lh3.googleusercontent.com` URL，插件自己不下载。`mediaHosts` 另含 `contribution-rt.usercontent.google.com`、`*.google.com`、`storage.googleapis.com`。请求走 `webFetch` |
| 浏览器 | 套餐徽标识别使用 `webEval`；SDK `googleIdentity` 同样需要浏览器能力 |
| Host RPC | 标准网页提供方方法。Cookie 域 `.google.com`、`gemini.google.com`。`session.mjs` 把 `accounts.google.com` 跳转判为登录失效，但那是对已返回 URL 的检查 |

非严格校验通过，扫描 `warn` / `UNDECLARED_PERMISSIONS`。

### 建议声明

```json
{
  "network": [
    "gemini.google.com",
    "*.googleusercontent.com",
    "contribution-rt.usercontent.google.com",
    "storage.googleapis.com"
  ],
  "browser": true,
  "filesystem": "none"
}
```

不把 `mediaHosts` 里的 `*.google.com` 抄进 `permissions.network`。当前插件 API 调用的初始主机是 `gemini.google.com`。若真机 `webFetch` 跟随跳转或预览需要更多 Google 主机，应另开记录，而不是先放宽到整个 `google.com`。

### 离线验证

- 补声明后非严格校验通过，扫描 `pass`。
- 空账号协议调用成功。
- 假账号 + 桩桥：`models` 触发 `webFetch gemini.google.com`，桩返回 401 后模型列表为空。没有未声明主机。
- 隔离 `PluginHost` 空账号加载成功。

### 阻塞与未验证

- 未验证真实登录、动态模型目录、文本、图片或 TTS。
- 图片 URL 交给宿主预览/下载，预览仍取决于现有 `mediaHosts`，本次没有改预览名单。
- `--strict` 仍因官方作用域失败。

---

## grok 1.2.1

**包摘要（当前安装副本）** `a07c075efafaa1b1815d049a61fe534e30a5362a36eaf0a0f870d00ea08e4f2e`

### 公开行为核对

| 面 | 观察 |
| --- | --- |
| CLI | 无。Device OAuth / Grok Build 不在本插件内 |
| 文件系统 | 无 `fs`。默认画幅等配置读 `ctx.config` / `ctx.store` |
| 网络 | 源码主机：`grok.com`、`assets.grok.com`。Imagine 生图在页面里连 `wss://grok.com/ws/imagine/listen`。`mediaHosts`：`assets.grok.com`、`*.grok.com`、`*.x.ai`。对话、模型目录、额度走 `webFetch` |
| 浏览器 | 生图路径使用 `webEval` 打开 `https://grok.com/imagine`。清单带自定义 `pageIdentity`，需要 `webEval` |
| Host RPC | 标准网页提供方方法。Cookie 域含 `grok.com` 与 `x.ai`。本实验未调用 Build 插件 |

非严格校验通过，扫描 `warn` / `UNDECLARED_PERMISSIONS`。

### 建议声明

```json
{
  "network": [
    "grok.com",
    "*.grok.com",
    "assets.grok.com",
    "*.x.ai"
  ],
  "browser": true,
  "filesystem": "none"
}
```

`*.x.ai` 目前主要对应 Cookie / 预览主机，不是本次源码里的 `webFetch` 初始 URL。保留它是为了与已声明 `mediaHosts` 对齐，避免后续资源地址落到 `x.ai` 子域时被桥拒绝。WebSocket 发生在 `webEval` 页面内，不受 `webFetch` 名单约束。

### 离线验证

- 补声明后非严格校验通过，扫描 `pass`。
- 空账号协议调用成功。
- 假账号 + 桩桥：`models` 触发 `webFetch grok.com`，桩返回 401 后模型列表为空。
- 隔离 `PluginHost` 空账号加载成功。

### 阻塞与未验证

- 未验证真实 SSO、`/rest/models`、对话、Imagine 图或视频。
- 未测 Grok Build。Web 与 Build 仍应分开验收。
- `--strict` 仍因官方作用域失败。

---

## vids 1.1.1

**包摘要（当前安装副本）** `f25d2ef141dca9fc139f20437efb2d5d6c9d50bc7feccff338dbd2549ac5644e`

### 公开行为核对

| 面 | 观察 |
| --- | --- |
| CLI | 无 |
| 文件系统 | 无 `fs`。会读 `ctx.store` 中的 `ext-accounts/vids` 以恢复编辑页 URL |
| 网络 | 源码主机：`docs.google.com`、`appsgenaiserver-pa.clients6.google.com`。额度与生成优先 `webFetch`，失败则 `webEval` 页面内 `fetch`，再否则插件进程 `fetch`。下载媒体同样三级回退。`mediaHosts` 含 `*.googleusercontent.com`、`contribution-rt.usercontent.google.com`、`*.google.com`、`storage.googleapis.com` |
| 浏览器 | 探测已打开的编辑页、桥失败回退都依赖 `webEval`。清单 `riskNote` 写明需要打开 Vids 文档编辑页 |
| Host RPC | 标准网页提供方方法。Cookie 域 `.google.com`、`docs.google.com` |

非严格校验通过，扫描 `warn` / `UNDECLARED_PERMISSIONS`。

### 建议声明

```json
{
  "network": [
    "docs.google.com",
    "appsgenaiserver-pa.clients6.google.com",
    "*.googleusercontent.com",
    "contribution-rt.usercontent.google.com",
    "storage.googleapis.com"
  ],
  "browser": true,
  "filesystem": "none"
}
```

不把 `*.google.com` 写入 `permissions.network`。若真机下载地址落在其他 Google 主机，`webFetch` 会被拒绝并可能退回到页面内或进程内 `fetch`。这是上线前必须用真实编辑页核对的缺口。

### 离线验证

- 补声明后非严格校验通过，扫描 `pass`。
- 空账号协议调用成功。
- 假账号 + 桩桥：`models` 先 `webEval docs.google.com` 探测编辑页；桩返回空后模型列表为空。没有继续打到生成接口。
- 隔离 `PluginHost` 空账号加载成功。

### 阻塞与未验证

- 未打开真实 Vids 文档，未验证额度、图片、视频、语音或音乐。
- 媒体下载主机尚未用真实响应核对。
- 进程内 `fetch` 回退不受网络名单限制。
- `--strict` 仍因官方作用域失败。

---

## 验证记录

环境：Windows，Node `v24.18.0`。时间：2027-01-02。方法：把 5 个插件的公开文件复制到独立临时目录；原始副本保持无权限声明；另做只增加建议 `permissions` 的副本。插件进程通过 JSON-RPC 加载 `desktop/plugin-process.mjs`。未设置 `NODE_ENV=test`，因此没有走会短路真实 `status`/`models` 的桌面 fixture。

| 编号 | 对象 | 操作 | 结果 | 能说明什么 | 不能说明什么 |
| --- | --- | --- | --- | --- | --- |
| R3-01 | 5 个原始副本 | 非严格校验 + 安全扫描 | 校验通过，扫描 `warn` / `UNDECLARED_PERMISSIONS` | 当前安装包确实未声明权限 | 插件是否恶意 |
| R3-02 | 5 个原始副本 | `--strict --security` | 失败：官方 `@prismgate/` 作用域 | 社区严格模式不能直接用于这 5 个官方包 | 补权限后官方发布流程是否通过 |
| R3-03 | 5 个建议副本 | 非严格校验 + 扫描 | 全部通过，扫描 `pass` | 建议字段能被当前 SDK 接受，且源码 HTTPS 主机被名单覆盖 | 真机 `webFetch` URL 全集 |
| R3-04 | 原始副本，无账号 | 握手 / `status` / `accounts` / `webAuthConfig` / `models` | 全部成功；未登录；模型空列表 | 当前无权限包可按协议加载 | 登录或生成 |
| R3-05 | 建议副本，`--permission`，无账号 | 同上 | 与原始副本一致 | 在 `filesystem: none` 且无 CLI 的受限启动下，空账号协议仍可用 | 桌面 UI 安装预览或用户确认流 |
| R3-06 | 建议副本 + 假账号 + 本机桩桥 | `models` | `flow`/`gemini`/`grok`/`vids` 打到已声明主机；`flowmusic` 因无票未打桥；模型列表皆空 | 发现路径会走宿主网页桥，且本次没有未声明主机 | 真实上游 401/目录内容 |
| R3-07 | 建议副本 | 隔离目录 `PluginHost.registerExternal` 后 `status`/`accounts` | 5 个均成功，空账号 | 当前已构建的宿主加载器能注册并询问这些受限副本 | 便携包真机、登录窗口、生成 |
| R3-08 | Node 权限探针 | 读临时金丝雀、拉起子进程 | 无限制成功，有限制失败 | `--permission` 能挡住这两类本机操作 | 网络访问被挡住 |
| R3-09 | 已安装公开文件 | 实验前后哈希 | 一致 | 未改已安装目录 | 用户数据目录其他文件 |

假账号只使用随机本地标识和空 Cookie，不包含真实邮箱或会话。桩桥只监听本机回环，对 `webFetch` 返回 401，对 `webEval` 返回空值。

## 阻塞项

1. **真机登录与生成未做。** R3 的通过条件包含“逐插件收紧并验证登录与生成”。本次按授权停在离线实验，不能把上表写成真机成功。
2. **网络名单不是强制防火墙。** `flow`、`flowmusic`、`vids` 仍可能在插件进程内 `fetch`；`webEval` 页面可以访问页面自己加载的主机。只补清单而不改宿主，挡不住这些路径。
3. **真实媒体 URL 未采集。** `vids` 下载、`flow` 参考图、`gemini`/`grok` 结果地址都可能超出建议名单。真机第一次成功响应后要按实际主机复核，缺了再扩，不要预先写成 `*.google.com`。
4. **`flowmusic` 可配置根地址未进入当前 `configSchema`。** 若运行时改写了 `baseUrl` 或 `supabaseBaseUrl`，建议名单会不够。
5. **官方包无法用社区 `--strict` 验收。** 权限补齐后仍需走官方签名发布，而不是按社区作用域规则判断。
6. **安装确认与扩权展示未在本任务改 UI。** 工作区里另有权限展示相关未提交改动，本文不评估那些界面是否已经让用户看懂范围。
7. **未启动日常桌面实例，未打开浏览器。** 网页桥的真实 Chromium 行为、登录同步和保活都不在本次证据内。

## 建议的下一步（需另授权）

1. 在各插件仓库为对应版本补上本文建议的 `permissions`，重新计算包摘要并走官方发布。
2. 用隔离数据目录和测试账号，按插件分别做最小登录、模型发现和一次最小生成；下载地址记入网络名单复核。
3. 若要把 `permissions.network` 变成强制边界，需要宿主同时约束 `webEval` 与插件进程网络，或先去掉插件内的 `fetch` 回退。这超出本次“只写审计文档”的范围。
