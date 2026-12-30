# Google Vids

通过 Google Vids 文档编辑器上下文调用内置的图片、视频、语音和音乐 4 项创作能力。

## 为什么需要打开一个具体文档编辑页？

Google Vids 不提供公开的模型目录接口，其额度查询（`quotaSummary`）和素材生成均依赖具体 Vids 文档编辑页的初始化令牌（`espresso_api_key` 与 `docs-est`）。为避免擅自污染你的 Google Drive，插件**不会自动为你新建空白文档**。

## 完整使用步骤

1. 在「登录账号」中点击「一键网页登录」完成 Google 登录。
2. 若登录后停留在 Vids 列表首页（`docs.google.com/videos/`），此时模型列表与额度会显示为空：请点击该账号的「打开网页」，在网页中**新建或打开任意一个具体 Vids 文档编辑页**（地址形如 `https://docs.google.com/videos/d/.../edit`）并保持窗口打开。
3. 回到 PrismGate 点击「刷新账号」，插件会从当前编辑页提取上下文令牌，随即显示图片、视频、语音、音乐 4 项能力的剩余额度。

## 权限差异

- **基础账号**：可使用语音与音乐能力。
- **Google AI Pro / Workspace 订阅账号**：额外解锁 `vids-image` 图片生成与 `vids-video` 视频生成。
