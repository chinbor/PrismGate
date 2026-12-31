import React, { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Notice } from '../components.js';

type ConfigFieldSchema = {
  key: string;
  label: string;
  type: 'boolean' | 'number' | 'string';
  min?: number;
  max?: number;
  default?: any;
  description?: string;
};

export type CorePluginConfigModalProps = {
  plugin: {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    disableImpact?: string;
    configSchema?: Array<ConfigFieldSchema>;
    config?: Record<string, any>;
  } | null;
  loading: boolean;
  onSave: (id: string, config: Record<string, any>) => void;
  onClose: () => void;
};

function buildInitialValues(
  schema: ConfigFieldSchema[],
  source?: Record<string, any>,
): Record<string, any> {
  const result: Record<string, any> = {};
  for (const field of schema) {
    const raw = source && Object.prototype.hasOwnProperty.call(source, field.key) ? source[field.key] : field.default;
    if (field.type === 'boolean') {
      result[field.key] = Boolean(raw);
    } else if (field.type === 'number') {
      const num = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : Number(field.default ?? 0);
      result[field.key] = Number.isFinite(num) ? String(num) : '';
    } else {
      result[field.key] = raw !== undefined && raw !== null ? String(raw) : '';
    }
  }
  return result;
}

function buildDefaultValues(schema: ConfigFieldSchema[]): Record<string, any> {
  return buildInitialValues(schema, undefined);
}

