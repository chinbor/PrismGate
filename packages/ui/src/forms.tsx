import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon, cn } from './primitives.js';
import { THEME_OPTIONS, type ThemeMode } from './theme.js';

export function Field({
  label,
  className,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & { label?: string }) {
  const input = (
    <input
      className={cn('field', className)}
      aria-label={props['aria-label'] || label || props.placeholder}
      {...props}
    />
  );
  return label ? (
    <label className="field-group">
      <span className="field-label">{label}</span>
      {input}
    </label>
  ) : (
    <div className="mb-3">{input}</div>
  );
}

export const Input = Field;

export type SelectOption = {
  value: string | number;
  label: string;
  disabled?: boolean;
};

type SelectChangeEvent = { target: { value: string } };

export type SelectProps = {
  value?: string | number;
  defaultValue?: string | number;
  options?: SelectOption[];
  children?: React.ReactNode;
  onChange?: (event: SelectChangeEvent) => void;
  compact?: boolean;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
};

function extractOptions(children: React.ReactNode): SelectOption[] {
  const result: SelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      result.push(...extractOptions((child.props as { children?: React.ReactNode }).children));
      return;
    }
    const props = child.props as { value?: string | number; disabled?: boolean; children?: React.ReactNode };
    const text =
      typeof props.children === 'string' || typeof props.children === 'number'
        ? String(props.children)
        : React.Children.toArray(props.children).join('');
    result.push({
      value: props.value !== undefined ? props.value : text,
      label: text,
      disabled: Boolean(props.disabled),
    });
  });
  return result;
}

export function Select({
  compact,
  label,
  options,
  children,
  value,
  defaultValue,
  onChange,
  placeholder = '请选择',
  disabled,
  className,
  'aria-label': ariaLabel,
}: SelectProps) {
  const items = useMemo(() => options ?? extractOptions(children), [options, children]);
  const [internal, setInternal] = useState<string>(() =>
    defaultValue !== undefined ? String(defaultValue) : items[0] ? String(items[0].value) : '',
  );
  const current = value !== undefined ? String(value) : internal;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = items.find((item) => String(item.value) === current);

  useEffect(() => {
    if (!open) return;
    const idx = items.findIndex((item) => String(item.value) === current);
    setActiveIndex(idx >= 0 ? idx : 0);
    const position = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const spaceBelow = window.innerHeight - rect.bottom;
      const openUp = spaceBelow < 220 && rect.top > spaceBelow;
      setMenuStyle({
        position: 'fixed',
        left: rect.left,
        width: rect.width,
        ...(openUp ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
      });
    };
    position();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open, items, current]);

  const choose = (opt: SelectOption) => {
    if (opt.disabled) return;
    const next = String(opt.value);
    if (value === undefined) setInternal(next);
    onChange?.({ target: { value: next } });
    setOpen(false);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === 'Escape') {
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (items.length) {
        setActiveIndex((i) => (i + 1) % items.length);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (items.length) {
        setActiveIndex((i) => (i - 1 + items.length) % items.length);
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else if (items[activeIndex]) {
        choose(items[activeIndex]);
      }
    }
  };

  const control = (
    <div ref={wrapRef} className={cn('select-wrap', compact && 'compact', className)}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel || label || placeholder}
        disabled={disabled}
        className={cn('select-trigger', compact && 'compact', open && 'open')}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={onKeyDown}
      >
        <span className={cn('select-value', !selected && 'text-muted')}>
          {selected ? selected.label : placeholder}
        </span>
        <svg
          className={cn('select-chevron', open && 'open')}
          width="14"
          height="14"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path
            d="m6 9 6 6 6-6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div ref={menuRef} role="listbox" className="select-menu" style={menuStyle}>
            {items.length ? (
              items.map((opt, idx) => {
                const isSelected = String(opt.value) === current;
                const isActive = idx === activeIndex;
                return (
                  <button
                    key={String(opt.value) + '-' + idx}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    className={cn('select-option', isSelected && 'selected', isActive && 'active')}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => choose(opt)}
                  >
                    <span className="truncate">{opt.label}</span>
                    {isSelected && <Icon i={11} size={13} />}
                  </button>
                );
              })
            ) : (
              <div className="px-3 py-2 text-xs text-muted">暂无可选项</div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );

  return label ? (
    <div className="field-group">
      <span className="field-label">{label}</span>
      {control}
    </div>
  ) : (
    <div className={compact ? '' : 'mb-3'}>{control}</div>
  );
}

export function SearchBox({
  value,
  onChange,
  placeholder,
  className,
}: {
  value: string;
  onChange: (s: string) => void;
  placeholder: string;
  className?: string;
}) {
  return (
    <label className={cn('search', className)}>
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

export function ThemeToggle({
  value,
  onChange,
  compact = false,
  className,
}: {
  value: ThemeMode;
  onChange: (mode: ThemeMode) => void;
  compact?: boolean;
  className?: string;
}) {
  const items = compact
    ? (['system', 'dark', 'light'] as ThemeMode[])
        .map((m) => THEME_OPTIONS.find((o) => o.value === m))
        .filter((o): o is (typeof THEME_OPTIONS)[number] => Boolean(o))
    : THEME_OPTIONS;
  return (
    <div className={cn('theme-switch', className)} role="group" aria-label="界面主题切换">
      {items.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={value === opt.value}
          title={opt.description}
          onClick={() => onChange(opt.value)}
        >
          {opt.value === 'light' && <Icon i={18} size={12} />}
          {opt.value === 'dark' && <Icon i={19} size={12} />}
          <span>
            {compact ? (opt.value === 'system' ? '系统' : opt.value === 'dark' ? '深色' : '浅色') : opt.label}
          </span>
        </button>
      ))}
    </div>
  );
}

export const ThemeSwitcher = ThemeToggle;
