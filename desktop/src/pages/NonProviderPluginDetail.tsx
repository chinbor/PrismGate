import React, { useEffect, useMemo, useState } from 'react';
import { Badge, Button, ColorInput, EmptyState, Input, Notice, Panel, Range, Select, Switch, Tabs, Tag } from '../components.js';
import { MarkdownView } from './MarkdownView.js';
import { PluginLogsPanel } from './PluginLogsPanel.js';
import type { RegisteredPanelItem } from './DeclarativePanelView.js';
import { readThemeCss, themeDefaultPreset, themeHasCustomCss } from '../ThemeEffectsCanvas.js';

const MIDDLEWARE_STAGES = [
  { id: 'pre-route', label: 'pre-route', hint: '路由前改写' },
  { id: 'pre-generate', label: 'pre-generate', hint: '生成前处理' },
  { id: 'post-generate', label: 'post-generate', hint: '生成后处理' },
  { id: 'on-task-error', label: 'on-task-error', hint: '任务失败兜底' },
] as const;

const THEME_PREF_FIELDS: ConfigField[] = [
  { key: 'effectsEnabled', label: '启用氛围特效', type: 'boolean', default: true, description: '关闭后不再绘制主题 Canvas 特效。' },
  {
    key: 'effectPreset',
    label: '特效预设',
    type: 'select',
    default: 'inherit',
    options: [
      { value: 'inherit', label: '跟随主题' },
      { value: 'none', label: '关闭' },
      { value: 'particles', label: '粒子星尘' },
      { value: 'aurora', label: '极光' },
      { value: 'grid-pulse', label: '脉冲网格' },
      { value: 'rain', label: '霓虹微雨' },
      { value: 'spotlight', label: '鼠标聚光灯' },
    ],
  },
  { key: 'effectOpacity', label: '不透明度', type: 'number', min: 0, max: 1, default: 0.55 },
  { key: 'effectSpeed', label: '速度', type: 'number', min: 0.2, max: 3, default: 1 },
  { key: 'effectDensity', label: '密度', type: 'number', min: 0.2, max: 2, default: 1 },
  { key: 'effectInteractive', label: '鼠标互动', type: 'boolean', default: true },
  { key: 'customCssEnabled', label: '启用自定义样式', type: 'boolean', default: true, description: '关闭后忽略主题自带的 theme.css。' },
];

type ConfigField = {
  key: string;
  label: string;
  type: 'boolean' | 'string' | 'number' | 'select' | 'color' | string;
  min?: number;
  max?: number;
  default?: unknown;
  description?: string;
  options?: Array<string | { value?: string; label?: string }>;
  step?: number;
};

export type NonProviderPluginDetailProps = {
  tab: number;
  setTab: (value: number) => void;
  ext: any;
  pack: any;
  logo: React.ReactNode;
  loading: boolean;
  registeredPanels: RegisteredPanelItem[];
  activeThemeId: string;
  onToggle: () => void;
  onOpenVersions: () => void;
  onRollback: () => void;
  onUninstall: () => void;
  onApplyTheme: (themeId: string) => void;
  onOpenPanel: (panelId: string) => void;
  onLoadConfig: () => Promise<any>;
  onSaveConfig: (config: Record<string, unknown>, reset?: boolean) => Promise<any>;
  onLoadLogs?: () => Promise<{ watching?: boolean; logs: any[] } | null>;
  onClearLogs?: () => Promise<void>;
  onCatalogRefresh: () => Promise<any>;
  onToast: (msg: string) => void;
  onCopy: (text: string, label?: string) => void;
  onOpenUrl: (url: string) => void;
};

function pluginKindOf(ext: any, pack: any): string {
  return String(ext?.current?.pluginKind || pack?.pluginKind || (pack?.theme ? 'theme' : pack?.panel ? 'panel' : pack?.middleware ? 'middleware' : ''));
}

