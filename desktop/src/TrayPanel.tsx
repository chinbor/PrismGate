import React, { useEffect, useState } from 'react';
import { Logo, Icon, Button, Badge } from './components.js';

export function TrayPanel() {
  const [snapshot, setSnapshot] = useState<any>(null);
  const [message, setMessage] = useState('');
  const run = window.gate.tray;
  useEffect(() => {
    let live = true;
    async function refresh() {
      if (document.hidden) return;
      try {
        const value = await run('snapshot');
        if (live) setSnapshot(value);
      } catch {
        if (live) setSnapshot(null);
      }
    }
    document.addEventListener('visibilitychange', refresh);
    const timer = setInterval(refresh, 5000);
    void refresh();
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 1800);
    return () => clearTimeout(timer);
  }, [message]);
  return (
    <main
      className="flex h-screen flex-col border border-edge bg-surface p-3"
      onKeyDown={(e) => {
        if (e.key === 'Escape') run('hide');
      }}
    >
      <div className="flex items-center gap-2 px-1 py-2">
        <img src="logo.svg" width="24" alt="" />
        <b className="flex-1 text-[15px]">PrismGate</b>
        <Badge good={Boolean(snapshot?.address)} value={snapshot?.address ? '服务在线' : '未连接'} />
      </div>
      <div className="mt-2 flex items-center justify-between rounded-control border border-edge bg-base px-3 py-2">
        <code className="text-[12px] text-soft">{snapshot?.address || '接口未启动'}</code>
        <button
          className="text-accent-bright"
          disabled={!snapshot?.address}
          onClick={async () => setMessage((await run('copy')) ? '已复制' : '未连接')}
        >
          {message || '复制'}
        </button>
      </div>
      <div className="flex items-center justify-between px-2 pb-1 pt-3 text-caption text-soft">
        <span>产品插件</span>
        <span>{snapshot ? snapshot.count + ' / ' + snapshot.products.length + ' 在线' : '正在连接'}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {snapshot?.products.map((p: any, i: number) => (
          <button
            key={p.id}
            className="flex h-9 w-full items-center gap-3 rounded-control px-2 text-left hover:bg-hover"
            onClick={() => run('open', p.id)}
          >
            <Logo i={i} size={17} boxed={false} />
            <span className="flex-1">{p.name}</span>
            <span className={p.running ? 'text-positive' : 'text-muted'}>
              {p.running ? '运行中' : '未运行'}
            </span>
            <Icon i={7} size={12} />
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-edge pt-3">
        <Button variant="ghost" onClick={() => run('open', 'tasks')}>
          查看任务
        </Button>
        <Button variant="primary" onClick={() => run('open')}>
          打开主窗口
        </Button>
      </div>
    </main>
  );
}
