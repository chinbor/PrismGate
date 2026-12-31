import type { ReactNode } from 'react';
import { Badge, Button, Field, Icon, Row, Tag } from '../components.js';

export type QuickNavModalProps = {
  q: string;
  setQ: (v: string) => void;
  nav: readonly string[];
  glyph: readonly number[];
  pageKeys?: readonly string[];
  enabledPageKeys?: Set<string>;
  products: any[];
  match: (value: string) => boolean;
  tr: (value: string) => string;
  state: (p: any) => any;
  logo: (p: any) => ReactNode;
  setPage: (p: number, prod?: string, detail?: boolean) => void;
};

const DEFAULT_PAGE_KEYS = ['overview', 'plugins', 'route', 'tasks', 'usage', 'keys', 'settings'] as const;

export function QuickNavModal({
  q,
  setQ,
  nav,
  glyph,
  pageKeys,
  enabledPageKeys,
  products,
  match,
  tr,
  state,
  logo,
  setPage,
}: QuickNavModalProps) {
  const keys = pageKeys ?? DEFAULT_PAGE_KEYS;
  return (
    <>
      <Field autoFocus value={q} placeholder="搜索页面和产品" onChange={(e) => setQ(e.target.value)} />
      <div className="max-h-80 overflow-auto space-y-0.5">
        {nav.map((x, i) => {
          const pageKey = keys[i];
          if (enabledPageKeys && pageKey && !enabledPageKeys.has(pageKey)) return null;
          if (!match(x)) return null;
          return (
            <Row key={'nav-' + i} onClick={() => setPage(i)}>
              <span className="text-soft">
                <Icon i={glyph[i]} />
              </span>
              <span className="fill text-ink">{x}</span>
              <span className="text-[11px] text-muted">页面</span>
            </Row>
          );
        })}
        {products
          .filter((x) => match(x.name + x.id + (x.family || '') + (x.capabilities || []).map(tr).join('')))
          .map((x) => {
            const s = state(x);
            const ok = Boolean(s?.running && !['warn', 'err'].includes(s.state));
            const acc = s?.account;
            const statusLabel = !s
              ? '未连接'
              : ok
                ? acc?.summary || '运行中'
                : acc?.state === 'missing'
                  ? '未登录'
                  : '未运行';
            return (
              <Row key={'prod-' + x.id} onClick={() => setPage(1, x.id, true)}>
                {logo(x)}
                <div className="fill min-w-0">
                  <div className="text-[13px] font-medium text-ink truncate">{x.name}</div>
                </div>
                <Tag>{x.family}</Tag>
                <Badge good={ok} value={statusLabel} />
              </Row>
            );
          })}
      </div>
    </>
  );
}

export type ConfirmActionModalProps = {
  info: any;
  close: () => void;
  mutate: (action: string, args?: any) => void;
};

export function ConfirmActionModal({ info, close, mutate }: ConfirmActionModalProps) {
  return (
    <>
      <p className="text-soft">请确认此操作。</p>
      <div className="dialog-footer">
        <Button variant="ghost" onClick={close}>
          取消
        </Button>
        <Button variant="primary" onClick={() => mutate(info.action, info.args)}>
          确认
        </Button>
      </div>
    </>
  );
}