export function CorePluginConfigModal({
  plugin,
  loading,
  onSave,
  onClose,
}: CorePluginConfigModalProps) {
  const schema = useMemo<ConfigFieldSchema[]>(
    () => (Array.isArray(plugin?.configSchema) ? plugin.configSchema : []),
    [plugin?.configSchema],
  );

  const [draft, setDraft] = useState<Record<string, any>>(() =>
    buildInitialValues(schema, plugin?.config),
  );
  const [renderedPlugin, setRenderedPlugin] = useState(plugin);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (plugin) {
      setRenderedPlugin(plugin);
      const raf = requestAnimationFrame(() => setVisible(true));
      return () => cancelAnimationFrame(raf);
    }
    setVisible(false);
    const timer = setTimeout(() => setRenderedPlugin(null), 220);
    return () => clearTimeout(timer);
  }, [plugin]);

  useEffect(() => {
    setDraft(buildInitialValues(schema, plugin?.config));
  }, [plugin?.id, plugin?.config, schema]);

  useEffect(() => {
    if (!plugin) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [plugin, loading, onClose]);

  const validation = useMemo(() => {
    const errors: Record<string, string> = {};
    const parsed: Record<string, any> = {};
    for (const field of schema) {
      const val = draft[field.key];
      if (field.type === 'boolean') {
        parsed[field.key] = Boolean(val);
      } else if (field.type === 'number') {
        const str = String(val ?? '').trim();
        if (!str) {
          errors[field.key] = '请输入有效数字';
          continue;
        }
        const num = Number(str);
        if (!Number.isFinite(num)) {
          errors[field.key] = '请输入合法数值';
          continue;
        }
        if (typeof field.min === 'number' && num < field.min) {
          errors[field.key] = `不能小于 ${field.min}`;
          continue;
        }
        if (typeof field.max === 'number' && num > field.max) {
          errors[field.key] = `不能大于 ${field.max}`;
          continue;
        }
        parsed[field.key] = num;
      } else {
        parsed[field.key] = String(val ?? '');
      }
    }
    return {
      errors,
      parsed,
      hasError: Object.keys(errors).length > 0,
    };
  }, [schema, draft]);

  const activePlugin = plugin || renderedPlugin;
  if (!activePlugin) return null;

  const handleResetDefaults = () => {
    setDraft(buildDefaultValues(schema));
  };

  const handleSubmit = () => {
    if (loading || validation.hasError) return;
    onSave(activePlugin.id, validation.parsed);
  };

  return (
    <div
      className={
        'fixed top-[46px] inset-x-0 bottom-0 z-50 flex justify-end transition-opacity duration-200 ease-out ' +
        (visible ? 'bg-black/45 backdrop-blur-[2px] opacity-100' : 'bg-black/0 opacity-0 pointer-events-none')
      }
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !loading) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`配置 · ${activePlugin.name}`}
        className={
          'w-[min(420px,calc(100vw-24px))] h-full bg-surface border-l border-t border-edge shadow-2xl flex flex-col min-w-0 transition-transform duration-220 ease-[cubic-bezier(0.16,1,0.3,1)] ' +
          (visible ? 'translate-x-0' : 'translate-x-full')
        }
      >
        {/* 顶部标题栏：位于 46px 窗口栏下方，与原生窗口控件完全分层隔离 */}
        <div className="px-5 py-3.5 border-b border-edge flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="text-[15px] font-semibold text-ink truncate">{activePlugin.name}</div>
            <div className="text-[11px] font-mono text-muted truncate">{activePlugin.id}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Badge
              value={activePlugin.enabled ? '已启用' : '已停用'}
              tone={activePlugin.enabled ? 'success' : 'neutral'}
            />
            <button
              type="button"
              aria-label="关闭配置抽屉"
              disabled={loading}
              onClick={onClose}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted hover:text-ink hover:bg-raised transition-colors cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>

        {/* 滚动主体区 */}
        <div className="flex-1 overflow-y-auto px-5 py-4 min-w-0 space-y-3.5">
          {activePlugin.description && (
            <p className="m-0 text-xs text-soft leading-relaxed">{activePlugin.description}</p>
          )}

      {/* 停用影响说明 */}
      {activePlugin.disableImpact && (
        <Notice className="my-0">
          <span className="font-medium text-warning">停用影响：</span>
          <span>{activePlugin.disableImpact}</span>
        </Notice>
      )}

      {/* 动态配置表单 */}
      {schema.length === 0 ? (
        <div className="rounded-panel border border-edge bg-raised/40 px-4 py-7 text-center text-xs text-soft">
          该内置模块无需额外参数配置
        </div>
      ) : (
        <div className="divide-y divide-edge rounded-panel border border-edge bg-raised/35 overflow-hidden">
          {schema.map((field) => {
            const fieldError = validation.errors[field.key];
            const inputId = `core-plugin-cfg-${activePlugin.id}-${field.key}`;

            if (field.type === 'boolean') {
              const checked = Boolean(draft[field.key]);
              return (
                <div
                  key={field.key}
                  className="px-3.5 py-3 flex items-center justify-between gap-3 min-w-0"
                >
                  <div className="min-w-0 flex-1">
                    <label htmlFor={inputId} className="block text-xs font-medium text-ink cursor-pointer">
                      {field.label}
                    </label>
                    {field.description && (
                      <p className="m-0 mt-0.5 text-[11px] text-soft leading-relaxed">
                        {field.description}
                      </p>
                    )}
                  </div>
                  <button
                    id={inputId}
                    type="button"
                    role="switch"
                    aria-checked={checked}
                    disabled={loading}
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        [field.key]: !checked,
                      }))
                    }
                    className={
                      'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors duration-150 ' +
                      (checked
                        ? 'bg-accent border-accent'
                        : 'bg-hover border-edge-strong')
                    }
                  >
                    <span
                      className={
                        'inline-block size-3.5 rounded-full bg-on-accent shadow-sm transition-transform duration-150 ' +
                        (checked ? 'translate-x-[18px]' : 'translate-x-[2px]')
                      }
                    />
                  </button>
                </div>
              );
            }

            const rangeHint =
              field.type === 'number' && (typeof field.min === 'number' || typeof field.max === 'number')
                ? `范围 ${field.min ?? '-∞'} ~ ${field.max ?? '+∞'}`
                : '';

            return (
              <div key={field.key} className="px-3.5 py-3 space-y-1.5 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor={inputId} className="text-xs font-medium text-ink">
                    {field.label}
                  </label>
                  {rangeHint && (
                    <span className="text-[11px] font-mono text-muted tabular-nums">{rangeHint}</span>
                  )}
                </div>
                <input
                  id={inputId}
                  type={field.type === 'number' ? 'number' : 'text'}
                  min={field.type === 'number' ? field.min : undefined}
                  max={field.type === 'number' ? field.max : undefined}
                  disabled={loading}
                  value={draft[field.key] ?? ''}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      [field.key]: e.target.value,
                    }))
                  }
                  className={
                    'field tabular-nums ' +
                    (fieldError ? 'border-critical focus:border-critical focus:ring-critical/20' : '')
                  }
                />
                {fieldError ? (
                  <div className="text-[11px] text-critical">{fieldError}</div>
                ) : field.description ? (
                  <p className="m-0 text-[11px] text-soft leading-relaxed">{field.description}</p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

        </div>

        {/* 底部吸底操作栏 */}
        <div className="px-5 py-3.5 border-t border-edge bg-surface flex items-center justify-end gap-2 shrink-0 flex-wrap">
          {schema.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              disabled={loading}
              className="mr-auto"
              onClick={handleResetDefaults}
            >
              恢复默认
            </Button>
          )}
          <Button variant="ghost" disabled={loading} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={loading}
            disabled={loading || validation.hasError || schema.length === 0}
            onClick={handleSubmit}
          >
            保存配置
          </Button>
        </div>
      </div>
    </div>
  );
}
