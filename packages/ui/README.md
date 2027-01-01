# `@prismgate/ui`

PrismGate 桌面使用的 React 组件和主题工具。包版本是 `1.0.0`，不跟随应用的 `3.0.0-beta.1`。

## 内容

- `theme.ts` / `theme.css`：`dark`、`light`、`system` 三种模式，以及主题读写
- `primitives.tsx`：按钮、标签、图标、提示等基础控件
- `layout.tsx`：页面标题、面板、空状态、工具栏
- `forms.tsx`：输入、选择、开关、主题切换
- `overlay.tsx`：对话框
- `pagination.tsx`：分页
- `icons.ts`：图标路径
- `index.ts`：上述导出

主题通过 `data-theme` 切换语义变量。该包不依赖 Electron 或后台服务。

桌面入口从 `desktop/src/components.tsx` 再导出这些组件。插件界面扩展见 [插件开发指南](../../docs/plugin-development.md)。
