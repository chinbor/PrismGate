# AI Studio

接入 Google AI Studio，提供对话、图片生成、语音合成（TTS）、音频转写及 Pro/Ultra 专属视频与音乐模型能力。

## 登录与接入方式

本插件严格区分两条计费通道，**订阅通道绝不会静默切换到按量付费 API Key**：

1. **网页订阅登录（默认推荐）**：点击「一键网页登录」后，插件会为该账号启动一个完全隔离的正版 Chrome/Edge 窗口（不影响日常浏览器数据）。登录完成并进入 AI Studio 页面后窗口自动优雅关闭，Cookie 与设备会话凭据持久化复用。
2. **官方 API Key（显式按量付费）**：如需走开发者项目独立配额，可点击「添加 API Key」指向官方 OpenAI 兼容端点 `https://generativelanguage.googleapis.com/v1beta/openai`。

## 支持的能力与订阅差异

| 类别 | 代表模型 | 账号要求 |
| --- | --- | --- |
| 对话 | `gemini-helium`、`gemini-4-hydrogen`、`gemini-3.8-flash`、`gemini-4-neon` | 基础模型免费可用，`gemini-4-neon` 等需 Pro/Ultra |
| 图片 | `gemini-3.1-flash-lite-image`、`gemini-nano-banana-3`、`gemini-3-pro-image` | 高阶生图模型需 Pro/Ultra |
| 语音合成 | `gemini-3.8-flash-tts`、`gemini-3.1-flash-tts-preview`、`gemini-2.5-pro-preview-tts` | 免费 / Pro 均可用 |
| 音频转写 | `gemini-transcribe-1`、`gemini-3.5-transcribe` | 免费 / Pro 均可用 |
| 视频 / 音乐 | `gemini-omni-1.2-flash`、`lyria-4`、`lyria-3.5` | 需 Google AI Pro / Ultra 并已激活 AI Studio 权益 |

## 高级配置（可选）

插件会自动探测本机已安装的 Google Chrome / Microsoft Edge，并在隔离目录按账号保存会话。如需自定义路径，可设置以下环境变量或在插件存储 `chrome-config` 中覆盖：

```env
AISTUDIO_BROWSER_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
AISTUDIO_PROFILES_DIR=D:\prismgate-profiles\aistudio
```

若本机额外运行了本地 WAA Sidecar，也可通过 `AISTUDIO_WAA_URL=http://127.0.0.1:2048` 显式接入。

## 常见问题

- **为什么看不到视频模型？** Google 已将旧 Veo 系列合并至 `gemini-omni-1.2-flash`，该模型仅对 Google AI Pro / Ultra 订阅账号开放，免费账号会自动过滤。
- **登录过期或触发 Google 验证怎么办？** 在「登录账号」中点击对应账号的「重新登录」，在弹出的隔离浏览器窗口中完成验证后会自动续登并恢复路由。
