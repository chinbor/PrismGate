# PrismGate 离线能力清单

运行 `node scripts/generate-inventory.mjs` 更新。插件声明的类别用于描述接入范围，实际可用模型由账号连接的服务返回。

| 插件 | 版本 | 类别 | 接入方式 |
| --- | --- | --- | --- |
| AI Studio | 1.0.0 | text, image, video, music, speech | 网页登录 / https://generativelanguage.googleapis.com/v1beta/openai |
| Google Colab | 1.0.4 | image, video, audio, speech, music | 网页登录（原生协议） |
| Flow | 1.0.0 | image, video | 网页登录（原生协议） |
| Flow Music | 1.0.0 | music | 网页登录（原生协议） |
| Gemini | 1.0.0 | text, image, speech | 网页登录（原生协议） |
| Grok | 1.0.0 | text, image, video | 网页登录（原生协议） |
| Muse | 1.0.0 | image, video, text | 网页登录（原生协议） |
| Vids | 1.0.0 | image, video, speech, music | 网页登录（原生协议） |

## 离线参考模型

以下模型不会自动加入路由。

- colab/voice-clone · T4
- colab/whisper-srt · CPU
- colab/foley · T4
- colab/stem-split · CPU
- colab/kokoro-tts · CPU
- colab/music-acestep · T4
- colab/rmbg · T4
- colab/video-to-gif · CPU
- colab/sdxl-lightning · T4
- colab/upscale-rife · T4
- colab/ltx-video · T4
- colab/talking-sonic · T4

## MCP 工具

- `list_models`
- `generate_image`
- `generate_video`
- `generate_music`
- `text_to_speech`
- `transcribe_audio`
- `get_capabilities`
- `route_preview`
- `get_analytics`
- `get_task`
- `cancel_task`
