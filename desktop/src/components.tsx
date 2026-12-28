import React, { useRef, useEffect } from 'react';
import { iconById, icons, paths } from './icons.js';
export function Icon({ i, size = 15 }: { i: number; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24">
      <path
        d={paths[i]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
export function Logo({ i, id, size = 20, boxed = true }: { i?: number; id?: string; size?: number; boxed?: boolean }) {
  const html = (id && iconById[id]) || (typeof i === 'number' ? icons[i] : '') || '';
  const svg = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="currentColor"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
  return boxed ? <span className="logo-box">{svg}</span> : svg;
}
export function Tag({ children, accent }: { children: React.ReactNode; accent?: boolean }) {
  return <span className={accent ? 'tag accent' : 'tag'}>{children}</span>;
}
export function Badge({ value, good }: { value: string; good: boolean }) {
  const tone = good
    ? 'success'
    : value === '失败' || value === '异常' || value === '离线'
      ? 'danger'
      : value === '已停用' || value === '已取消' || value === '未运行' || value === '未连接' || value === '未启用'
        ? 'neutral'
        : 'warn';
  return (
    <span className={'status ' + tone}>
      <i className="dot" />
      {value}
    </span>
  );
}
export function Tabs({ items, index, on }: { items: string[]; index: number; on: (i: number) => void }) {
  return (
    <div className="tabs">
      {items.map((x, i) => (
        <button
          aria-pressed={i === index}
          key={i}
          className={i === index ? 'active' : ''}
          onClick={() => on(i)}
        >
          {x}
        </button>
      ))}
    </div>
  );
}
type Children = { children: React.ReactNode };
type Btn = React.ButtonHTMLAttributes<HTMLButtonElement>;
export function Button({
  variant = 'default',
  size = 'md',
  ...props
}: Btn & { variant?: 'default' | 'primary' | 'danger' | 'ghost' | 'brand'; size?: 'md' | 'sm' }) {
  const cls =
    variant === 'brand' ? 'brand' : 'btn ' + variant + (size === 'sm' ? ' sm' : '');
  return <button type="button" className={cls} {...props} />;
}
export function NavItem({ active, ...props }: Btn & { active: boolean }) {
  return <button type="button" className="menu" aria-current={active ? 'page' : undefined} {...props} />;
}
export function Row({ children, onClick }: Children & { onClick?: () => void }) {
  return onClick ? (
    <button type="button" className="line" onClick={onClick}>
      {children}
    </button>
  ) : (
    <div className="line">{children}</div>
  );
}
export function Panel({ children, inline }: Children & { inline?: boolean }) {
  return <div className={inline ? 'panel r split wrap' : 'panel'}>{children}</div>;
}
export function PageHeader({ children }: Children) {
  return <div className="heading">{children}</div>;
}
export function Group({ children }: Children) {
  return <div className="group">{children}</div>;
}
export function Toolbar({ children }: Children) {
  return <div className="toolbar">{children}</div>;
}
export function Empty({ children }: Children) {
  return (
    <div className="blank" role="status">
      {children}
    </div>
  );
}
export function Notice({ children }: Children) {
  return (
    <div className="notice" role="status">
      {children}
    </div>
  );
}
export function Field({
  label,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { label?: string }) {
  const input = <input className="field" aria-label={props['aria-label'] || label || props.placeholder} {...props} />;
  return label ? (
    <label className="field-group">
      <span className="field-label">{label}</span>
      {input}
    </label>
  ) : (
    <div className="mb-3">{input}</div>
  );
}
export function Select({
  compact,
  label,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { compact?: boolean; label?: string }) {
  const sel = <select className={compact ? 'field compact' : 'field'} {...props} />;
  return label ? (
    <label className="field-group">
      <span className="field-label">{label}</span>
      {sel}
    </label>
  ) : (
    <div className={compact ? '' : 'mb-3'}>{sel}</div>
  );
}
export function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (s: string) => void;
  placeholder: string;
}) {
  return (
    <label className="search">
      <Icon i={6} size={14} />
      <input
        type="search"
        aria-label={placeholder}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
export function Modal({ title, close, children }: Children & { title: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector('input')?.focus();
    return () => node.close();
  }, [title]);
  return (
    <dialog ref={dialog} aria-labelledby="modalTitle" onCancel={close} className="dialog">
      <div className="flex items-center justify-between gap-3 mb-4 pb-3 border-b border-edge">
        <h2 id="modalTitle">{title}</h2>
        <Button variant="ghost" size="sm" onClick={close}>
          关闭
        </Button>
      </div>
      {children}
    </dialog>
  );
}
