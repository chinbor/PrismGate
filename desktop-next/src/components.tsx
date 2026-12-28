import React, { useRef, useEffect } from 'react';
import { icons, paths } from './icons.js';
export function Icon({ i }: { i: number }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24">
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
export function Logo({ i }: { i: number }) {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 48 48"
      fill="currentColor"
      dangerouslySetInnerHTML={{ __html: icons[i] || '' }}
    />
  );
}
export function Badge({ value, good }: { value: string; good: boolean }) {
  return (
    <span
      className={
        'status ' +
        (good
          ? 'success'
          : value === '失败' || value === '异常'
            ? 'danger'
            : value === '已停用' || value === '已取消' || value === '未运行'
              ? 'neutral'
              : 'warn')
      }
    >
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
  ...props
}: Btn & { variant?: 'default' | 'primary' | 'danger' | 'ghost' | 'brand' }) {
  return <button type="button" className={variant === 'brand' ? 'brand' : 'btn ' + variant} {...props} />;
}
export function NavItem({ active, ...props }: Btn & { active: boolean }) {
  return <button type="button" className="menu" aria-current={active ? 'page' : undefined} {...props} />;
}
export function Row({ children, onClick }: Children & { onClick?: () => void }) {
  return onClick ? (
    <button className="line" onClick={onClick}>
      {children}
    </button>
  ) : (
    <div className="line">{children}</div>
  );
}
export function Panel({ children, inline }: Children & { inline?: boolean }) {
  return <div className={inline ? 'panel r' : 'panel'}>{children}</div>;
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
export function Field(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className="field" aria-label={props.placeholder} {...props} />;
}
export function Select({
  compact,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { compact?: boolean }) {
  return <select className={compact ? 'field compact' : 'field'} {...props} />;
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
      <Icon i={6} />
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
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 id="modalTitle">{title}</h2>
        <Button variant="ghost" onClick={close}>
          关闭
        </Button>
      </div>
      {children}
    </dialog>
  );
}
