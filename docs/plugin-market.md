# PrismGate 插件市场与插件包 v1

市场页运行在本机。桌面端打开「插件市场」，浏览器访问 `http://127.0.0.1:18999/#plugins`。前提是管理器正在运行。无需另租服务器、部署数据库或注册市场账号。

## 如何分发

| 入口 | 发布者操作 | 用户看到的内容 |
| --- | --- | --- |
| 内置产品 | 随 PrismGate 发布 | 七个产品及本机状态、一个离线示例 |
| 社区清单 | 为 [plugin-market.json](../config/plugin-market.json) 提交 PR，写入固定版本或完整提交 | 点击同步后从主分支读取，按来源预览 |
| GitHub 发现 | 给公开仓库加 `prismgate-plugin` Topic，包放仓库根目录 | 点击同步后查询未归档仓库的首批 30 项，标记未审核 |
| 手动添加 | 分享 npm 规格、GitHub 地址或项目文件夹 | 无需申请收录，直接预览 |

内置产品与离线示例不依赖网络。两份远端列表分别缓存于当前控制台浏览器，网络失败时保留上次结果。同步只读索引，点选预览才读取具体包。首版不采集下载量、评分、账号或调用记录。GitHub 限流时仍可使用缓存、npm 和本地来源。

## 插件能做什么

目前为声明式能力视图。插件在一个既有产品内组合多项能力，使用该产品的账号、执行器与模型测试界面。插件不可替换内置 ID、读取凭据、注册新网关或改变全局路由。停用或卸载扩展不会停掉共享服务。需要关闭服务时独立操作内置产品。Google 的五个产品继续使用现有账号托管流程，Grok 和 Muse 各自独立。

| adapter | capabilities |
| --- | --- |
| flow | image、video |
| flowmusic | music |
| aistudio | text、image、video、music、speech |
| gemini | text、image |
| vids | image、video、speech |
| grok | web、build |
| muse | image、video、text |

声明能力用于筛选现有模型。实际可用性以运行时模型目录及产品授权为准。尚不支持社区 JS 执行器、第三方自绘界面或跨产品工作流。

## 从示例开始

复制 [Flow 视频示例](../config/plugin-examples/flow-video)，修改两个根文件。使用 npm 包名和三段式版本，两个版本必须一致。发布前换成自己的包名，并移除示例的 private 标记。不要放入账号、浏览器目录或任何凭据。

```json
{
  "name": "@example/prismgate-flow-video",
  "version": "1.0.0",
  "files": ["prism-plugin.json"],
  "prismGate": {"manifest": "./prism-plugin.json"}
}
```

```json
{
  "id": "flow-video",
  "name": "Flow 视频",
  "version": "1.0.0",
  "protocolVersion": 1,
  "adapter": "flow",
  "capabilities": ["video"]
}
```

与 PrismCanvas 共享 npm 包布局、清单路径、版本一致性和预览流程。宿主字段与适配器语义分别定义，不能直接互装。

1. 选择「安装插件 → 本地文件夹」，只选择插件本身的目录。浏览器会枚举文件名，控制台仅读取两个根文件并交给本机服务。
2. 核对插件 ID、适配器、能力及 SHA-256，确认后打开扩展，检查可见模型。打开模型不会触发付费生成。
3. 更新时重新预览。GitHub 支持 HTTPS 地址及可选的 #分支、标签、提交，读取前解析为提交。npm 支持公开 registry.npmjs.org 上的包名、latest 或精确版本，验证标准归档及 SHA-512。固定版本需手动修改规格。
4. 预览保留十分钟，仅供一次确认，不重复下载。安装状态保存在应用目录的 `data/plugins/plugins.json`，只保留上一个快照供回滚。同 ID 不允许直接切换包名或适配器。相同包名不代表来源可信，跨来源更新请核对提交和清单摘要。

## 收录及维护

以下是索引格式示例，地址为占位值。实际索引初始为空，上线前需把文件合入公共仓库的 main 分支。维护者检查作者、许可证、适配器范围和实际可加载性，再合并 PR。通过新版 PR 调整锁定版本，撤下条目不影响用户已安装的快照。

```json
{
  "schemaVersion": 1,
  "plugins": [
    {"kind": "npm", "spec": "@example/prismgate-flow-video@1.0.0"},
    {"kind": "git", "spec": "https://github.com/example/prismgate-demo#0123456789abcdef0123456789abcdef01234567"}
  ]
}
```

单个声明文件上限 256 KiB，npm 压缩包上限 2 MiB，解压上限 8 MiB。包内代码、依赖和生命周期脚本均不执行。CI 对索引结构、声明结构、完整性校验、版本回滚及离线界面流程进行测试。
