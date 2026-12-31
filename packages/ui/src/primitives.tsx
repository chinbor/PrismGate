import React from 'react';
import { uiPaths } from './icons.js';

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function Icon({ i, path, size = 17 }: { i?: number; path?: string; size?: number }) {
  const d = path ?? (typeof i === 'number' ? uiPaths[i] : '') ?? '';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Logo({
  svg,
  size = 22,
  boxed = true,
}: {
  svg: string;
  size?: number;
  boxed?: boolean;
}) {
  const node = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="currentColor"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
  return boxed ? <span className="logo-box">{node}</span> : node;
}

export function Tag({ children, accent, className }: { children: React.ReactNode; accent?: boolean; className?: string }) {
  return <span className={cn('tag', accent && 'accent', className)}>{children}</span>;
}

export type BadgeTone = 'success' | 'warn' | 'danger' | 'neutral';

export function Badge({
  value,
  good,
  tone,
  className,
}: {
  value: string;
  good?: boolean;
  tone?: BadgeTone;
  className?: string;
}) {
  const resolved: BadgeTone =
    tone ??
    (good
      ? 'success'
      : value === '失败' || value === '异常' || value === '离线'
        ? 'danger'
        : value === '已停用' ||
            value === '已取消' ||
            value === '已撤销' ||
            value === '未运行' ||
            value === '未连接' ||
            value === '未启用'
          ? 'neutral'
          : 'warn');
  return (
    <span className={cn('status', resolved, 'tabular-nums', className)}>
      <i className="dot" aria-hidden="true" />
      {value}
    </span>
  );
}

export function Tabs({
  items,
  index,
  on,
  className,
}: {
  items: string[];
  index: number;
  on: (i: number) => void;
  className?: string;
}) {
  return (
    <div className={cn('tabs', className)}>
      {items.map((x, i) => (
        <button
          type="button"
          aria-pressed={i === index}
          key={i}
          className={i === index ? 'active' : ''}
          onClick={() => {
            if (i !== index) on(i);
          }}
        >
          {x}
        </button>
      ))}
    </div>
  );
}

export function Spinner({
  size = 14,
  className,
  label,
}: {
  size?: number;
  className?: string;
  label?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('inline-block shrink-0 animate-spin', className)}
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.24" strokeWidth="2.4" />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function LoadingState({
  label = '正在加载…',
  size = 18,
  className,
}: {
  label?: string;
  size?: number;
  className?: string;
}) {
  return (
    <div className={cn('blank flex items-center justify-center gap-2.5', className)} role="status" aria-live="polite">
      <Spinner size={size} className="text-accent-bright" />
      <span>{label}</span>
    </div>
  );
}

export type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'danger' | 'ghost' | 'brand';
  size?: 'md' | 'sm';
  loading?: boolean;
};

export function Button({
  variant = 'default',
  size = 'md',
  loading = false,
  disabled,
  className,
  children,
  ...props
}: ButtonProps) {
  const cls =
    variant === 'brand'
      ? cn('brand', className)
      : cn('btn', variant, size === 'sm' && 'sm', className);
  return (
    <button
      type="button"
      className={cn(cls, loading && 'disabled:cursor-progress')}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Spinner size={size === 'sm' ? 12 : 14} /> : null}
      {children}
    </button>
  );
}

export function NavItem({
  active,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { active: boolean }) {
  return (
    <button
      type="button"
      className={cn('menu', className)}
      aria-current={active ? 'page' : undefined}
      {...props}
    />
  );
}

export function StatCard({
  label,
  value,
  hint,
  className,
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('stat-card', className)}>
      <small className="text-xs leading-4 font-medium text-soft">{label}</small>
      <b className="tabular-nums wrap-anywhere">{value}</b>
      {hint ? <span className="text-[11px] leading-4 text-soft mt-auto">{hint}</span> : null}
    </div>
  );
}

export function CodeBar({
  children,
  action,
  className,
}: {
  children: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('code-bar', className)}>
      <code className="fill">{children}</code>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function Toast({ message }: { message: string }) {
  if (!message) return null;
  return (
    <div className="toast" role="status" aria-live="polite">
      {message}
    </div>
  );
}
