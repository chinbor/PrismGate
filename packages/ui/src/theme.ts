export type ThemeMode = 'dark' | 'light' | 'system';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'prismgate-theme';

export const THEME_OPTIONS: ReadonlyArray<{ value: ThemeMode; label: string; description: string }> = [
  { value: 'dark', label: '深色主题', description: '暗夜深空低眩光配色' },
  { value: 'light', label: '浅色主题', description: '极简明亮高对比配色' },
  { value: 'system', label: '跟随系统', description: '自动同步操作系统深浅外观' },
];

export function normalizeThemeMode(input: unknown): ThemeMode {
  return input === 'light' || input === 'dark' || input === 'system' ? input : 'dark';
}

export function resolveTheme(mode: ThemeMode, prefersDark = true): ResolvedTheme {
  if (mode === 'light') return 'light';
  if (mode === 'dark') return 'dark';
  return prefersDark ? 'dark' : 'light';
}

export function detectSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function getStoredTheme(storageKey = THEME_STORAGE_KEY): ThemeMode {
  try {
    if (typeof localStorage === 'undefined') return 'dark';
    return normalizeThemeMode(localStorage.getItem(storageKey));
  } catch {
    return 'dark';
  }
}

export function setStoredTheme(mode: ThemeMode, storageKey = THEME_STORAGE_KEY): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(storageKey, normalizeThemeMode(mode));
    }
  } catch {}
}

export function applyTheme(
  mode: ThemeMode,
  target: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
  prefersDark = detectSystemPrefersDark(),
): ResolvedTheme {
  const resolved = resolveTheme(normalizeThemeMode(mode), prefersDark);
  if (target) {
    target.dataset.theme = resolved;
    target.dataset.themeMode = normalizeThemeMode(mode);
    target.style.colorScheme = resolved;
  }
  return resolved;
}

const CUSTOM_THEME_TOKEN_KEY_RE = /^--prism-[a-z0-9-]{1,64}$/;
const UNSAFE_THEME_TOKEN_VALUE_RE = /url\s*\(|javascript:|;|[{}]|[\r\n\0]/i;
const appliedCustomTokens = new WeakMap<HTMLElement, Set<string>>();

export function clearCustomThemeTokens(
  target: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
): void {
  if (!target) return;
  const keys = appliedCustomTokens.get(target);
  if (!keys || keys.size === 0) return;
  for (const key of keys) {
    target.style.removeProperty(key);
  }
  keys.clear();
}

export function applyCustomThemeTokens(
  tokens?: Record<string, string>,
  target: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
): string[] {
  if (!target) return [];
  clearCustomThemeTokens(target);
  if (!tokens || typeof tokens !== 'object') return [];
  let keys = appliedCustomTokens.get(target);
  if (!keys) {
    keys = new Set<string>();
    appliedCustomTokens.set(target, keys);
  }
  const applied: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(tokens)) {
    const key = rawKey.trim();
    if (!CUSTOM_THEME_TOKEN_KEY_RE.test(key)) continue;
    if (typeof rawValue !== 'string') continue;
    const value = rawValue.trim();
    if (!value || value.length > 256 || UNSAFE_THEME_TOKEN_VALUE_RE.test(value)) continue;
    target.style.setProperty(key, value);
    keys.add(key);
    applied.push(key);
  }
  return applied;
}

export function subscribeSystemTheme(onChange: (prefersDark: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = (event: MediaQueryListEvent) => onChange(event.matches);
  mql.addEventListener?.('change', listener);
  return () => mql.removeEventListener?.('change', listener);
}