function pluginKindLabel(kind?: string): string {
  if (kind === 'theme') return '主题';
  if (kind === 'panel') return '扩展面板';
  if (kind === 'middleware') return '网关钩子';
  return '扩展插件';
}

function panelGroupLabel(group?: string): string {
  if (group === 'workspace') return '工作区';
  if (group === 'manage') return '管理';
  return '扩展面板';
}

function tokensOf(variant: any): Record<string, string> {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return {};
  if (variant.tokens && typeof variant.tokens === 'object' && !Array.isArray(variant.tokens)) return variant.tokens;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(variant)) {
    if (key.startsWith('--prism-') && typeof value === 'string') out[key] = value;
  }
  return out;
}

function swatchKeys(tokens: Record<string, string>): string[] {
  const preferred = ['--prism-bg-base', '--prism-bg-surface', '--prism-accent', '--prism-accent-bright', '--prism-text', '--prism-border'];
  const keys = preferred.filter((key) => tokens[key]);
  if (keys.length > 0) return keys;
  return Object.keys(tokens).slice(0, 6);
}

function normalizeSchema(raw: unknown): ConfigField[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item: any) => {
      const key = String(item?.key || item?.name || item?.id || '').trim();
      if (!key) return null;
      return {
        key,
        label: String(item?.label || key),
        type: String(item?.type || 'string'),
        min: typeof item?.min === 'number' ? item.min : undefined,
        max: typeof item?.max === 'number' ? item.max : undefined,
        step: typeof item?.step === 'number' ? item.step : undefined,
        default: item?.default,
        description: typeof item?.description === 'string' ? item.description : undefined,
        options: Array.isArray(item?.options) ? item.options : undefined,
      } as ConfigField;
    })
    .filter(Boolean) as ConfigField[];
}

function optionList(field: ConfigField): Array<{ value: string; label: string }> {
  if (!Array.isArray(field.options)) return [];
  return field.options.map((opt, index) => {
    if (typeof opt === 'string') return { value: opt, label: opt };
    const value = String(opt?.value ?? opt?.label ?? index);
    return { value, label: String(opt?.label ?? opt?.value ?? value) };
  });
}

function initialValue(field: ConfigField, source?: Record<string, any>): unknown {
  const raw = source && Object.prototype.hasOwnProperty.call(source, field.key) ? source[field.key] : field.default;
  if (field.type === 'boolean') return Boolean(raw);
  if (field.type === 'number') {
    const num = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : Number(field.default ?? 0);
    return Number.isFinite(num) ? num : 0;
  }
  if (raw === undefined || raw === null) return field.type === 'color' ? '#f05110' : '';
  return String(raw);
}

