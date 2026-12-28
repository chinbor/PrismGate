# PrismGate 新版桌面工作区

Windows 源码版需要 Node.js 24、npm 和已经配置好的 PrismGate 网关环境。在本目录执行以下命令。

```powershell
npm ci
node node_modules/electron/install.js
npm test
npm start
```

构建后，仓库的两个「启动管理器」脚本优先启动 Electron。未构建时仍可用原启动方式。当前便携版发包流程尚未切换。

## 边界

- Electron 45 主进程只允许本地入口调用 preload。原生文件夹选择只读取插件目录根部的两个清单文件。渲染端不持有控制令牌或子密钥明文。
- 独立 Node.js 服务使用 Fastify、随机回环端口和 SQLite。桌面在用户数据目录下的 service 子目录保存运行信息和数据库。关闭窗口不会结束后台。单独调试服务时可通过 PRISMGATE_NEXT_HOME 指定独立目录，默认使用 .runtime。
- products 下七个包声明产品与能力。src/packages.ts 解析 npm、GitHub、文件夹与示例。src/service.ts 管理预览、安装、回滚、市场缓存和偏好。新旧插件安装记录彼此独立。
- src/bridge.ts 只接入明确列出的本机业务操作。Python 管理器以 --service-only 提供现有产品执行能力，继续持有账号和任务。当前桌面支持路由预检和最近任务，不提供全局路由写入、作品文件浏览或付费生成。未配置网关时仍可浏览内置产品、安装本地声明包和使用设置。

## 界面规范

- src/theme.css 是 Tailwind CSS 4 入口。颜色、字号、圆角、页面边距统一在 @theme 声明。构建生成本地 dist/view.css，不访问 CDN。
- src/components.tsx 提供按钮、页面标题、导航、标签、工具栏、搜索、表单、列表行、面板、空状态、提示和原生弹窗。产品页仅组合共享组件。产品标志保留各自颜色。
- 新增页面时为可操作元素提供可见名称或辅助标签，分别验证加载中、空数据、失败、长文本和键盘关闭。npm test 在临时中文目录验证两种窗口大小、页面导航、安装和重连，不访问真实账号。
