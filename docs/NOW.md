# PrismGate 当前状态（NOW）

> 本文为跨会话 30 秒接管入口（硬限制 ≤ 80 行，仅记录现行真相；阶段规划见 [ROADMAP.md](../ROADMAP.md)，历史验收档案见 [VERIFICATION.md](../VERIFICATION.md)）。

## 基线

- **当前源码版本**：`3.0.0-beta.2`（与 `package.json` 保持一致）
- **活跃主线**：`protocolVersion: 1` 零耦合协议封口 + 独立仓 Agent 自治基座 + 黑盒插件 SDK 契约自足包
- **已就绪未合入基线**：
  - `feat/account-prompt-select-field`（`608173ef`）：6 种通用账号表单原语封口、`protocol-contract-lock.test.mjs` 契约锁与领域词棘轮、三级 Agent 规则入口。
  - `feat/agent-foundation-and-blackbox-sdk`：独立仓 Agent 基建（`agent:resume`、`context:check`、`NOW.md`）与黑盒插件 SDK（`CONTRACT.md`、结构化校验报错、`prismgate test` Mock Host、`PROTOCOL_GAP.md`）。

## 明确排除项

- 外部产品插件（如 `autodl`、`colab` 等）不在本仓维护；本仓 `plugins/` 仅保留 9 个 `core-*` 内置模块。
- 开发具体产品插件期间，本仓宿主源码默认只读；确有协议缺口须由插件侧提交 `PROTOCOL_GAP.md` 并走「3 次法则」独立评估。
- 无负责人明确授权时，不发起真实云端建机/付费调用，不推送 `main` 或发布版本。

## 下一退出条件

1. 完成当前分支的 `npm run release:check`、`npm run test:sdk` 与仓外独立 SDK `.tgz` 黑盒演练。
2. 经负责人确认后，推送分支并合入 `main`。
3. 后续任何新插件开发均通过独立插件仓 + 打包版 `@prismgate/plugin-sdk` 黑盒完成，宿主仓保持 0 diff。
