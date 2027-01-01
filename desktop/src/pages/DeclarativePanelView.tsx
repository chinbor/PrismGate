import React, { useEffect, useMemo, useState } from 'react';
import { Button, EmptyState, Input, Notice, Panel, Select, StatCard, Tag } from '../components.js';
import { MarkdownView } from './MarkdownView.js';

export type PanelStatsItem = {
  label: string;
  value: string | number;
  hint?: string;
};

export type PanelStatsBlock = {
  type: 'stats';
  title?: string;
  items: PanelStatsItem[];
};

export type PanelNoticeBlock = {
  type: 'notice';
  title?: string;
  text?: string;
  body?: string;
  content?: string;
  tone?: 'info' | 'success' | 'warn' | 'warning' | 'danger' | 'error' | 'neutral' | string;
};

export type PanelKvItem = {
  label?: string;
  key?: string;
  value: string | number | boolean | null | undefined;
  copyable?: boolean;
};

export type PanelKvBlock = {
  type: 'kv';
  title?: string;
  items: PanelKvItem[];
};

export type PanelTableColumn =
  | string
  | {
      key?: string;
      header?: string;
      label?: string;
      align?: 'left' | 'center' | 'right';
    };

export type PanelTableBlock = {
  type: 'table';
  title?: string;
  columns: PanelTableColumn[];
  rows: Array<Array<string | number | boolean | null | undefined> | Record<string, unknown>>;
};

export type PanelMarkdownBlock = {
  type: 'markdown';
  title?: string;
  content: string;
};

export type PanelActionItem = {
  id?: string;
  actionId?: string;
  label?: string;
  title?: string;
  variant?: 'default' | 'primary' | 'ghost' | 'danger' | string;
  payload?: Record<string, any>;
};

export type PanelActionsBlock = {
  type: 'actions';
  title?: string;
  items?: PanelActionItem[];
  actions?: PanelActionItem[];
};

export type PanelFormFieldOption = string | { value?: string; label?: string };

export type PanelFormField = {
  name?: string;
  key?: string;
  id?: string;
  label?: string;
  type?: 'text' | 'number' | 'checkbox' | 'textarea' | 'select' | string;
  placeholder?: string;
  defaultValue?: string | number | boolean;
  value?: string | number | boolean;
  required?: boolean;
  options?: PanelFormFieldOption[];
};

export type PanelFormBlock = {
  type: 'form';
  title?: string;
  actionId?: string;
  id?: string;
  submitLabel?: string;
  submitText?: string;
  fields?: PanelFormField[];
  items?: PanelFormField[];
};

export type PanelBlock =
  | PanelStatsBlock
  | PanelNoticeBlock
  | PanelKvBlock
  | PanelTableBlock
  | PanelMarkdownBlock
  | PanelActionsBlock
  | PanelFormBlock;

export type PanelSchema = {
  title?: string;
  subtitle?: string;
  description?: string;
  blocks?: PanelBlock[];
};

export type RegisteredPanelItem = {
  id: string;
  pluginId: string;
  name: string;
  label: string;
  group?: string;
  order?: number;
  schema?: PanelSchema;
  dynamic?: boolean;
  refreshable?: boolean;
  icon?: string;
  panelIcon?: string;
};

export type DeclarativePanelViewProps = {
  panel: Pick<RegisteredPanelItem, 'id' | 'pluginId' | 'name' | 'label' | 'schema' | 'group'>;
  onCopy?: (text: string, msg?: string) => void;
  dynamic?: boolean;
  loading?: boolean;
  error?: string;
  onRefresh?: () => void;
  onAction?: (actionId: string, payload?: Record<string, any>) => Promise<void> | void;
};

function noticeToneClass(tone?: string): string {
  switch (tone) {
    case 'success':
      return '!border-positive/30 !bg-positive/10 !text-positive';
    case 'danger':
    case 'error':
      return '!border-critical/30 !bg-critical/10 !text-critical';
    case 'info':
      return '!border-accent/30 !bg-accent/10 !text-ink';
    case 'neutral':
      return '!border-edge !bg-raised !text-soft';
    default:
      return '';
  }
}

