import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon, cn } from './primitives.js';
import { THEME_OPTIONS, type ThemeMode } from './theme.js';

export type FieldProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  label?: string;
  compact?: boolean;
  size?: 'md' | 'sm';
};

export function Field({ label, compact, size = 'md', className, ...props }: FieldProps) {
  const input = (
    <input
      className={cn('field', compact && 'compact', size === 'sm' && 'sm', className)}
      aria-label={props['aria-label'] || label || props.placeholder}
      {...props}
    />
  );
  if (label) {
    return (
      <label className="field-group">
        <span className="field-label">{label}</span>
        {input}
      </label>
    );
  }
  return compact ? input : <div className="mb-3">{input}</div>;
}

export const Input = Field;

export type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  label?: string;
  compact?: boolean;
};

export function Textarea({ label, compact, className, ...props }: TextareaProps) {
  const textarea = (
    <textarea
      className={cn('field', className)}
      aria-label={props['aria-label'] || label || props.placeholder}
      {...props}
    />
  );
  if (label) {
    return (
      <label className="field-group">
        <span className="field-label">{label}</span>
        {textarea}
      </label>
    );
  }
  return compact ? textarea : <div className="mb-3">{textarea}</div>;
}

export type CheckboxProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  label?: React.ReactNode;
};

export function Checkbox({ label, className, disabled, ...props }: CheckboxProps) {
  const input = (
    <input
      type="checkbox"
      disabled={disabled}
      className={cn('size-3.5 rounded border-edge-strong accent-accent cursor-pointer disabled:cursor-not-allowed', !label && className)}
      {...props}
    />
  );
  if (!label) return input;
  return (
    <label
      className={cn(
        'inline-flex items-center gap-2 text-xs text-soft select-none',
        disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer',
        className,
      )}
    >
      {input}
      <span>{label}</span>
    </label>
  );
}

export type SwitchProps = {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  className?: string;
  'aria-label'?: string;
};

export function Switch({ checked, onChange, disabled, size = 'sm', id, className, 'aria-label': ariaLabel }: SwitchProps) {
  const md = size === 'md';
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex shrink-0 items-center rounded-full border transition-[background-color,border-color] duration-150',
        md ? 'h-6 w-11' : 'h-5 w-9',
        checked ? 'bg-accent border-accent' : md ? 'bg-base border-edge-strong' : 'bg-hover border-edge-strong',
        className,
      )}
    >
      <span
        className={cn(
          'inline-block rounded-full bg-on-accent shadow-sm transition-transform duration-150',
          md ? 'size-[18px]' : 'size-3.5',
          checked
            ? md
              ? 'translate-x-[22px]'
              : 'translate-x-[18px]'
            : md
              ? 'translate-x-0.5 border border-edge-strong/70'
              : 'translate-x-[2px]',
        )}
      />
    </button>
  );
}

export type RangeProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'>;

export function Range({ className, ...props }: RangeProps) {
  return <input type="range" className={cn('accent-accent cursor-pointer disabled:cursor-not-allowed', className)} {...props} />;
}

export type ColorInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'>;

export function ColorInput({ className, ...props }: ColorInputProps) {
  return (
    <input
      type="color"
      className={cn('h-9 w-12 shrink-0 rounded-control border border-edge bg-base cursor-pointer disabled:cursor-not-allowed', className)}
      {...props}
    />
  );
}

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
  size?: 'md' | 'sm';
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
  size = 'md',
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
    <div ref={wrapRef} className={cn('select-wrap', compact && 'compact', size === 'sm' && 'sm', className)}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel || label || placeholder}
        disabled={disabled}
        className={cn('select-trigger', compact && 'compact', size === 'sm' && 'sm', open && 'open')}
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
