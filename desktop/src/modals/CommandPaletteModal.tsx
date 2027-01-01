import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../components.js';
import {
  detectShortcutLabel,
  groupCommands,
  searchCommands,
  type RegisteredCommand,
} from '../workbench/commandRegistry.js';

export type CommandPaletteModalProps = {
  open: boolean;
  commands: RegisteredCommand[];
  onClose: () => void;
  onRun: (command: RegisteredCommand) => void;
};

export function CommandPaletteModal({ open, commands, onClose, onRun }: CommandPaletteModalProps) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const shortcut = detectShortcutLabel();

  const hits = useMemo(() => searchCommands(commands, query), [commands, query]);
  const groups = useMemo(() => {
    if (query.trim()) return [{ category: '匹配结果', items: hits }];
    return groupCommands(hits);
  }, [hits, query]);
  const flat = useMemo(() => groups.flatMap((group) => group.items), [groups]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const node = listRef.current?.querySelector('[data-active="true"]');
    if (node instanceof HTMLElement) node.scrollIntoView({ block: 'nearest' });
  }, [active, open, flat.length]);

  if (!open) return null;

  const runActive = () => {
    const command = flat[active];
    if (!command) return;
    onRun(command);
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-start justify-center bg-black/45 px-4 pt-[12vh]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        className="w-full max-w-[640px] overflow-hidden rounded-[16px] border border-edge-strong/80 bg-surface shadow-2xl"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActive((value) => (flat.length ? (value + 1) % flat.length : 0));
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActive((value) => (flat.length ? (value - 1 + flat.length) % flat.length : 0));
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            runActive();
          }
        }}
      >
        <div className="flex items-center gap-2 border-b border-edge px-4 py-3">
          <Icon i={6} size={15} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索命令、页面或插件动作"
            className="h-8 w-full bg-transparent text-[14px] text-ink outline-none placeholder:text-muted"
            aria-label="搜索命令"
          />
          <kbd className="kbd shrink-0">{shortcut}</kbd>
        </div>
        <div ref={listRef} className="max-h-[52vh] overflow-auto px-2 py-2">
          {flat.length === 0 ? (
            <div className="px-3 py-8 text-center text-[13px] text-muted">没有匹配的命令</div>
          ) : (
            groups.map((group) => (
              <div key={group.category} className="mb-2 last:mb-0">
                <div className="px-2.5 pb-1 pt-1 text-[11px] font-medium tracking-wide text-muted">
                  {group.category}
                </div>
                {group.items.map((command) => {
                  const index = flat.findIndex((item) => item.id === command.id);
                  const selected = index === active;
                  return (
                    <button
                      key={command.id}
                      type="button"
                      data-active={selected ? 'true' : 'false'}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => onRun(command)}
                      className={
                        'flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-left transition-colors ' +
                        (selected ? 'bg-accent/15 text-ink' : 'text-soft hover:bg-raised')
                      }
                    >
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{command.title}</span>
                      <span
                        className={
                          'shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] ' +
                          (command.source === 'host'
                            ? 'border-edge text-muted'
                            : 'border-accent/30 bg-accent/10 text-accent-bright')
                        }
                      >
                        {command.source === 'host' ? '宿主' : command.pluginName || '插件'}
                      </span>
                      {command.shortcut ? <kbd className="kbd shrink-0">{command.shortcut}</kbd> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
        <div className="flex items-center justify-between border-t border-edge px-4 py-2 text-[11px] text-muted">
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
          <span>{flat.length} 条命令</span>
        </div>
      </div>
    </div>
  );
}
