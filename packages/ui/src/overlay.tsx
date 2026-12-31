import React, { useEffect, useRef } from 'react';
import { Button } from './primitives.js';

export function Modal({
  title,
  close,
  size = 'default',
  children,
}: {
  title: string;
  close: () => void;
  size?: 'default' | 'lg';
  children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    node.querySelector('input')?.focus();
    return () => {
      if (node.open) node.close();
    };
  }, [title]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="modalTitle"
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
      className={size === 'lg' ? 'dialog dialog-lg' : 'dialog'}
    >
      <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-edge shrink-0">
        <h2 id="modalTitle" className="truncate">{title}</h2>
        <Button variant="ghost" size="sm" onClick={close}>
          关闭
        </Button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">{children}</div>
    </dialog>
  );
}
