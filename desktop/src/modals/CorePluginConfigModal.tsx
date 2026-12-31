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

  useEffect(() => {
    setDraft(buildInitialValues(schema, plugin?.config));
  }, [plugin?.id, plugin?.config, schema]);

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

  if (!plugin) return null;

  const handleResetDefaults = () => {
    setDraft(buildDefaultValues(schema));
  };

  const handleSubmit = () => {
    if (loading || validation.hasError) return;
    onSave(plugin.id, validation.parsed);
  };

  return (
    <div className="min-w-0 space-y-3.5">
      {/* 头部元信息 */}
      <div className="rounded-panel border border-edge bg-raised/60 p-3.5 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-ink truncate">{plugin.name}</div>
            <div className="text-[11px] font-mono text-muted truncate">{plugin.id}</div>
          </div>
          <Badge
            value={plugin.enabled ? '已启用' : '已停用'}
            tone={plugin.enabled ? 'success' : 'neutral'}
          />
        </div>
        {plugin.description && (
          <p className="m-0 text-xs text-soft leading-relaxed">{plugin.description}</p>
        )}
      </div>

      {/* 停用影响说明 */}
      {plugin.disableImpact && (
        <Notice className="my-0">
          <span className="font-medium text-warning">停用影响：</span>
          <span>{plugin.disableImpact}</span>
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
            const inputId = `core-plugin-cfg-${plugin.id}-${field.key}`;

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

      {/* 底部操作栏 */}
      <div className="dialog-footer flex-wrap">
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
  );
}
