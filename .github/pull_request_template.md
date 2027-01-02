## 变更说明

- 简述本次修改的目的、范围与变更类型（宿主 / 核心模块 / 文档与 CI）。

## 影响与风险

- 是否涉及插件协议（`prism-plugin.json`）、鉴权隔离、路由或社区发现规则？

## 通用验证清单

- [ ] 已运行 `npm run lint`、`npm run build`、`npm run test:sdk`、`npm run test:unit` 与 `npm run test:integration` 并全部通过
- [ ] 已运行 `npm run inventory:check` 与 `npm run context:check` 并确认清单与上下文索引同步
- [ ] 已确认未提交真实 API Key、Cookie、邮箱、数据库或本机运行数据（含 `/.cache/`）
- [ ] 已确认未在宿主或 SDK 中按产品插件名硬编码分支
- [ ] 若改动插件协议契约（`prism-plugin.json` / `index.d.ts` / `validation.mjs`），已确认满足 3 次法则、使用陌生虚构插件验证并同步更新 `tests/unit/protocol-contract-lock.test.mjs`、`packages/plugin-sdk/CONTRACT.md` 与 `docs/plugin-development.md`
- [ ] 仅在验收或发版任务时更新 `VERIFICATION.md`（日常修复/功能开发无需追加流水账）
