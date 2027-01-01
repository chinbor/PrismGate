import React, { useMemo } from 'react';
import { Badge, Button, CodeBar, EmptyState, Notice, Panel, Tag } from '../../desktop/src/components.js';

export type McpPageProps = {
  clientTab: ClientTabKey;
  setClientTab: (tab: ClientTabKey) => void;
  apiPort?: number;
  mcpInfo: {
    enabled?: boolean;
    apiPort?: number;
    baseUrl?: string;
    entryPath?: string;
    nodePath?: string;
    config?: Record<string, any>;
    tools?: Array<{ name: string; title?: string; description?: string; category?: string }>;
  } | null;
  loading: boolean;
  onRefresh: () => void;
  onCopy: (text: string, msg?: string) => void;
  onOpenConfig?: () => void;
  onEnableMcp?: () => void;
};

export type ClientTabKey = 'claude' | 'cursor' | 'generic';

const CLIENT_TABS: Array<{
  key: ClientTabKey;
  label: string;
  pathHint: string;
  note: string;
}> = [
  {
    key: 'claude',
    label: 'Claude Desktop',
    pathHint: 'claude_desktop_config.json',
    note: '将下方配置合并到 Claude Desktop 配置文件后重启客户端即可发现 PrismGate 工具。',
  },
  {
    key: 'cursor',
    label: 'Cursor / Windsurf',
    pathHint: '.cursor/mcp.json 或 ~/.codeium/windsurf/mcp_config.json',
    note: '在 Cursor MCP 设置或 Windsurf MCP 配置文件中粘贴以下 JSON，保存后自动刷新工具列表。',
  },
  {
    key: 'generic',
    label: '通用 stdio MCP',
    pathHint: '标准 MCP stdio 协议（JSON-RPC 2.0）',
    note: '适用于所有兼容 Model Context Protocol stdio 传输的 Agent 框架与桌面客户端。',
  },
];

function isToolEnabled(toolName: string, mcpEnabled: boolean, config?: Record<string, any>): boolean {
  if (!mcpEnabled) return false;
  if (!config || typeof config !== 'object') return true;
  if (toolName === 'generate_image' && config.exposeImage === false) return false;
  if (toolName === 'generate_video' && config.exposeVideo === false) return false;
  if (
    ['generate_music', 'text_to_speech', 'transcribe_audio'].includes(toolName) &&
    config.exposeAudio === false
  ) {
    return false;
  }
  if (Array.isArray(config.disabledTools) && config.disabledTools.includes(toolName)) return false;
  if (Array.isArray(config.enabledTools) && config.enabledTools.length > 0) {
    return config.enabledTools.includes(toolName);
  }
  const directKey = `tool_${toolName}`;
  if (typeof config[directKey] === 'boolean') return config[directKey];
  if (typeof config[toolName] === 'boolean') return config[toolName];
  return true;
}

export function resolveMcpPort(apiPort?: number, mcpInfo?: McpPageProps['mcpInfo']): number {
  if (typeof apiPort === 'number') {
    return Number.isInteger(apiPort) && apiPort > 0 ? apiPort : 0;
  }
  if (typeof mcpInfo?.apiPort === 'number') {
    return Number.isInteger(mcpInfo.apiPort) && mcpInfo.apiPort > 0 ? mcpInfo.apiPort : 0;
  }
  if (typeof mcpInfo?.baseUrl === 'string' && mcpInfo.baseUrl.trim()) {
    try {
      const parsed = new URL(mcpInfo.baseUrl);
      const port = Number(parsed.port);
      if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && Number.isInteger(port) && port > 0) {
        return port;
      }
    } catch {
      return 0;
    }
  }
  return 0;
}

