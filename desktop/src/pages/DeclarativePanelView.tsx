import React from 'react';
import { Button, Empty, Notice, Panel, StatCard, Tag } from '../components.js';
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

export type PanelBlock =
  | PanelStatsBlock
  | PanelNoticeBlock
  | PanelKvBlock
  | PanelTableBlock
  | PanelMarkdownBlock;

export type PanelSchema = {
  title?: string;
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
  schema: PanelSchema;
};

export type DeclarativePanelViewProps = {
  panel: Pick<RegisteredPanelItem, 'id' | 'pluginId' | 'name' | 'label' | 'schema'>;
  onCopy?: (text: string, msg?: string) => void;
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

export function DeclarativePanelView({ panel, onCopy }: DeclarativePanelViewProps) {
  const schema = panel?.schema ?? {};
  const blocks = Array.isArray(schema.blocks) ? schema.blocks : [];

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <div className="flex items-center flex-wrap gap-2 text-xs text-muted">
        <Tag accent className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">
          扩展面板
        </Tag>
        <span className="font-mono text-[11px] text-soft">{panel.pluginId}</span>
        {(schema.description || (panel.name && panel.name !== panel.label)) && (
          <>
            <span aria-hidden="true" className="opacity-50">
              ·
            </span>
            <span className="text-soft">{schema.description || panel.name}</span>
          </>
        )}
      </div>

      {blocks.length === 0 ? (
        <Panel className="mb-0">
          <Empty>该扩展面板暂无可展示的内容块。</Empty>
        </Panel>
      ) : (
        blocks.map((block, index) => {
          const key = `${block.type}-${index}`;

          if (block.type === 'stats') {
            const items = Array.isArray(block.items) ? block.items : [];
            return (
              <section key={key} className="min-w-0">
                {block.title && (
                  <div className="text-xs font-semibold tracking-wide text-soft mb-2">
                    {block.title}
                  </div>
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
                  <div className="text-xs text-muted">暂无条目</div>
                ) : (
                  <div className="divide-y divide-edge">
                    {items.map((item, idx) => {
                      const itemLabel = item.label ?? item.key ?? '';
                      const textValue = formatCellValue(item.value);
                      const canCopy = Boolean(item.copyable && onCopy && item.value !== null && item.value !== undefined);
                      return (
                        <div
                          key={`${itemLabel}-${idx}`}
                          className="flex items-center justify-between gap-4 py-2.5 first:pt-1 last:pb-0 text-xs min-w-0"
                        >
                          <span className="text-soft shrink-0">{itemLabel}</span>
                          <div className="flex items-center gap-2 min-w-0 justify-end">
                            <span className="font-mono text-ink text-right break-all">
                              {textValue}
                            </span>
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
                  <Empty>暂无表格数据</Empty>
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

          return null;
        })
      )}
    </div>
  );
}
