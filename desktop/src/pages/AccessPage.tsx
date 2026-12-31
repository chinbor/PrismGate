import React from 'react';
import { Badge, Button, CodeBar, Empty, Group, Panel, Row } from '../components.js';

export type AccessPageProps = {
  endpointUrl: string;
  loaded: boolean;
  rows: any[];
  onCreateKey: () => void;
  onCopyEndpoint: () => void;
  onRevoke: (id: string) => void;
};

export function AccessPage({
  endpointUrl,
  loaded,
  rows,
  onCreateKey,
  onCopyEndpoint,
  onRevoke,
}: AccessPageProps) {
  return (
    <>
      <div className="pad">
        <Panel className="mb-0">
          <div className="r split wrap items-start sm:items-center gap-3">
            <div className="min-w-0">
              <div className="panel-title mb-0.5">OpenAI 兼容接口</div>
              <small className="block leading-4 text-muted">Bearer 鉴权 · 仅允许本机 127.0.0.1 访问</small>
            </div>
            <Button variant="primary" className="shrink-0" onClick={onCreateKey}>
              创建子密钥
            </Button>
          </div>
          <CodeBar
            className="mt-3 mb-0 min-w-0"
            action={
              endpointUrl ? (
                <Button size="sm" variant="ghost" onClick={onCopyEndpoint}>
                  复制
                </Button>
              ) : null
            }
          >
            {endpointUrl || '接口未启动，请检查端口占用'}
          </CodeBar>
        </Panel>
      </div>
      <Group>
        <span>客户端授权</span>
        <span className="text-muted font-mono tabular-nums">{rows.length}</span>
      </Group>
      {loaded && !rows.length && <Empty>暂无客户端授权</Empty>}
      {rows.map((x) => (
        <Row key={x.id} className="flex-wrap sm:flex-nowrap">
          <span className="fill font-medium text-ink truncate" title={x.name}>
            {x.name}
          </span>
          <code className="inline-flex items-center h-6 px-2 rounded-md bg-base border border-edge font-mono text-[11.5px] leading-none text-soft shrink-0">
            {x.prefix}
          </code>
          <div className="w-[72px] flex justify-end shrink-0">
            {x.revoked ? (
              <Badge value="已撤销" tone="neutral" />
            ) : (
              <Button size="sm" variant="danger" onClick={() => onRevoke(x.id)}>
                撤销
              </Button>
            )}
          </div>
        </Row>
      ))}
    </>
  );
}
