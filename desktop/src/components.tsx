import React from 'react';
import { Logo as BaseLogo } from '../../packages/ui/src/index.js';
import { iconById, icons } from './icons.js';

export {
  Badge,
  Button,
  Card,
  CodeBar,
  DataTable,
  Empty,
  EmptyState,
  Field,
  Group,
  Icon,
  InfoBar,
  Input,
  LoadingState,
  Modal,
  NavItem,
  Notice,
  PageHeader,
  Panel,
  Row,
  SearchBox,
  Select,
  Spinner,
  StatCard,
  THEME_OPTIONS,
  THEME_STORAGE_KEY,
  Tabs,
  Tag,
  ThemeSwitcher,
  ThemeToggle,
  Toast,
  Toolbar,
  applyTheme,
  cn,
  detectSystemPrefersDark,
  getStoredTheme,
  normalizeThemeMode,
  resolveTheme,
  setStoredTheme,
  subscribeSystemTheme,
} from '../../packages/ui/src/index.js';
export type { BadgeTone, ButtonProps, DataTableColumn, ResolvedTheme, ThemeMode } from '../../packages/ui/src/index.js';

export function hasBuiltinLogo(id?: string): boolean {
  return Boolean(id && iconById[id]);
}

export function Logo({ i, id, size = 20, boxed = true }: { i?: number; id?: string; size?: number; boxed?: boolean }) {
  const svg = (id && iconById[id]) || (typeof i === 'number' ? icons[i] : '') || '';
  return <BaseLogo svg={svg} size={size} boxed={boxed} />;
}