function statsGridClass(count: number): string {
  if (count >= 4) return 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3';
  if (count === 3) return 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3';
  return 'grid grid-cols-1 sm:grid-cols-2 gap-3';
}

function normalizeColumn(col: PanelTableColumn, index: number): {
  key: string;
  header: string;
  align: 'left' | 'center' | 'right';
} {
  if (typeof col === 'string') {
    return { key: col || String(index), header: col, align: 'left' };
  }
  const header = col.header ?? col.label ?? col.key ?? '';
  const align = col.align === 'center' || col.align === 'right' ? col.align : 'left';
  return { key: col.key ?? (header || String(index)), header, align };
}

function alignClass(align: 'left' | 'center' | 'right'): string {
  if (align === 'right') return '!text-right tabular-nums';
  if (align === 'center') return '!text-center';
  return '!text-left';
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return String(value);
}

function fieldName(field: PanelFormField, index: number): string {
  return String(field.name || field.key || field.id || `field-${index}`);
}

function fieldOptions(field: PanelFormField): Array<{ value: string; label: string }> {
  if (!Array.isArray(field.options)) return [];
  return field.options.map((opt, index) => {
    if (typeof opt === 'string') return { value: opt, label: opt };
    const value = String(opt?.value ?? opt?.label ?? index);
    return { value, label: String(opt?.label ?? opt?.value ?? value) };
  });
}

function actionIdOf(item: PanelActionItem, index: number): string {
  return String(item.actionId || item.id || `action-${index}`);
}

function actionLabelOf(item: PanelActionItem, index: number): string {
  return String(item.label || item.title || item.actionId || item.id || `操作 ${index + 1}`);
}

