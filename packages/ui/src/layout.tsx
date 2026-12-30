import React from 'react';
import { cn } from './primitives.js';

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

export const EmptyState = Empty;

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
