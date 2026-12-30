## 变更说明

- 简述本次修改的目的、范围与变更类型（核心宿主 / 内置插件 / 社区插件入驻 / 文档与 CI）。

## 影响与风险

- 是否涉及插件协议（`prism-plugin.json` / `code-bundle`）、鉴权隔离、路由或市场索引？

## 通用验证清单

- [ ] 已运行 `npm run build`、`npm run test:unit` 与 `npm run test:integration` 并全部通过
- [ ] 已运行 `npm run inventory:check` 并确认清单同步
- [ ] 已确认未提交真实 API Key、Cookie、邮箱、数据库或本机运行数据

## 社区插件入驻 PR 附加清单（仅提交 `config/market-submissions.json` 时勾选）

- [ ] 已在插件仓库通过 `npm run plugin:check -- <插件目录> --strict` 校验
- [ ] 条目已锁定 40 位小写 GitHub Commit SHA 或精确 npm 版本 `x.y.z`
- [ ] 已运行 `node scripts/build-market.mjs && node scripts/build-market.mjs --check` 并一并提交 `config/plugin-market.json`
- [ ] 已在插件 `README.md` 与 `permissions` 中如实说明计费、网络域名、外部 CLI 与地区限制
