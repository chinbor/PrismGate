# @prismgate/ui

可复用的双主题（深色 Dark / 浅色 Light / 跟随系统 System）React + Tailwind v4 标准 UI 组件库。

## 特性

- **双主题 Design Tokens**：通过 `data-theme="dark" | "light"` 驱动全部语义变量（背景层次、边框、文字、主色、状态色、代码块、遮罩与滚动条），无硬编码深色假设。
- **零业务耦合**：不依赖 Electron、PrismGate 后台或具体产品列表，可直接复用于 PrismCanvas 等其他桌面或 Web 项目。
- **模块化组件**：
  - `theme.ts`：`THEMES`、`normalizeThemeMode`、`resolveTheme`、`applyTheme`、`getStoredTheme`、`setStoredTheme`、`subscribeSystemTheme`
  - `primitives.tsx`：`Icon`、`Logo`、`Tag`、`Badge`、`Button`、`NavItem`、`Tabs`、`StatCard`、`CodeBar`、`Toast`
  - `layout.tsx`：`Row`、`Panel`、`PageHeader`、`Group`、`Toolbar`、`Empty`、`Notice`、`InfoBar`
  - `forms.tsx`：`Field`、`Select`、`SearchBox`、`ThemeSwitcher`
  - `overlay.tsx`：`Modal`
