import React, { useState } from 'react';
import { Badge, Button, CodeBar, EmptyState, Panel, Row, Tabs } from '../components.js';

const snippetTabs = ['cURL', 'OpenAI Python', 'OpenAI Node', '通用客户端'];

function clientSnippets(endpointUrl: string) {
  const baseUrl = endpointUrl.replace(/\/+$/, '');
  const quoted = JSON.stringify(baseUrl);
  return [
    [`curl --fail-with-body "${baseUrl}/models" \\`, '  -H "Authorization: Bearer $PRISMGATE_API_KEY"'].join('\n'),
    [
      'import os',
      'from openai import OpenAI',
      '',
      'client = OpenAI(',
      `    base_url=${quoted},`,
      '    api_key=os.environ["PRISMGATE_API_KEY"],',
      ')',
      'print(client.models.list())',
    ].join('\n'),
    [
      'import OpenAI from "openai";',
      '',
      'const client = new OpenAI({',
      `  baseURL: ${quoted},`,
      '  apiKey: process.env.PRISMGATE_API_KEY,',
      '});',
      'console.log(await client.models.list());',
    ].join('\n'),
    [
      `Base URL: ${baseUrl}`,
      'API Key: <你的客户端子密钥>',
      `GET ${baseUrl}/models`,
      'Authorization: Bearer <你的客户端子密钥>',
    ].join('\n'),
  ];
}

export function useAccessPageState() {
  const [tab, setTab] = useState(0);
  const [hideRevoked, setHideRevoked] = useState(false);
  return { tab, setTab, hideRevoked, setHideRevoked };
}

export type AccessPageProps = {
  viewState: ReturnType<typeof useAccessPageState>;
  endpointUrl: string;
  loaded: boolean;
  rows: any[];
  onCreateKey: () => void;
  onCopyEndpoint: () => void;
  onRevoke: (id: string) => void;
};

export function AccessPage({ viewState, endpointUrl, loaded, rows, onCreateKey, onCopyEndpoint, onRevoke }: AccessPageProps) {
  const { tab, setTab, hideRevoked, setHideRevoked } = viewState;
  const [copyStatus, setCopyStatus] = useState('');
  const snippet = clientSnippets(endpointUrl)[tab];
  const visible = hideRevoked ? rows.filter((row) => !row.revoked) : rows;

  async function copySnippet() {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('复制失败，请手动复制');
    }
  }

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start min-w-0">
      <Panel className="mb-0 min-w-0 xl:col-span-5">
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
      <Panel className="mb-0 min-w-0 xl:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="panel-title mb-0">客户端接入代码片段</h2>
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="text-xs text-muted">
              {copyStatus}
            </span>
            <Button size="sm" disabled={!endpointUrl} onClick={() => void copySnippet()}>
              复制代码
            </Button>
          </div>
        </div>
        <Tabs
          className="my-2 flex-wrap"
          items={snippetTabs}
          index={tab}
          on={(next) => {
            setTab(next);
            setCopyStatus('');
          }}
        />
        {endpointUrl ? (
          <>
            <pre className="m-0 rounded-control border border-edge bg-base p-3 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-ink">
              <code>{snippet}</code>
            </pre>
            {tab < 3 && (
              <p className="mt-2 mb-0 text-xs text-muted">
                将客户端子密钥设为 <code>PRISMGATE_API_KEY</code> 环境变量。
              </p>
            )}
          </>
        ) : (
          <EmptyState compact title="接口尚未启动" description="本地网关启动后将自动生成可复制的客户端接入代码。" />
        )}
      </Panel>
      </div>
      <section className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="panel-title mb-0">
            客户端授权 <span className="ml-1 font-mono tabular-nums text-muted">{visible.length}</span>
          </h2>
          <Button
            size="sm"
            aria-pressed={hideRevoked}
            variant={hideRevoked ? 'primary' : 'default'}
            onClick={() => setHideRevoked(!hideRevoked)}
          >
            隐藏已撤销
          </Button>
        </div>
        <div className="card-list">
          {loaded && !visible.length && (
            <EmptyState
              compact
              title={rows.length ? '暂无有效的客户端授权' : '暂无客户端授权'}
              description="点击上方「创建子密钥」签发专用访问凭证，用于本地客户端或工作流鉴权。"
            />
          )}
          {!loaded && !rows.length && <EmptyState compact loading title="正在加载客户端授权…" />}
          {visible.map((x) => (
            <Row key={x.id} className="flex-wrap sm:flex-nowrap">
              <span className="fill min-w-0 font-medium text-ink truncate" title={x.name}>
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
        </div>
      </section>
    </div>
  );
}
