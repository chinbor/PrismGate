import React, { useEffect, useState } from 'react';
import { Input, Select } from './forms.js';

export type PaginationProps = {
  page: number;
  pageSize: number;
  total: number;
  pageSizeOptions?: number[];
  disabled?: boolean;
  loading?: boolean;
  contextLabel?: string;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
  enableKeyboardShortcuts?: boolean;
};

export function clampPage(page: number, count: number) {
  return count ? Math.max(1, Math.min(count, Math.trunc(page) || 1)) : 0;
}
export function pageNumbers(current: number, count: number) {
  const numbers: (number | 'back' | 'forward')[] = [];
  if (count <= 9) return Array.from({ length: count }, (_, i) => i + 1);
  const start = current <= 5 ? 2 : current >= count - 4 ? count - 6 : current - 2;
  const end = current <= 5 ? 7 : current >= count - 4 ? count - 1 : current + 2;
  numbers.push(1);
  if (start > 2) numbers.push('back');
  for (let i = start; i <= end; i++) numbers.push(i);
  if (end < count - 1) numbers.push('forward');
  numbers.push(count);
  return numbers;
}
export function jumpPage(current: number, direction: 'back' | 'forward', count: number) {
  return clampPage(current + (direction === 'back' ? -5 : 5), count);
}
export function resizedPage(current: number, size: number, next: number) {
  return Math.floor((Math.max(0, current - 1) * size) / next) + 1;
}

export function Pagination({
  page,
  pageSize,
  total,
  pageSizeOptions = [10, 20, 50, 100],
  disabled,
  loading,
  contextLabel,
  onPageChange,
  onPageSizeChange,
  enableKeyboardShortcuts = true,
}: PaginationProps) {
  const size = Math.max(1, pageSize);
  const count = Math.ceil(Math.max(0, total) / size);
  const current = clampPage(page, count);
  const locked = disabled || loading || !count;
  const [draft, setDraft] = useState('');
  useEffect(() => setDraft(''), [current, count, size]);
  function go(target: number) {
    const next = clampPage(target, count);
    if (!locked && next !== current) onPageChange(next);
  }
  useEffect(() => {
    if (!enableKeyboardShortcuts || locked) return;
    function key(e: KeyboardEvent) {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented || e.isComposing) return;
      if (
        document.querySelector('dialog[open],[role="dialog"]') ||
        (e.target instanceof HTMLElement &&
          (e.target.isContentEditable || e.target.closest('input,textarea,select,dialog,[role=textbox],[role=dialog]')))
      )
        return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = clampPage(current + (e.key === 'ArrowLeft' ? -1 : 1), count);
      if (next !== current) onPageChange(next);
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [enableKeyboardShortcuts, locked, current, count, onPageChange]);
  function button(label: string, content: string | number, target: number, active = false) {
    return (
      <button
        type="button"
        key={label}
        aria-label={label}
        title={label}
        aria-current={active ? 'page' : undefined}
        disabled={locked || target < 1 || target > count}
        onClick={() => go(target)}
      >
        {content}
      </button>
    );
  }
  return (
    <nav className="prism-pages" role="navigation" aria-label={(contextLabel ?? '') + '分页'} aria-busy={loading}>
      <div className="pg-bar">
        <div className="pg-info" aria-live="polite">
          {count > 0 && (
            <span className="pg-range">
              {contextLabel && contextLabel + ' · '}第 {(current - 1) * size + 1}–{Math.min(current * size, total)}{' '}
              条，共 {total} 条
            </span>
          )}
          <strong>
            {count > 0 && <span className="pg-range">第 </span>}
            {current} / {count} 页
          </strong>
          <span className={count ? 'pg-short' : ''}> · 共 {total} 条</span>
        </div>
        <div className="pg-nav">
          {button('首页', '«', current === 1 ? 0 : 1)}
          {button('上一页', '‹', current - 1)}
          {count > 0 && (
            <div className="pg-numbers">
              {pageNumbers(current, count).map((n) =>
                typeof n === 'number'
                  ? button('第 ' + n + ' 页', n, n, n === current)
                  : button(n === 'back' ? '快退 5 页' : '快进 5 页', '…', jumpPage(current, n, count)),
              )}
            </div>
          )}
          <strong className={count ? 'pg-short' : ''}>
            {current} / {count}
          </strong>
          {button('下一页', '›', current + 1)}
          {button('末页', '»', current === count ? 0 : count)}
        </div>
        <div className="pg-actions">
          {onPageSizeChange && (
            <Select
              compact
              size="sm"
              aria-label="每页条数"
              disabled={locked}
              value={size}
              className="pg-size-select"
              options={[...new Set([...pageSizeOptions, size])]
                .filter((n) => Number.isSafeInteger(n) && n > 0)
                .sort((a, b) => a - b)
                .map((n) => ({ value: n, label: `${n} 条/页` }))}
              onChange={(e) => {
                const next = Number(e.target.value);
                onPageSizeChange(next);
                onPageChange(resizedPage(current, size, next));
              }}
            />
          )}
          <label className="pg-jump">
            跳至{' '}
            <Input
              compact
              size="sm"
              aria-label="跳至页码"
              disabled={locked}
              inputMode="numeric"
              placeholder={String(current)}
              value={draft}
              className="pg-jump-input"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.blur();
                } else if (e.key === 'Escape') setDraft('');
              }}
              onBlur={() => {
                if (/^[+-]?\d+$/.test(draft.trim())) go(Number(draft));
                setDraft('');
              }}
            />{' '}
            页
          </label>
        </div>
      </div>
    </nav>
  );
}