function PanelFormView({
  block,
  busy,
  onAction,
}: {
  block: PanelFormBlock;
  busy: boolean;
  onAction?: (actionId: string, payload?: Record<string, any>) => Promise<void> | void;
}) {
  const fields = Array.isArray(block.fields) ? block.fields : Array.isArray(block.items) ? block.items : [];
  const initial = useMemo(() => {
    const next: Record<string, any> = {};
    fields.forEach((field, index) => {
      const name = fieldName(field, index);
      const raw = field.defaultValue ?? field.value;
      if (field.type === 'checkbox') next[name] = Boolean(raw);
      else if (field.type === 'number') next[name] = raw === undefined || raw === '' ? '' : Number(raw);
      else next[name] = raw === undefined || raw === null ? '' : String(raw);
    });
    return next;
  }, [block]);
  const [values, setValues] = useState<Record<string, any>>(initial);
  const [submitting, setSubmitting] = useState(false);
  const submitId = String(block.actionId || block.id || 'submit');
  useEffect(() => {
    setValues(initial);
  }, [initial]);

  const submit = async () => {
    if (!onAction || submitting || busy) return;
    setSubmitting(true);
    try {
      await onAction(submitId, { ...values });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Panel className="mb-0">
      {block.title && <div className="panel-title mb-3">{block.title}</div>}
      <div className="flex flex-col gap-3">
        {fields.map((field, index) => {
          const name = fieldName(field, index);
          const label = field.label || name;
          const current = values[name] ?? '';
          if (field.type === 'select') {
            return (
              <Select
                key={name}
                label={label}
                value={String(current ?? '')}
                options={fieldOptions(field)}
                placeholder={field.placeholder}
                disabled={busy || submitting}
                onChange={(event) => setValues((prev) => ({ ...prev, [name]: event.target.value }))}
              />
            );
          }
          if (field.type === 'checkbox') {
            return (
              <label key={name} className="flex items-center gap-2 text-xs text-soft">
                <input
                  type="checkbox"
                  checked={Boolean(current)}
                  disabled={busy || submitting}
                  onChange={(event) => setValues((prev) => ({ ...prev, [name]: event.target.checked }))}
                />
                <span>{label}</span>
              </label>
            );
          }
          if (field.type === 'textarea') {
            return (
              <label key={name} className="field-group">
                <span className="field-label">{label}</span>
                <textarea
                  className="field min-h-[88px]"
                  value={String(current ?? '')}
                  placeholder={field.placeholder}
                  disabled={busy || submitting}
                  onChange={(event) => setValues((prev) => ({ ...prev, [name]: event.target.value }))}
                />
              </label>
            );
          }
          return (
            <Input
              key={name}
              label={label}
              type={field.type === 'number' ? 'number' : 'text'}
              value={current ?? ''}
              placeholder={field.placeholder}
              disabled={busy || submitting}
              onChange={(event) => setValues((prev) => ({ ...prev, [name]: event.target.value }))}
            />
          );
        })}
        <div>
          <Button
            size="sm"
            variant="primary"
            loading={submitting}
            disabled={!onAction || busy}
            onClick={() => void submit()}
          >
            {block.submitLabel || block.submitText || '提交'}
          </Button>
        </div>
      </div>
    </Panel>
  );
}

export function DeclarativePanelView({
  panel,
  onCopy,
  dynamic = false,
  loading = false,
  error,
  onRefresh,
  onAction,
}: DeclarativePanelViewProps) {
  const schema = panel?.schema ?? {};
  const blocks = Array.isArray(schema.blocks) ? schema.blocks : [];
  const subtitle = schema.subtitle || schema.description;
  const [actionBusy, setActionBusy] = useState('');

  const runAction = async (actionId: string, payload?: Record<string, any>) => {
    if (!onAction || !actionId) return;
    setActionBusy(actionId);
    try {
      await onAction(actionId, payload);
    } finally {
      setActionBusy('');
    }
  };

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <div className="flex items-center flex-wrap gap-2 text-xs text-muted">
        <Tag accent className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">
          {panel.group === 'workspace' ? '工作区' : panel.group === 'manage' ? '管理' : '扩展面板'}
        </Tag>
        <span className="font-mono text-[11px] text-soft">{panel.pluginId}</span>
        {(subtitle || (panel.name && panel.name !== panel.label)) && (
          <>
            <span aria-hidden="true" className="opacity-50">
              ·
            </span>
            <span className="text-soft">{subtitle || panel.name}</span>
          </>
        )}
        {dynamic && onRefresh && (
          <Button size="sm" variant="ghost" className="ml-auto" loading={loading} onClick={onRefresh}>
            刷新
          </Button>
        )}
      </div>

      {loading && blocks.length === 0 ? (
        <EmptyState loading title="正在加载面板…" description="正在读取最新的声明式面板内容。" />
      ) : error && blocks.length === 0 ? (
        <EmptyState
          title="面板暂时无法加载"
          description={error}
          action={
            onRefresh ? (
              <Button size="sm" onClick={onRefresh}>
                重试
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          {error && (
            <Notice className="!my-0 !border-critical/30 !bg-critical/10 !text-critical">
              <span>{error}</span>
            </Notice>
          )}
          {blocks.length === 0 ? (
            <EmptyState title="该扩展面板暂无可展示的内容块。" description="安装或启用面板插件后，内容会显示在这里。" />
          ) : (
            blocks.map((block, index) => {
              const key = `${block.type}-${index}`;

              if (block.type === 'stats') {
                const items = Array.isArray(block.items) ? block.items : [];
                return (
                  <section key={key} className="min-w-0">
                    {block.title && (
                      <div className="text-xs font-semibold tracking-wide text-soft mb-2">{block.title}</div>
                    )}
                    <div className={statsGridClass(items.length)}>
                      {items.map((item, idx) => (
                        <StatCard
                          key={`${item.label}-${idx}`}
                          label={item.label}
                          value={formatCellValue(item.value)}
                          hint={item.hint}
                        />
                      ))}
                    </div>
                  </section>
                );
              }

              if (block.type === 'notice') {
                const message = block.text ?? block.body ?? block.content ?? '';
                return (
                  <Notice key={key} className={`!my-0 ${noticeToneClass(block.tone)}`}>
                    {block.title && <b className="font-semibold mr-1.5">{block.title}</b>}
                    <span>{message}</span>
                  </Notice>
                );
              }

              if (block.type === 'kv') {
                const items = Array.isArray(block.items) ? block.items : [];
                return (
                  <Panel key={key} className="mb-0">
                    {block.title && <div className="panel-title mb-2">{block.title}</div>}
                    {items.length === 0 ? (
                      <EmptyState compact title="暂无条目" />
                    ) : (
                      <div className="divide-y divide-edge">
                        {items.map((item, idx) => {
                          const itemLabel = item.label ?? item.key ?? '';
                          const textValue = formatCellValue(item.value);
                          const canCopy = Boolean(
                            item.copyable && onCopy && item.value !== null && item.value !== undefined,
                          );
                          return (
                            <div
                              key={`${itemLabel}-${idx}`}
                              className="flex items-center justify-between gap-4 py-2.5 first:pt-1 last:pb-0 text-xs min-w-0"
                            >
                              <span className="text-soft shrink-0">{itemLabel}</span>
                              <div className="flex items-center gap-2 min-w-0 justify-end">
                                <span className="font-mono text-ink text-right break-all">{textValue}</span>
                                {canCopy && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => onCopy?.(textValue, `已复制 ${itemLabel || '内容'}`)}
                                  >
                                    复制
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </Panel>
                );
              }

              if (block.type === 'table') {
                const columns = Array.isArray(block.columns) ? block.columns.map(normalizeColumn) : [];
                const rows = Array.isArray(block.rows) ? block.rows : [];
                return (
                  <Panel key={key} className="mb-0 !p-0 overflow-hidden">
                    {block.title && (
                      <div className="px-4 py-3 border-b border-edge">
                        <div className="panel-title mb-0">{block.title}</div>
                      </div>
                    )}
                    {rows.length === 0 ? (
                      <EmptyState compact title="暂无表格数据" />
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="data-table">
                          <thead>
                            <tr>
                              {columns.map((col, ci) => (
                                <th key={`${col.key}-${ci}`} className={`whitespace-nowrap ${alignClass(col.align)}`}>
                                  {col.header}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {rows.map((row, ri) => (
                              <tr key={ri}>
                                {columns.map((col, ci) => {
                                  const cell = Array.isArray(row) ? row[ci] : row?.[col.key];
                                  return (
                                    <td key={`${col.key}-${ci}`} className={alignClass(col.align)}>
                                      {formatCellValue(cell)}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Panel>
                );
              }

              if (block.type === 'markdown') {
                return (
                  <Panel key={key} className="mb-0">
                    {block.title && <div className="panel-title mb-2">{block.title}</div>}
                    <MarkdownView content={String(block.content || '')} onCopy={onCopy} />
                  </Panel>
                );
              }

              if (block.type === 'actions') {
                const items = Array.isArray(block.items)
                  ? block.items
                  : Array.isArray(block.actions)
                    ? block.actions
                    : [];
                return (
                  <Panel key={key} className="mb-0">
                    {block.title && <div className="panel-title mb-2">{block.title}</div>}
                    {items.length === 0 ? (
                      <EmptyState compact title="暂无可用操作" />
                    ) : (
                      <div className="flex items-center flex-wrap gap-2">
                        {items.map((item, idx) => {
                          const id = actionIdOf(item, idx);
                          const variant =
                            item.variant === 'primary' || item.variant === 'ghost' || item.variant === 'danger'
                              ? item.variant
                              : 'default';
                          return (
                            <Button
                              key={id}
                              size="sm"
                              variant={variant}
                              loading={actionBusy === id}
                              disabled={!onAction || Boolean(actionBusy) || loading}
                              onClick={() => void runAction(id, item.payload)}
                            >
                              {actionLabelOf(item, idx)}
                            </Button>
                          );
                        })}
                      </div>
                    )}
                  </Panel>
                );
              }

              if (block.type === 'form') {
                return (
                  <PanelFormView
                    key={key}
                    block={block}
                    busy={Boolean(actionBusy) || loading}
                    onAction={onAction ? runAction : undefined}
                  />
                );
              }

              return null;
            })
          )}
        </>
      )}
    </div>
  );
}
