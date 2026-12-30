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
      className={size === 'lg' ? 'dialog dialog-lg' : 'dialog'}
    >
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
