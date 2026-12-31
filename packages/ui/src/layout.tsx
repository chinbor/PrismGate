import React from 'react';
import { Spinner, cn } from './primitives.js';

type Children = { children: React.ReactNode; className?: string };

export function Row({ children, onClick, className }: Children & { onClick?: () => void }) {
  return onClick ? (
    <button type="button" className={cn('line', className)} onClick={onClick}>
      {children}
    </button>
  ) : (
    <div className={cn('line', className)}>{children}</div>
  );
}

export function Panel({ children, inline, className }: Children & { inline?: boolean }) {
  return <div className={cn(inline ? 'panel r split wrap' : 'panel', className)}>{children}</div>;
}

export const Card = Panel;

export function PageHeader({ children, className }: Children) {
  return <div className={cn('heading', className)}>{children}</div>;
}

export function Group({ children, className }: Children) {
  return <div className={cn('group', className)}>{children}</div>;
}

export function Toolbar({ children, className }: Children) {
  return <div className={cn('toolbar', className)}>{children}</div>;
}

export function Empty({ children, className }: Children) {
  return (
    <div className={cn('blank', className)} role="status">
      {children}
    </div>
  );
}

export type EmptyStateProps = {
  children?: React.ReactNode;
  title?: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  icon?: React.ReactNode;
  loading?: boolean;
  compact?: boolean;
  bordered?: boolean;
  className?: string;
};

export function EmptyState({
  children,
  title,
  description,
  action,
  icon,
  loading = false,
  compact = false,
  bordered = false,
  className,
}: EmptyStateProps) {
  const frame = cn(
    'flex flex-col items-center justify-center text-center',
    compact ? 'py-8 px-4 gap-2' : 'py-12 px-6 gap-2.5',
    bordered && 'rounded-panel border border-edge bg-surface/65',
    className,
  );

  if (loading) {
    return (
      <div className={frame} role="status" aria-live="polite">
        <div className="inline-flex items-center justify-center gap-2.5 text-sm text-soft">
          <Spinner size={18} className="text-accent-bright" />
          <span>{title || children || '正在加载…'}</span>
        </div>
        {description && <p className="m-0 max-w-md text-xs text-muted leading-relaxed">{description}</p>}
      </div>
    );
  }

  if (!title && !description && !action && !icon) {
    return (
      <div className={cn('blank', bordered && 'rounded-panel border border-edge bg-surface/65', className)} role="status">
        {children}
      </div>
    );
  }

  return (
    <div className={frame} role="status">
      <div className="inline-flex size-9 items-center justify-center rounded-xl border border-edge bg-raised/70 text-muted">
        {icon || (
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="5" width="18" height="14" rx="2.5" />
            <path d="M3 10h18" />
            <path d="M9 15h6" />
          </svg>
        )}
      </div>
      {title && <div className="text-sm font-medium text-ink">{title}</div>}
      {description && <p className="m-0 max-w-md text-xs text-muted leading-relaxed">{description}</p>}
      {children && <div className="text-xs text-soft">{children}</div>}
      {action && <div className="mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}

export function Notice({ children, className }: Children) {
  return (
    <div className={cn('notice', className)} role="status">
      {children}
    </div>
  );
}

export function InfoBar({ children, className }: Children) {
  return <div className={cn('info-bar', className)}>{children}</div>;
}

export type DataTableColumn<T> = {
  key: string;
  header: string;
  render: (row: T) => React.ReactNode;
};

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  empty,
  className,
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string;
  empty?: React.ReactNode;
  className?: string;
}) {
  if (!rows.length) return <Empty>{empty ?? '暂无数据'}</Empty>;
  return (
    <div className={cn('overflow-x-auto', className)}>
      <table className="data-table">
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key}>{col.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => (
            <tr key={rowKey(row, idx)}>
              {columns.map((col) => (
                <td key={col.key}>{col.render(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
