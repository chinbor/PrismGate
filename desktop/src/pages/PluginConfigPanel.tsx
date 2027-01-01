import React, { useEffect, useState } from 'react';
import { Button, ColorInput, EmptyState, Panel, Select, Switch } from '../components.js';

export function buildPluginConfigPayload(
  fields: any[],
  draft: Record<string, any>,
): Record<string, any> {
  const payload: Record<string, any> = {};
  for (const field of fields) {
    if (!field?.key) continue;
    const hasDraft = Object.prototype.hasOwnProperty.call(draft, field.key);
    const raw = hasDraft ? draft[field.key] : field.default;
    if (field.type === 'boolean') {
      payload[field.key] = Boolean(raw);
      continue;
    }
    if (field.type === 'number') {
      if (raw === '' || raw === null || raw === undefined) {
        if (typeof field.default === 'number' && Number.isFinite(field.default)) {
          payload[field.key] = field.default;
        }
        continue;
      }
      const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isFinite(num)) {
        throw Error(`请为「${field.label || field.key}」输入有效数字`);
      }
      if (typeof field.min === 'number' && num < field.min) {
        throw Error(`「${field.label || field.key}」不能小于 ${field.min}`);
      }
      if (typeof field.max === 'number' && num > field.max) {
        throw Error(`「${field.label || field.key}」不能大于 ${field.max}`);
      }
      payload[field.key] = num;
      continue;
    }
    if (field.type === 'select') {
      const value = raw === undefined || raw === null ? '' : String(raw);
      if (value) payload[field.key] = value;
      continue;
    }
    if (field.type === 'color') {
      const value = raw === undefined || raw === null ? '' : String(raw).trim();
      if (value) payload[field.key] = value;
      else if (typeof field.default === 'string' && field.default.trim()) payload[field.key] = field.default.trim();
      continue;
    }
    payload[field.key] = raw === undefined || raw === null ? '' : String(raw);
  }
  return payload;
}

export function PluginConfigPanel({
  pluginId,
  pluginVersion,
  initialSchema,
  onLoadConfig,
  onSaveConfig,
}: {
  pluginId: string;
  pluginVersion?: string;
  initialSchema?: any[];
  onLoadConfig: () => Promise<{
    configSchema?: any[];
    defaults?: Record<string, any>;
    config?: Record<string, any>;
  } | null>;
  onSaveConfig: (config: Record<string, any>, reset?: boolean) => Promise<any>;
}) {
  const fallbackSchema = Array.isArray(initialSchema) ? initialSchema : [];
  const [fields, setFields] = useState<any[]>(fallbackSchema);
  const [draft, setDraft] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setMsg('');
    onLoadConfig()
      .then((res) => {
        if (cancelled || !res) return;
        const nextFields =
          Array.isArray(res.configSchema) && res.configSchema.length ? res.configSchema : fallbackSchema;
        setFields(nextFields);
        setDraft({ ...(res.defaults || {}), ...(res.config || {}) });
      })
      .catch((err: any) => {
        if (!cancelled) setMsg(err?.message || '读取插件配置失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pluginId, pluginVersion]);

  if (!loading && fields.length === 0) {
    return <EmptyState title="暂无可配置项" description="该插件未声明 configSchema 独立配置。" bordered />;
  }

  return (
    <Panel className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-edge">
        <div>
          <div className="text-[13.5px] font-semibold text-ink">插件独立配置</div>
          <div className="text-[11.5px] text-muted mt-0.5">
            修改后立即对当前插件生效，无需重启应用或手动编辑本地数据库。
          </div>
        </div>
        <div className="flex items-center gap-2">
          {msg && <span className="text-[11.5px] text-soft">{msg}</span>}
          <Button
            size="sm"
            disabled={saving || loading}
            onClick={async () => {
              setSaving(true);
              setMsg('');
              try {
                const res = await onSaveConfig({}, true);
                if (res?.config) setDraft(res.config);
                setMsg('已恢复默认配置');
              } catch (err: any) {
                setMsg(err?.message || '恢复默认失败');
              } finally {
                setSaving(false);
              }
            }}
          >
            恢复默认
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={saving || loading}
            onClick={async () => {
              setSaving(true);
              setMsg('');
              try {
                const payload = buildPluginConfigPayload(fields, draft);
                const res = await onSaveConfig(payload, false);
                if (res?.config) setDraft(res.config);
                else setDraft((prev) => ({ ...prev, ...payload }));
                setMsg('配置已保存并生效');
              } catch (err: any) {
                setMsg(err?.message || '保存失败');
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? '保存中…' : '保存配置'}
          </Button>
        </div>
      </div>

      <div className="mt-3 divide-y divide-edge/60">
        {fields.map((field: any) => {
          const hasDraft = Object.prototype.hasOwnProperty.call(draft, field.key);
          const val = hasDraft
            ? draft[field.key]
            : (field.default ?? (field.type === 'boolean' ? false : ''));
          return (
            <div key={field.key} className="py-3 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium text-ink">{field.label}</div>
                {field.description && (
                  <div className="text-[11.5px] text-muted mt-0.5 leading-relaxed">{field.description}</div>
                )}
              </div>
              <div className="shrink-0">
                {field.type === 'boolean' ? (
                  <Switch
                    checked={Boolean(val)}
                    onChange={(checked) => setDraft((prev) => ({ ...prev, [field.key]: checked }))}
                  />
                ) : field.type === 'select' ? (
                  <Select
                    compact
                    aria-label={field.label}
                    className="min-w-[190px]"
                    value={String(val ?? '')}
                    options={(field.options || []).map((o: any) =>
                      typeof o === 'string'
                        ? { value: o, label: o }
                        : { value: o.value, label: o.label ?? o.value },
                    )}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  />
                ) : field.type === 'color' ? (
                  <div className="flex items-center gap-2">
                    <ColorInput
                      aria-label={field.label}
                      value={/^#[0-9a-fA-F]{6}$/.test(String(val || '')) ? String(val) : '#f05110'}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    />
                    <input
                      type="text"
                      aria-label={`${field.label}色值`}
                      className="field w-[150px] font-mono"
                      placeholder={field.placeholder || '#f05110'}
                      value={String(val ?? '')}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
                    />
                  </div>
                ) : field.type === 'number' ? (
                  <input
                    type="number"
                    aria-label={field.label}
                    className="field w-[140px] tabular-nums text-right"
                    min={field.min}
                    max={field.max}
                    step={field.step ?? 'any'}
                    placeholder={field.placeholder || ''}
                    value={val === '' || val === undefined || val === null ? '' : String(val)}
                    onChange={(e) => {
                      const n = e.target.value === '' ? '' : Number(e.target.value);
                      setDraft((prev) => ({ ...prev, [field.key]: n }));
                    }}
                  />
                ) : (
                  <input
                    type="text"
                    aria-label={field.label}
                    className="field w-[240px]"
                    placeholder={field.placeholder || ''}
                    value={String(val ?? '')}
                    onChange={(e) => setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}
