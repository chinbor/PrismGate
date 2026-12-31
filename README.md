<p align="center">
  <img src="./assets/logo.png" width="96" height="96" style="border-radius: 22px" alt="PrismGate Logo" />
</p>
<h1 align="center">PrismGate</h1>
<p align="center">
  <img src="https://img.shields.io/badge/Microkernel-v3-f05110?style=flat&amp;labelColor=17171c" alt="Microkernel v3" />
</p>

本地多模态网关。Windows 客户端使用 Electron 和 React，独立 Node.js 后台提供本机 HTTP 接口、SQLite 任务记录和独立插件进程。关闭窗口会隐藏到托盘。

**当前为 Node 迁移预览版。** 桌面、MCP、测试和发布流程均使用 Node.js 24。历史网页账号、订阅权益、上游专用任务和算力会话尚未等价迁移。请使用独立目录试用，保留旧版和原数据。

## 使用便携包

1. 解压到可写的新目录，打开 `PrismGate.exe`。不需要安装开发工具。
2. 在「插件」选择产品，创建独立网页会话后打开产品页面。仅在信任当前安装时同步登录态，插件可保存和使用该会话的认证数据。请保护本机数据目录。
3. 在「模型能力」检查服务返回的模型。进入「API 接入」创建本机子密钥，用 Bearer 鉴权访问 `http://127.0.0.1:18998/v1/models`。实际端口以界面显示为准。
4. 需要 MCP 时，在客户端配置命令 `runtime/node.exe`、参数 `desktop/mcp.mjs`，工作目录为解压目录。通过 `GM_API_KEY_FILE` 指向仅含子密钥的私有文件，可用 `GM_BASE_URL` 指定本机地址。

网页账号、API Key 和远端算力分别授权。网页模型目录不保证服务可用。Colab 仅提供目录和 Notebook 引导，自动执行尚未实现。

## 找回旧版作品

在「任务与作品」点击「只读打开旧库」，选择旧版程序目录或 data 目录。旧库可搜索、翻页和查看提示词、文本及本地媒体。单次详情最多预览 32 MiB，旧版外链不会自动访问。断开旧库会清除路径关联，原文件保留。旧账号、密钥和待处理任务不会随旧库连接转入当前网关。

「模型能力」里的在线试运行会向上游发送真实请求，可能消耗额度。已提交的异步任务可在「任务与作品」点击「查询进度」。结果待确认时请先检查产品网页，避免重复扣费。

## 加载本地 Prism 插件

打开「安装插件 → 本地 tgz」选择带有 prism 声明的独立 npm 压缩包。必须随包提供所有依赖。导入只解包和校验。进入插件详情核对来源和摘要，再选择「核对并授权」。可随时撤销信任或卸载。授权后会运行本机代码，进程隔离不等于安全沙箱。

当前共享 v1 只接受无需权限的免费 text.generate，使用非流式对话接口。每次执行重新报价。内置适配器和启用的社区 webProvider 可使用自己的网页会话与账号。市场声明包没有执行权限。

## 本地开发

```powershell
npm ci --prefix desktop
node desktop/node_modules/electron/install.js
npm run dev --prefix desktop
```

```powershell
npm test --prefix desktop
node scripts/generate-inventory.mjs --check
node desktop/stage.mjs dist/PrismGate
node scripts/stage-source.mjs dist/PrismGate-source
```

暂存目录必须为空。先压缩再在新的解压目录运行 `node desktop/portable-test.mjs <目录>`，测试会在该目录写入临时配置。

## 插件开发

```powershell
node packages/plugin-sdk/cli.mjs new my-provider --baseUrl https://api.example.com/v1
npm test --prefix my-provider
npm pack ./my-provider
```

使用 `npm run dev --prefix my-provider` 监听清单。[Microkernel v3](docs/plugin-development.md) 将插件分为三类。

- **内置功能**可在「插件 → 内置功能」逐项开关，也可通过工作区预设一次切换 8 项核心模块。
- **官方插件**通过 `prismgate-dev/plugin-registry` 注册表分发。客户端验证 Ed25519 签名后可热更新，也可恢复内置版本。
- **社区插件**通过 GitHub 搜索 [`topic:prismgate-plugin`](https://github.com/topics/prismgate-plugin) 自动发现。发布时给公开仓库添加 `prismgate-plugin` 主题即可。

市场预览从 npm、GitHub 和本地目录读取文件，不执行安装脚本。社区 webProvider 安装启用后可在独立 Node 进程中执行代码，具有本机文件和网络访问权限，请仅安装可信来源。独立 SDK 调试服务仅实现模型列表和非流式对话。完整的桌面接口由桌面后台提供。

- [插件开发指南](packages/plugin-sdk/README.md)
- [架构和迁移范围](docs/architecture.md)
- [离线能力清单](docs/inventory.md)
- [开发协作指引](AGENTS.md)
- [安全说明](SECURITY.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)
