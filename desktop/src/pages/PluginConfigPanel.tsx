import React, { useEffect, useState } from 'react';
import { Button, EmptyState, Panel, Select, Switch } from '../components.js';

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
                const res = await onSaveConfig(draft, false);
                if (res?.config) setDraft(res.config);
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
          const val = draft[field.key] ?? field.default ?? (field.type === 'boolean' ? false : '');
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
                    className="min-w-[190px]"
                    value={String(val ?? '')}
                    options={(field.options || []).map((o: any) => ({ value: o.value, label: o.label }))}
                    onChange={(next) => setDraft((prev) => ({ ...prev, [field.key]: next }))}
                  />
                ) : field.type === 'number' ? (
                  <input
                    type="number"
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
