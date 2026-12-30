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
        <Panel>
          <div className="r split wrap">
            <div>
              <div className="panel-title">OpenAI 兼容接口</div>
              <small>Bearer 鉴权 · 仅允许本机 127.0.0.1 访问</small>
            </div>
            <Button variant="primary" onClick={onCreateKey}>
              创建子密钥
            </Button>
          </div>
          <CodeBar
            className="mt-3"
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
        <span className="text-muted font-mono">{rows.length}</span>
      </Group>
      {loaded && !rows.length && <Empty>暂无客户端授权</Empty>}
      {rows.map((x) => (
        <Row key={x.id}>
          <span className="fill font-medium text-ink">{x.name}</span>
          <code className="px-2 py-0.5 rounded bg-base border border-edge">{x.prefix}</code>
          {x.revoked ? (
            <Badge value="已撤销" good={false} />
          ) : (
            <Button size="sm" variant="danger" onClick={() => onRevoke(x.id)}>
              撤销
            </Button>
          )}
        </Row>
      ))}
    </>
  );
}
