# 更新日志

## [1.0.4] - 2026-12-31

### 调整
- 暂时下线 `talking-minimax-h3`（MiniMax-H3 精品口播 A100 配方），避免在 `google-colab-cli` 尚未支持直申 A100 机器前通过网关对外暴露该模型；待上游 CLI 支持 A100 申请后再行开放。
- 精简插件摘要、说明文档与注意事项，聚焦当前可用的 12 个 CPU / T4 CLI 配方。
- 正式收纳为 PrismGate 官方插件（`@prismgate/plugin-colab`）。

## [1.0.3] - 2026-12-31

### 修复
- 在 `prism-plugin.json` 中声明 `permissions.browser: true` 并在 `permissions.network` 补充 `"accounts.google.com"`，修复 `web-bridge` 返回 `403` 导致的 Colab 登录账号邮箱、昵称与 Pro / Pro+ 订阅等级丢失问题。

### 新增与优化
- 在 `recipes.json` 中为全部 13 个配方补充按模型真实类型定制的 `samplePrompt` 与 `testMediaHint` 通用字段。
- 在 `runner.mjs` 中新增零依赖纯 Node 示例测试素材构造（16kHz 单声道/双音 PCM WAV 音频与 256×256 几何主体/人像 PNG 图片）：收到 `testMode: true` 或缺少所需媒体输入时自动补齐轻量合法示例载荷，按配方类型正确传递 `prompt` / `input` 及音频、图片、视频字段，同时保留未登录中文引导提示、`cli-leases` 清理与超时自动释放租约逻辑。

## [1.0.2] - 2026-12-31

### 新增
- 为 `prerequisites` 中的 `colab` CLI 补充 PrismGate 通用声明式安装与版本更新字段（`versionArgs`、`install`、`registry`、`postInstallHint`），支持在插件详情页一键安装或升级 `google-colab-cli`。

### 优化
- `resolveColabCli` 新增 Windows 常见 Python 用户目录自动发现（`%LOCALAPPDATA%\Programs\Python\Python*\Scripts\colab.exe`、`%APPDATA%\Python\Python*\Scripts\colab.exe`）及 `where colab` / `which colab` 系统路径探测。
- 检测到本机已安装 `colab` CLI 且存在已启用账号或已绑定配置时，CPU / T4 CLI 配方模型不再因缺少私有配置文件而被死锁为离线状态，支持在「模型能力」中直接试运行。
- 当本机 CLI 尚未完成 `colab auth login` 授权或缺少独立配置文件时，`executeColabRecipe` 返回清晰可操作的中文错误提示，避免静默卡死，同时保留账号隔离锁与超时自动释放租约机制。

## [1.0.1] - 2026-12-30

- 补充 `permissions` 权限声明与 `colab` CLI 环境自检 `prerequisites`。
- 新增插件内置矢量图标 `icon.svg`。

## [1.0.0] - 2026-12-30

- 初始发布：支持 Google Colab 隔离网页登录、CU 余额查询、声明式 `recipes.json` 配方清单与 A100 Notebook 手册引导。