export function McpPage({
  clientTab,
  setClientTab,
  apiPort,
  mcpInfo,
  loading,
  onRefresh,
  onCopy,
  onOpenConfig,
  onEnableMcp,
}: McpPageProps) {
  const enabled = mcpInfo ? mcpInfo.enabled !== false : false;
  const resolvedPort = resolveMcpPort(apiPort, mcpInfo);
  const portReady = resolvedPort > 0;
  const baseUrl = portReady ? `http://127.0.0.1:${resolvedPort}` : '';
  const nodePath = mcpInfo?.nodePath || 'node';
  const entryPath = mcpInfo?.entryPath || '<prismgate-mcp-entry.mjs>';
  const tools = Array.isArray(mcpInfo?.tools) ? mcpInfo.tools : [];

  const activeClient = CLIENT_TABS.find((t) => t.key === clientTab) || CLIENT_TABS[0];

  const configJson = useMemo(() => {
    const serverBlock = {
      command: nodePath,
      args: [entryPath],
      env: {
        PRISMGATE_API_BASE: baseUrl || '<本机网关端口未就绪>',
        PRISMGATE_API_KEY_FILE: '<前往「API 接入」签发子密钥并保存至本地文件后填入路径>',
      },
    };
    return JSON.stringify(
      {
        mcpServers: {
          prismgate: serverBlock,
        },
      },
      null,
      2,
    );
  }, [nodePath, entryPath, baseUrl]);

  const enabledToolCount = useMemo(
    () => tools.filter((tool) => isToolEnabled(tool.name, enabled, mcpInfo?.config)).length,
    [tools, enabled, mcpInfo?.config],
  );

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      {/* 顶部状态卡片 */}
      <Panel className="mb-0 min-w-0">
        <div className="flex flex-wrap items-start sm:items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="panel-title mb-0">MCP 工具桥接</span>
              {loading && !mcpInfo ? (
                <Badge value="检测中" tone="warn" />
              ) : (
                <Badge value={enabled ? '已启用' : '已停用'} tone={enabled ? 'success' : 'neutral'} />
              )}
              {!portReady && <Badge value="端口未就绪" tone="danger" />}
              {tools.length > 0 && (
                <Tag accent>
                  {enabledToolCount} / {tools.length} 工具可用
                </Tag>
              )}
            </div>
            <p className="m-0 text-xs text-soft leading-relaxed">
              将本机 PrismGate 多模态模型能力通过标准 stdio MCP 协议暴露给 Claude Desktop、Cursor、Windsurf 等 AI 客户端。
            </p>
          </div>

          <div className="flex max-w-full flex-wrap items-center gap-2">
            {mcpInfo?.enabled === false && onEnableMcp && (
              <Button size="sm" variant="primary" disabled={loading} onClick={onEnableMcp}>
                一键启用 MCP 服务
              </Button>
            )}
            {onOpenConfig && (
              <Button size="sm" onClick={onOpenConfig}>
                配置工具权限 ⚙
              </Button>
            )}
            <Button size="sm" loading={loading} onClick={onRefresh}>
              刷新
            </Button>
          </div>
        </div>

        {!portReady && (
          <Notice className="mt-3 mb-0 !border-critical/35 !bg-critical/10 !text-critical">
            <span>本机网关 API 端口未就绪（监听失败或尚未启动），已禁用复制配置；请先检查端口占用并刷新状态。</span>
          </Notice>
        )}

        <div className="mt-3">
          <div className="text-[11px] font-medium text-muted mb-1">本机网关地址</div>
          <CodeBar
            className="my-0 min-w-0"
            action={
              <Button
                size="sm"
                variant="ghost"
                disabled={!portReady}
                onClick={() => portReady && onCopy(baseUrl, '网关地址已复制')}
              >
                复制
              </Button>
            }
          >
            {portReady ? baseUrl : '本机网关端口未就绪'}
          </CodeBar>
        </div>
      </Panel>

      {/* 一键客户端接入 + 工具清单：大屏双栏并行展示 */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start min-w-0">
        <Panel className="mb-0 min-w-0 space-y-3 xl:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="panel-title mb-0.5">一键客户端接入</div>
              <small className="text-muted block">选择目标客户端并复制标准 MCP stdio 配置</small>
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={!portReady}
              onClick={() => portReady && onCopy(configJson, `${activeClient.label} 配置 JSON 已复制`)}
            >
              复制配置 JSON
            </Button>
          </div>

          {/* 轻量客户端标签 */}
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="MCP 客户端类型">
            {CLIENT_TABS.map((tab) => {
              const active = tab.key === clientTab;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setClientTab(tab.key)}
                  className={
                    'inline-flex items-center h-7 px-3 rounded-full text-xs font-medium border transition-colors duration-150 ' +
                    (active
                      ? 'bg-accent/15 border-accent/40 text-accent-bright'
                      : 'bg-raised border-edge text-soft hover:text-ink hover:border-edge-strong')
                  }
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="rounded-control border border-edge bg-raised/55 px-3 py-2 text-xs text-soft leading-relaxed space-y-1">
            <div>
              <span className="text-muted">配置位置：</span>
              <code className="text-[11px]">{activeClient.pathHint}</code>
            </div>
            <div>{activeClient.note}</div>
          </div>

          {/* JSON 配置代码块 */}
          <div className="rounded-panel border border-edge bg-base overflow-hidden min-w-0">
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-edge bg-raised/60">
              <span className="text-[11px] font-mono text-muted">mcpServers.prismgate · JSON</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={!portReady}
                onClick={() => portReady && onCopy(configJson, '配置 JSON 已复制')}
              >
                复制
              </Button>
            </div>
            <pre className="m-0 p-3 overflow-x-auto font-mono text-[11.5px] leading-relaxed text-ink">
              <code>{configJson}</code>
            </pre>
          </div>

          {/* 鉴权提示 */}
          <div className="rounded-control border border-accent/25 bg-accent/[0.06] px-3 py-2 text-xs text-soft leading-relaxed">
            <span className="font-medium text-accent-bright mr-1">密钥说明：</span>
            请先前往左侧 <strong className="text-ink font-medium">「API 接入」</strong> 页面签发专用子密钥，将其写入本机仅当前用户可读的文本文件，并把绝对路径填入{' '}
            <code className="text-[11px]">PRISMGATE_API_KEY_FILE</code>，避免在客户端配置中明文暴露密钥。
          </div>
        </Panel>

        {/* 已暴露多模态工具清单卡片 */}
        <Panel className="mb-0 min-w-0 xl:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="min-w-0">
              <div className="panel-title mb-0.5">已暴露多模态工具清单</div>
              <small className="text-muted block">客户端连接后可直接调用以下本地网关工具</small>
            </div>
            <span className="text-xs font-mono text-muted tabular-nums">共 {tools.length} 项</span>
          </div>

          {tools.length === 0 ? (
            <EmptyState
              compact
              loading={loading}
              title={loading ? '正在加载 MCP 工具清单…' : '暂无已暴露的 MCP 工具'}
              description={loading ? undefined : '请确认 MCP 桥接服务已启用，或点击右上角刷新重新探测。'}
            />
          ) : (
            <div className="divide-y divide-edge rounded-control border border-edge bg-raised/35 overflow-hidden">
              {tools.map((tool) => {
                const active = isToolEnabled(tool.name, enabled, mcpInfo?.config);
                return (
                  <div
                    key={tool.name}
                    className="px-3.5 py-2.5 flex flex-wrap sm:flex-nowrap items-start sm:items-center justify-between gap-2.5 min-w-0"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => onCopy(tool.name, `已复制工具名 ${tool.name}`)}
                          className="inline-flex items-center h-6 px-2 rounded-md border border-edge bg-base font-mono text-[11.5px] text-cyan hover:border-edge-strong transition-colors"
                          title="点击复制工具名"
                        >
                          {tool.name}
                        </button>
                        {tool.title && <span className="text-xs font-medium text-ink">{tool.title}</span>}
                        {tool.category && <Tag>{tool.category}</Tag>}
                      </div>
                      {tool.description && (
                        <p className="m-0 text-xs text-soft leading-relaxed break-words">{tool.description}</p>
                      )}
                    </div>
                    <div className="shrink-0">
                      <Badge value={active ? '已启用' : '未启用'} tone={active ? 'success' : 'neutral'} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