function PalettePreview({ title, tokens }: { title: string; tokens: Record<string, string> }) {
  const keys = swatchKeys(tokens);
  return (
    <div className="rounded-panel border border-edge bg-raised/40 p-3 min-w-0">
      <div className="text-[12px] font-medium text-ink mb-2">{title}</div>
      {keys.length === 0 ? (
        <div className="text-[11px] text-muted">暂无色板数据</div>
      ) : (
        <div className="grid grid-cols-3 gap-2">
          {keys.map((key) => (
            <div key={key} className="min-w-0">
              <div
                className="h-8 rounded-md border border-edge-strong"
                style={{ backgroundColor: tokens[key] }}
                title={tokens[key]}
              />
              <div className="mt-1 text-[10px] font-mono text-muted truncate">{key.replace('--prism-', '')}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ConfigControl({
  field,
  value,
  disabled,
  onChange,
}: {
  field: ConfigField;
  value: unknown;
  disabled?: boolean;
  onChange: (next: unknown) => void;
}) {
  const inputId = `plugin-cfg-${field.key}`;
  if (field.type === 'boolean') {
    const checked = Boolean(value);
    return (
      <div className="flex items-center justify-between gap-3 min-w-0">
        <div className="min-w-0">
          <label htmlFor={inputId} className="block text-xs font-medium text-ink cursor-pointer">
            {field.label}
          </label>
          {field.description && <p className="m-0 mt-0.5 text-[11px] text-soft leading-relaxed">{field.description}</p>}
        </div>
        <Switch id={inputId} checked={checked} disabled={disabled} onChange={onChange} />
      </div>
    );
  }

  if (field.type === 'select') {
    return (
      <Select
        label={field.label}
        value={String(value ?? '')}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        {optionList(field).map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </Select>
    );
  }

  if (field.type === 'color') {
    const hex = /^#[0-9a-fA-F]{6}$/.test(String(value || '')) ? String(value) : '#f05110';
    return (
      <div className="space-y-1.5">
        <label htmlFor={inputId} className="text-xs font-medium text-ink">
          {field.label}
        </label>
        <div className="flex items-center gap-2">
          <ColorInput id={inputId} disabled={disabled} value={hex} onChange={(e) => onChange(e.target.value)} />
          <Input
            compact
            className="flex-1 bg-base"
            value={String(value ?? '')}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
          />
        </div>
        {field.description && <p className="m-0 text-[11px] text-soft leading-relaxed">{field.description}</p>}
      </div>
    );
  }

  if (field.type === 'number') {
    const num = Number(value);
    const hasRange = typeof field.min === 'number' && typeof field.max === 'number';
    return (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-xs font-medium text-ink">
            {field.label}
          </label>
          {hasRange && (
            <span className="text-[11px] font-mono text-muted tabular-nums">
              {field.min} ~ {field.max}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {hasRange && (
            <Range
              min={field.min}
              max={field.max}
              step={typeof field.step === 'number' ? field.step : field.max! - field.min! <= 2 ? 0.01 : 1}
              disabled={disabled}
              value={Number.isFinite(num) ? num : field.min}
              onChange={(e) => onChange(Number(e.target.value))}
              className="flex-1"
            />
          )}
          <Input
            compact
            id={inputId}
            type="number"
            min={field.min}
            max={field.max}
            step={typeof field.step === 'number' ? field.step : hasRange && field.max! - field.min! <= 2 ? 0.01 : 1}
            disabled={disabled}
            value={Number.isFinite(num) ? num : ''}
            onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
            className="w-24 bg-base tabular-nums"
          />
        </div>
        {field.description && <p className="m-0 text-[11px] text-soft leading-relaxed">{field.description}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <label htmlFor={inputId} className="text-xs font-medium text-ink">
        {field.label}
      </label>
      <Input
        compact
        id={inputId}
        className="w-full bg-base"
        value={String(value ?? '')}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
      {field.description && <p className="m-0 text-[11px] text-soft leading-relaxed">{field.description}</p>}
    </div>
  );
}

export function NonProviderPluginDetail({
  tab,
  setTab,
  ext,
  pack,
  logo,
  loading,
  registeredPanels,
  activeThemeId,
  onToggle,
  onOpenVersions,
  onRollback,
  onUninstall,
  onApplyTheme,
  onOpenPanel,
  onLoadConfig,
  onSaveConfig,
  onLoadLogs,
  onClearLogs,
  onCatalogRefresh,
  onToast,
  onCopy,
  onOpenUrl,
}: NonProviderPluginDetailProps) {
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configError, setConfigError] = useState('');
  const [schema, setSchema] = useState<ConfigField[]>([]);
  const [draft, setDraft] = useState<Record<string, unknown>>({});

  const kind = pluginKindOf(ext, pack);
  const enabled = Boolean(ext?.enabled);
  const description = pack?.summary || pack?.description || pack?.theme?.name || pack?.panel?.label || '';
  const permissions = pack?.permissions;
  const theme = pack?.theme;
  const themeId = theme?.id;
  const panelItem = registeredPanels.find((item) => item.pluginId === pack?.id || item.id === pack?.id);
  const canRollback = Boolean(ext?.previous || (Array.isArray(ext?.history) && ext.history.length > 0));
  const usage = pack?.usage || {};
  const steps: string[] = Array.isArray(usage.steps) ? usage.steps.filter((step: unknown) => typeof step === 'string') : [];
  const security = pack?.securityReport || pack?.security || ext?.securityReport;
  const blockTypes = Array.from(
    new Set(
      (Array.isArray(pack?.panel?.schema?.blocks) ? pack.panel.schema.blocks : [])
        .map((block: any) => String(block?.type || ''))
        .filter(Boolean),
    ),
  );
  const hooks: string[] = Array.isArray(pack?.middleware?.hooks) ? pack.middleware.hooks : [];
  const timeoutMs = pack?.middleware?.timeoutMs;
  const circuit =
    pack?.middleware?.circuitBreaker ||
    pack?.middleware?.breaker ||
    pack?.middleware?.failureThreshold ||
    pack?.circuitBreaker;

  const themeFields = kind === 'theme' ? THEME_PREF_FIELDS : [];
  const allFields = useMemo(() => {
    const seen = new Set(themeFields.map((field) => field.key));
    return [...themeFields, ...schema.filter((field) => !seen.has(field.key))];
  }, [schema, kind]);

  useEffect(() => {
    let cancelled = false;
    setConfigLoading(true);
    setConfigError('');
    onLoadConfig()
      .then((res) => {
        if (cancelled) return;
        const nextSchema = normalizeSchema(res?.configSchema ?? pack?.configSchema);
        const source = {
          ...((res?.defaults && typeof res.defaults === 'object' ? res.defaults : {}) as Record<string, unknown>),
          ...((res?.config && typeof res.config === 'object' ? res.config : pack?.config) || {}),
        };
        const fields = [...(kind === 'theme' ? THEME_PREF_FIELDS : []), ...nextSchema];
        const nextDraft: Record<string, unknown> = {};
        for (const field of fields) nextDraft[field.key] = initialValue(field, source);
        setSchema(nextSchema);
        setDraft(nextDraft);
      })
      .catch((e: any) => {
        if (cancelled) return;
        const nextSchema = normalizeSchema(pack?.configSchema);
        const source = pack?.config && typeof pack.config === 'object' ? pack.config : {};
        const fields = [...(kind === 'theme' ? THEME_PREF_FIELDS : []), ...nextSchema];
        const nextDraft: Record<string, unknown> = {};
        for (const field of fields) nextDraft[field.key] = initialValue(field, source);
        setSchema(nextSchema);
        setDraft(nextDraft);
        setConfigError(e?.message || '独立配置暂时无法从后端读取，已展示本地默认值。');
      })
      .finally(() => {
        if (!cancelled) setConfigLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pack?.id, kind]);

  const saveConfig = async (reset = false) => {
    setConfigSaving(true);
    setConfigError('');
    try {
      const payload: Record<string, unknown> = {};
      for (const field of allFields) {
        const raw = draft[field.key];
        if (field.type === 'boolean') payload[field.key] = Boolean(raw);
        else if (field.type === 'number') payload[field.key] = Number(raw);
        else payload[field.key] = raw == null ? '' : String(raw);
      }
      await onSaveConfig(payload, reset);
      await onCatalogRefresh();
      const fresh = await onLoadConfig().catch(() => null);
      if (fresh?.config && typeof fresh.config === 'object') {
        const nextDraft: Record<string, unknown> = {};
        for (const field of allFields) nextDraft[field.key] = initialValue(field, fresh.config);
        setDraft(nextDraft);
      }
      onToast(reset ? '已恢复默认配置' : '独立配置已保存并即时生效');
    } catch (e: any) {
      setConfigError(e?.message || '保存配置失败');
    } finally {
      setConfigSaving(false);
    }
  };

  const hasConfigTab =
    kind === 'theme' ||
    schema.length > 0 ||
    (Array.isArray(pack?.configSchema) && pack.configSchema.length > 0);
  const hasLogsTab = Boolean(
    onLoadLogs &&
      (pack?.codePlugin || ext?.current?.codePlugin || kind === 'panel' || kind === 'middleware'),
  );
  const detailTabDefs = [
    { key: 'overview', label: '功能与概览' },
    ...(hasConfigTab ? [{ key: 'config', label: '独立配置' }] : []),
    ...(hasLogsTab ? [{ key: 'logs', label: '运行日志' }] : []),
    { key: 'usage', label: '使用说明' },
  ] as const;
  const safeTab = Math.min(tab, detailTabDefs.length - 1);
  const activeTabKey = detailTabDefs[safeTab]?.key || 'overview';

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <Tabs items={detailTabDefs.map((t) => t.label)} index={safeTab} on={setTab} />

      {activeTabKey === 'overview' && (
        <>
          <Panel className="mb-0">
            <div className="flex items-start justify-between flex-wrap gap-3">
              <div className="flex items-center gap-3 min-w-0 flex-1">
                {logo}
                <div className="min-w-0">
                  <div className="flex items-center flex-wrap gap-2">
                    <b className="text-[15px] font-semibold text-ink tracking-tight">{pack?.name || pack?.id}</b>
                    {pack?.version && <span className="text-[11px] font-mono text-muted">v{pack.version}</span>}
                    <Tag className="h-5 px-1.5 text-[10.5px] leading-none">
                      {pluginKindLabel(kind)}
                    </Tag>
                    <Badge good={enabled} value={enabled ? '已启用' : '已停用'} />
                  </div>
                  {description && <p className="m-0 mt-1.5 text-xs text-soft leading-relaxed">{description}</p>}
                </div>
              </div>
            </div>
            <div className="flex items-center flex-wrap gap-2 mt-4 pt-3 border-t border-edge/70">
              {kind === 'theme' && themeId && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={loading || !enabled}
                  onClick={() => onApplyTheme(activeThemeId === themeId ? '' : themeId)}
                >
                  {activeThemeId === themeId ? '恢复默认主题' : '一键应用主题'}
                </Button>
              )}
              {kind === 'panel' && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={loading || !enabled || !panelItem}
                  onClick={() => panelItem && onOpenPanel(panelItem.id)}
                >
                  一键打开面板
                </Button>
              )}
              <Button size="sm" disabled={loading} onClick={onToggle}>
                {enabled ? '停用' : '启用'}
              </Button>
              <Button size="sm" disabled={loading} onClick={onOpenVersions}>
                版本历史
              </Button>
              {canRollback && ext?.previous && (
                <Button size="sm" disabled={loading} onClick={onRollback}>
                  回滚至 v{ext.previous.version}
                </Button>
              )}
              <span className="fill" />
              <Button size="sm" variant="danger" disabled={loading} onClick={onUninstall}>
                卸载
              </Button>
            </div>
          </Panel>

          {kind === 'theme' && (
            <Panel className="mb-0">
              <div className="panel-title mb-3">主题预览</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(() => {
                  const darkVariant = tokensOf(theme?.variants?.dark);
                  const lightVariant = tokensOf(theme?.variants?.light);
                  const fallback = tokensOf(theme?.tokens || theme);
                  const darkTokens = Object.keys(darkVariant).length
                    ? darkVariant
                    : theme?.mode === 'light'
                      ? {}
                      : fallback;
                  const lightTokens = Object.keys(lightVariant).length
                    ? lightVariant
                    : theme?.mode === 'light'
                      ? fallback
                      : {};
                  return (
                    <>
                      <PalettePreview title="深色模式" tokens={darkTokens} />
                      <PalettePreview title="浅色模式" tokens={lightTokens} />
                    </>
                  );
                })()}
              </div>
              <div className="flex items-center flex-wrap gap-1.5 mt-3">
                <Tag className="h-6 leading-none">
                  {theme?.mode === 'dual' ? '双模式' : theme?.mode === 'light' ? '浅色' : '深色'}
                </Tag>
                {themeDefaultPreset(theme) && (
                  <Tag className="h-6 leading-none">
                    特效 · {themeDefaultPreset(theme)}
                  </Tag>
                )}
                {themeHasCustomCss(theme, pack) && <Tag className="h-6 leading-none">自定义 CSS</Tag>}
                {readThemeCss(theme, pack) && (
                  <span className="text-[11px] text-muted">已检测到 theme.css，应用后将按安全规则注入。</span>
                )}
              </div>
            </Panel>
          )}

          {kind === 'panel' && (
            <Panel className="mb-0">
              <div className="panel-title mb-3">面板能力</div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-panel border border-edge bg-raised/40 px-3 py-2.5">
                  <div className="text-[11px] text-muted">归属分组</div>
                  <div className="text-[13px] font-medium text-ink mt-0.5">
                    {panelGroupLabel(pack?.panel?.group || panelItem?.group)}
                  </div>
                </div>
                <div className="rounded-panel border border-edge bg-raised/40 px-3 py-2.5">
                  <div className="text-[11px] text-muted">刷新能力</div>
                  <div className="text-[13px] font-medium text-ink mt-0.5">
                    {pack?.panel?.refreshable || panelItem?.refreshable || panelItem?.dynamic ? '支持刷新' : '静态内容'}
                  </div>
                </div>
                <div className="rounded-panel border border-edge bg-raised/40 px-3 py-2.5">
                  <div className="text-[11px] text-muted">内容块类型</div>
                  <div className="text-[13px] font-medium text-ink mt-0.5">
                    {blockTypes.length > 0 ? blockTypes.join(' · ') : '暂无声明'}
                  </div>
                </div>
              </div>
            </Panel>
          )}

          {kind === 'middleware' && (
            <Panel className="mb-0">
              <div className="panel-title mb-3">洋葱管线</div>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                {MIDDLEWARE_STAGES.map((stage, index) => {
                  const active = hooks.includes(stage.id);
                  return (
                    <div
                      key={stage.id}
                      className={
                        'rounded-panel border px-3 py-2.5 min-w-0 ' +
                        (active ? 'border-accent/40 bg-accent/10' : 'border-edge bg-raised/35')
                      }
                    >
                      <div className="text-[10px] font-mono text-muted">0{index + 1}</div>
                      <div className="text-[12.5px] font-semibold text-ink mt-0.5">{stage.label}</div>
                      <div className="text-[11px] text-soft mt-0.5">{stage.hint}</div>
                      <div className="text-[11px] mt-1.5">{active ? '已挂载' : '未声明'}</div>
                    </div>
                  );
                })}
              </div>
              <div className="flex items-center flex-wrap gap-1.5 mt-3">
                <Tag className="h-6 leading-none">超时 {typeof timeoutMs === 'number' ? `${timeoutMs} ms` : '默认'}</Tag>
                <Tag className="h-6 leading-none">熔断保护 {circuit ? '已声明' : '宿主默认'}</Tag>
              </div>
            </Panel>
          )}

          <Panel className="mb-0">
            <div className="panel-title mb-3">权限与安全体检</div>
            <div className="flex items-center flex-wrap gap-1.5">
              <small className="text-[11px] text-muted mr-1">声明权限</small>
              {permissions?.network?.length > 0 && <Tag className="h-6 leading-none">外网：{permissions.network.join(', ')}</Tag>}
              {permissions?.cli?.length > 0 && <Tag className="h-6 leading-none">CLI：{permissions.cli.join(', ')}</Tag>}
              {typeof permissions?.browser === 'boolean' && (
                <Tag className="h-6 leading-none">浏览器：{permissions.browser ? '需要' : '不需要'}</Tag>
              )}
              {permissions?.filesystem && (
                <Tag className="h-6 leading-none">
                  文件：
                  {permissions.filesystem === 'none'
                    ? '无'
                    : permissions.filesystem === 'plugin-data'
                      ? '插件数据目录'
                      : '宿主目录'}
                </Tag>
              )}
              {!permissions && <span className="text-[12px] text-muted">未声明额外权限</span>}
            </div>
            <div className="mt-3 pt-3 border-t border-edge/70 flex items-center flex-wrap gap-2">
              <Badge
                good={!security || security.level === 'pass'}
                value={
                  security?.level === 'block'
                    ? '体检未通过'
                    : security?.level === 'warn'
                      ? '体检有警告'
                      : security
                        ? '体检通过'
                        : '沿用安装时安全校验'
                }
              />
              {Array.isArray(security?.findings) && security.findings.length > 0 && (
                <span className="text-[11px] text-muted">{security.findings.length} 条发现</span>
              )}
            </div>
          </Panel>
        </>
      )}

      {activeTabKey === 'usage' && (
        <>
          {(usage.summary || steps.length > 0 || usage.note) && (
            <Panel className="mb-0">
              <div className="panel-title mb-2">使用说明</div>
              {usage.summary && <p className="m-0 text-xs text-soft leading-relaxed">{usage.summary}</p>}
              {steps.length > 0 && (
                <ol className="pl-5 list-decimal space-y-1.5 text-xs text-soft leading-relaxed mt-3">
                  {steps.map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ol>
              )}
              {usage.note && (
                <Notice className="mt-3 mb-0">
                  <span>{usage.note}</span>
                </Notice>
              )}
            </Panel>
          )}
          {pack?.readme ? (
            <Panel className="mb-0">
              <MarkdownView content={pack.readme} onOpenUrl={onOpenUrl} onCopy={onCopy} />
            </Panel>
          ) : !usage.summary && steps.length === 0 && !usage.note ? (
            <EmptyState title="暂无使用说明" description="该插件未提供 usage 步骤或 README.md。" bordered />
          ) : null}
        </>
      )}

      {activeTabKey === 'logs' && onLoadLogs && (
        <PluginLogsPanel
          pluginId={String(pack?.id || ext?.current?.id || '')}
          isDevMount={Boolean(pack?.devMount || ext?.devMount)}
          onLoadLogs={onLoadLogs}
          onClearLogs={onClearLogs}
        />
      )}

      {activeTabKey === 'config' && (
        <Panel className="mb-0">
          <div className="flex items-center justify-between gap-2 mb-3">
            <div className="panel-title !mb-0">独立配置</div>
            {allFields.length > 0 && (
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" disabled={configSaving || configLoading} onClick={() => void saveConfig(true)}>
                  恢复默认
                </Button>
                <Button size="sm" variant="primary" disabled={configSaving || configLoading} onClick={() => void saveConfig(false)}>
                  保存并生效
                </Button>
              </div>
            )}
          </div>
          {configError && (
            <Notice className="mb-3">
              <span>{configError}</span>
            </Notice>
          )}
          {configLoading ? (
            <EmptyState loading title="正在读取独立配置…" />
          ) : allFields.length === 0 ? (
            <EmptyState title="暂无可配置项" description="该插件没有声明 configSchema，也没有主题动效偏好可调。" bordered />
          ) : (
            <div className="flex flex-col gap-3">
              {kind === 'theme' && (
                <div className="text-[12px] font-medium text-ink">主题动效与样式偏好</div>
              )}
              {allFields.map((field) => (
                <div key={field.key} className="rounded-panel border border-edge bg-raised/35 px-3.5 py-3">
                  <ConfigControl
                    field={field}
                    value={draft[field.key]}
                    disabled={configSaving}
                    onChange={(next) => setDraft((prev) => ({ ...prev, [field.key]: next }))}
                  />
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}
    </div>
  );
}
