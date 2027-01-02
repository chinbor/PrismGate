import React, { useMemo, useState } from 'react';
import { Badge, Button, EmptyState, Notice, Panel, Tag } from '../../desktop/src/components.js';
import { AGENT_ICON_DATA_URIS } from './agentIcons.js';

export type SkillLinkStatus = 'linked' | 'copied' | 'drifted' | 'unlinked' | 'unsupported';
export type McpSyncStatus = 'synced' | 'outdated' | 'unconfigured' | 'conflict' | 'unsupported';

export type AgentIntegrationInfo = {
  id: string;
  label: string;
  description: string;
  detected: boolean;
  skill: {
    supported: boolean;
    status: SkillLinkStatus;
    skillsDir: string | null;
    installDir: string | null;
    linkTarget: string | null;
    installedVersion: string | null;
  };
  mcp: {
    supported: boolean;
    status: McpSyncStatus;
    configPath: string | null;
    format: string | null;
    note: string | null;
  };
};

export type SkillBundleInfo = {
  skillName: string;
  version: string;
  baseUrl: string;
  managedKeyReady?: boolean;
  managedKeyFile?: string | null;
  library?: {
    root: string;
    skillDir: string;
    skillFilePath: string;
    scriptFilePath: string;
    mcpManifestPath: string;
  };
  skillMarkdown: string;
  scriptSource: string;
  mcpManifest?: string;
  skillFiles?: Array<{ path: string; content: string }>;
  agents?: AgentIntegrationInfo[];
  quickCommands?: {
    checkModels: string;
    generateImage: string;
    routePreview: string;
  };
};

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
    skill?: SkillBundleInfo;
  } | null;
  loading: boolean;
  onRefresh: () => void;
  onCopy: (text: string, msg?: string) => void;
  onOpenConfig?: () => void;
  onEnableMcp?: () => void;
  onLinkSkill?: (targetId: string) => void;
  onUnlinkSkill?: (targetId: string) => void;
  onLinkAllDetectedSkills?: () => void;
  onSyncAllDetectedMcp?: () => void;
  onSyncMcp?: (targetId: string) => void;
  onRemoveMcp?: (targetId: string) => void;
  onRotateAgentKey?: () => void;
  onOpenSkillFolder?: (dir: string) => void;
};

export type ClientTabKey = 'claude' | 'cursor' | 'generic';
type AgentFilterKey = 'detected' | 'all';
type ModeTabKey = 'skill' | 'mcp';

type GroupedAgentEntry = {
  key: string;
  primary: AgentIntegrationInfo;
  members: AgentIntegrationInfo[];
  detected: boolean;
  path: string;
};

function normalizePathKey(p: string): string {
  return p.trim().replace(/[\\/]+$/, '').toLowerCase();
}

function groupAgentsByPath(
  agents: AgentIntegrationInfo[],
  mode: ModeTabKey,
): GroupedAgentEntry[] {
  const map = new Map<string, GroupedAgentEntry>();
  const order: string[] = [];

  for (const agent of agents) {
    const rawPath = mode === 'skill'
      ? agent.skill.supported ? agent.skill.installDir : null
      : agent.mcp.supported ? agent.mcp.configPath : null;
    if (!rawPath) continue;

    const key = normalizePathKey(rawPath);
    const existing = map.get(key);
    if (existing) {
      existing.members.push(agent);
      if (agent.detected) existing.detected = true;
    } else {
      map.set(key, {
        key,
        primary: agent,
        members: [agent],
        detected: agent.detected,
        path: rawPath,
      });
      order.push(key);
    }
  }

  return order
    .map((k) => map.get(k)!)
    .sort((a, b) => Number(b.detected) - Number(a.detected));
}

type SkillTreeNode =
  | { kind: 'dir'; name: string; fullPath: string; children: SkillTreeNode[] }
  | { kind: 'file'; name: string; fullPath: string };

function buildSkillFileTree(files: Array<{ path: string; content: string }>): SkillTreeNode {
  const root: Extract<SkillTreeNode, { kind: 'dir' }> = {
    kind: 'dir',
    name: 'prismgate',
    fullPath: 'prismgate',
    children: [],
  };

  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean);
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      if (isLast) {
        current.children.push({ kind: 'file', name: part, fullPath: file.path });
      } else {
        const dirPath = `${current.fullPath}/${part}`;
        let sub = current.children.find(
          (node): node is Extract<SkillTreeNode, { kind: 'dir' }> => node.kind === 'dir' && node.name === part,
        );
        if (!sub) {
          sub = { kind: 'dir', name: part, fullPath: dirPath, children: [] };
          current.children.push(sub);
        }
        current = sub;
      }
    }
  }

  const sortNodes = (nodes: SkillTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.kind === 'dir') sortNodes(node.children);
    }
  };
  sortNodes(root.children);
  return root;
}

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

function AgentLogo({ id, label }: { id: string; label: string }) {
  const src = AGENT_ICON_DATA_URIS[id];
  if (src) {
    return (
      <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-edge bg-raised/80 overflow-hidden">
        <img src={src} alt="" className="size-4 object-contain" />
      </span>
    );
  }
  return (
    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-edge bg-raised/80 text-[11px] font-semibold text-soft">
      {label.slice(0, 1).toUpperCase()}
    </span>
  );
}

function ToggleSwitch({
  checked,
  disabled,
  label,
  title,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  title?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onToggle}
      className={
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors duration-150 focus:outline-none ' +
        (disabled
          ? 'cursor-not-allowed opacity-45 border-edge bg-raised'
          : checked
            ? 'cursor-pointer border-accent/60 bg-accent'
            : 'cursor-pointer border-edge-strong bg-raised hover:border-accent/40')
      }
    >
      <span
        className={
          'inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform duration-150 ' +
          (checked ? 'translate-x-5' : 'translate-x-1')
        }
      />
    </button>
  );
}

export function McpPage({
  apiPort,
  mcpInfo,
  loading,
  onRefresh,
  onCopy,
  onOpenConfig,
  onEnableMcp,
  onLinkSkill,
  onUnlinkSkill,
  onLinkAllDetectedSkills,
  onSyncAllDetectedMcp,
  onSyncMcp,
  onRemoveMcp,
  onRotateAgentKey,
  onOpenSkillFolder,
}: McpPageProps) {
  const skill = mcpInfo?.skill;
  const agents = Array.isArray(skill?.agents) ? skill.agents : [];
  const hasSkillPanel = Boolean(skill);

  const [modeTab, setModeTab] = useState<ModeTabKey>('skill');
  const [filter, setFilter] = useState<AgentFilterKey>('detected');
  const [selectedSkillFile, setSelectedSkillFile] = useState<string>('SKILL.md');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  const enabled = mcpInfo ? mcpInfo.enabled !== false : false;
  const resolvedPort = resolveMcpPort(apiPort, mcpInfo);
  const portReady = resolvedPort > 0;
  const baseUrl = portReady ? `http://127.0.0.1:${resolvedPort}` : '';
  const nodePath = mcpInfo?.nodePath || 'node';
  const entryPath = mcpInfo?.entryPath || '<prismgate-mcp-entry.mjs>';
  const tools = Array.isArray(mcpInfo?.tools) ? mcpInfo.tools : [];

  const skillGroups = useMemo(() => groupAgentsByPath(agents, 'skill'), [agents]);
  const mcpGroups = useMemo(() => groupAgentsByPath(agents, 'mcp'), [agents]);
  const activeGroups = modeTab === 'skill' ? skillGroups : mcpGroups;

  const detectedCount = useMemo(
    () => activeGroups.filter((g) => g.detected).length,
    [activeGroups],
  );
  const linkedSkillCount = useMemo(
    () => skillGroups.filter((g) => g.primary.skill.status === 'linked').length,
    [skillGroups],
  );
  const syncedMcpCount = useMemo(
    () =>
      mcpGroups.filter(
        (g) => g.primary.mcp.status === 'synced' || g.primary.mcp.status === 'outdated',
      ).length,
    [mcpGroups],
  );
  const detectedLinkableCount = useMemo(
    () =>
      skillGroups.filter((g) => g.detected && g.primary.skill.status !== 'linked').length,
    [skillGroups],
  );
  const detectedSyncableMcpCount = useMemo(
    () =>
      mcpGroups.filter(
        (g) =>
          g.detected &&
          g.primary.mcp.status !== 'synced' &&
          g.primary.mcp.status !== 'conflict',
      ).length,
    [mcpGroups],
  );

  const effectiveFilter: AgentFilterKey =
    filter === 'detected' && detectedCount === 0 ? 'all' : filter;
  const visibleGroups = useMemo(
    () => (effectiveFilter === 'detected' ? activeGroups.filter((g) => g.detected) : activeGroups),
    [activeGroups, effectiveFilter],
  );

  const configJson = useMemo(() => {
    const serverBlock = {
      command: nodePath,
      args: [entryPath],
      env: {
        PRISMGATE_API_BASE: baseUrl || '<本机网关端口未就绪>',
        PRISMGATE_API_KEY_FILE:
          skill?.managedKeyFile || '<前往「API 接入」签发子密钥并保存至本地文件后填入路径>',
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
  }, [nodePath, entryPath, baseUrl, skill?.managedKeyFile]);

  const enabledToolCount = useMemo(
    () => tools.filter((tool) => isToolEnabled(tool.name, enabled, mcpInfo?.config)).length,
    [tools, enabled, mcpInfo?.config],
  );

  const skillFiles = useMemo(() => {
    if (Array.isArray(skill?.skillFiles) && skill.skillFiles.length > 0) return skill.skillFiles;
    const list: Array<{ path: string; content: string }> = [];
    if (skill?.skillMarkdown) list.push({ path: 'SKILL.md', content: skill.skillMarkdown });
    if (skill?.scriptSource) list.push({ path: 'scripts/prismgate.mjs', content: skill.scriptSource });
    return list;
  }, [skill?.skillFiles, skill?.skillMarkdown, skill?.scriptSource]);

  const activeSkillFile =
    skillFiles.find((f) => f.path === selectedSkillFile) || skillFiles[0] || { path: 'SKILL.md', content: '' };
  const skillTree = useMemo(() => buildSkillFileTree(skillFiles), [skillFiles]);

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const renderTreeNode = (node: SkillTreeNode, depth: number): React.ReactNode => {
    if (node.kind === 'dir') {
      const collapsed = Boolean(collapsedDirs[node.fullPath]);
      return (
        <div key={node.fullPath} className="space-y-0.5">
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => toggleDir(node.fullPath)}
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
            className="w-full text-left pr-2 py-1 rounded-control font-mono text-xs text-soft hover:text-ink hover:bg-raised flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <span className="inline-block w-3 text-center text-[10px] text-muted">{collapsed ? '▸' : '▾'}</span>
            <span className="text-[11px] opacity-85">{collapsed ? '📁' : '📂'}</span>
            <span className="truncate">{node.name}</span>
          </button>
          {!collapsed && node.children.map((child) => renderTreeNode(child, depth + 1))}
        </div>
      );
    }
    const selected = node.fullPath === activeSkillFile.path;
    return (
      <button
        key={node.fullPath}
        type="button"
        onClick={() => setSelectedSkillFile(node.fullPath)}
        style={{ paddingLeft: `${depth * 14 + 22}px` }}
        className={
          'w-full text-left pr-2.5 py-1.5 rounded-control font-mono text-xs flex items-center gap-1.5 transition-colors cursor-pointer ' +
          (selected
            ? 'bg-accent/15 text-accent-bright border border-accent/35'
            : 'text-soft hover:text-ink hover:bg-raised border border-transparent')
        }
      >
        <span className="text-[11px] opacity-80">📄</span>
        <span className="truncate">{node.name}</span>
      </button>
    );
  };

  return (
    <div className="pad min-w-0 flex flex-col gap-4">
      {/* 1. 极简页头 */}
      <div className="flex flex-wrap items-start sm:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-base font-semibold text-ink">MCP &amp; Skills</h2>
            {loading && !mcpInfo ? (
              <Badge value="检测中" tone="warn" />
            ) : (
              <Badge value={enabled ? '已启用' : '已停用'} tone={enabled ? 'success' : 'neutral'} />
            )}
            {!portReady && <Badge value="端口未就绪" tone="danger" />}
            {portReady && (
              <button
                type="button"
                onClick={() => onCopy(baseUrl, '网关地址已复制')}
                title="点击复制本机网关地址"
                className="inline-flex items-center h-5 px-2 rounded-full border border-edge bg-raised/70 font-mono text-[11px] text-soft hover:text-ink hover:border-edge-strong transition-colors cursor-pointer"
              >
                {baseUrl}
              </button>
            )}
          </div>
          <p className="m-0 text-xs text-soft">
            拨开开关即可将 PrismGate 接入常用 AI Agent：Skill 以符号链接同步、MCP 自动写入配置，专用子密钥已自动就绪。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {mcpInfo?.enabled === false && onEnableMcp && (
            <Button size="sm" variant="primary" disabled={loading} onClick={onEnableMcp}>
              一键启用服务
            </Button>
          )}
          {skill?.library?.root && onOpenSkillFolder && (
            <Button size="sm" variant="ghost" onClick={() => onOpenSkillFolder(skill.library!.root)}>
              打开托管库
            </Button>
          )}
          {onOpenConfig && (
            <Button size="sm" onClick={onOpenConfig}>
              工具权限 ⚙
            </Button>
          )}
          <Button size="sm" loading={loading} onClick={onRefresh}>
            刷新
          </Button>
        </div>
      </div>

      {!portReady && (
        <Notice className="my-0 !border-critical/35 !bg-critical/10 !text-critical">
          <span>本机网关 API 端口未就绪，已暂停开关接入与复制配置；请先确认服务监听正常后点击刷新。</span>
        </Notice>
      )}

      {/* 2. 主舞台：Skill / MCP 双 Tab + 自动发现与共用路径合并 */}
      {hasSkillPanel ? (
        <>
          <Panel className="mb-0 min-w-0 space-y-3.5">
            {/* 顶栏：Skill / MCP 模式切换 + 本机专用子密钥状态 */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 pb-2.5 border-b border-edge">
              <div
                className="inline-flex items-center gap-1 p-0.5 rounded-full border border-edge bg-raised/70"
                role="tablist"
                aria-label="接入方式切换"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={modeTab === 'skill'}
                  onClick={() => setModeTab('skill')}
                  className={
                    'h-7 px-3.5 rounded-full text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer ' +
                    (modeTab === 'skill'
                      ? 'bg-accent/20 text-accent-bright border border-accent/40'
                      : 'text-soft hover:text-ink border border-transparent')
                  }
                >
                  <span>Skills（符号链接）</span>
                  {linkedSkillCount > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-accent/20 text-[10px] font-mono">
                      {linkedSkillCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={modeTab === 'mcp'}
                  onClick={() => setModeTab('mcp')}
                  className={
                    'h-7 px-3.5 rounded-full text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer ' +
                    (modeTab === 'mcp'
                      ? 'bg-accent/20 text-accent-bright border border-accent/40'
                      : 'text-soft hover:text-ink border border-transparent')
                  }
                >
                  <span>MCP（自动配置）</span>
                  {syncedMcpCount > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full bg-accent/20 text-[10px] font-mono">
                      {syncedMcpCount}
                    </span>
                  )}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted">本机专用子密钥</span>
                <Badge
                  value={skill?.managedKeyReady ? '已自动就绪' : '待生成'}
                  tone={skill?.managedKeyReady ? 'success' : 'neutral'}
                />
                {onRotateAgentKey && (
                  <Button size="sm" variant="ghost" disabled={loading} onClick={onRotateAgentKey}>
                    重新生成密钥
                  </Button>
                )}
              </div>
            </div>

            {/* 次栏：已安装 / 全部筛选 + 当前模式的一键接入 */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div
                  className="inline-flex items-center gap-1 p-0.5 rounded-full border border-edge bg-raised/50"
                  role="tablist"
                  aria-label="Agent 筛选"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveFilter === 'detected'}
                    onClick={() => setFilter('detected')}
                    className={
                      'h-6 px-2.5 rounded-full text-[11.5px] font-medium transition-colors cursor-pointer ' +
                      (effectiveFilter === 'detected'
                        ? 'bg-raised text-ink border border-edge-strong'
                        : 'text-muted hover:text-ink border border-transparent')
                    }
                  >
                    本机已发现 ({detectedCount})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveFilter === 'all'}
                    onClick={() => setFilter('all')}
                    className={
                      'h-6 px-2.5 rounded-full text-[11.5px] font-medium transition-colors cursor-pointer ' +
                      (effectiveFilter === 'all'
                        ? 'bg-raised text-ink border border-edge-strong'
                        : 'text-muted hover:text-ink border border-transparent')
                    }
                  >
                    全部 ({activeGroups.length})
                  </button>
                </div>

                <span className="text-[11.5px] text-muted">
                  {modeTab === 'skill'
                    ? '共用同一 Skill 目录的 Agent 已自动合并，一处链接同步生效'
                    : '共用同一 MCP 配置文件的 Agent 已自动合并，增量写入不覆盖原有配置'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {modeTab === 'skill' && onLinkAllDetectedSkills && detectedLinkableCount > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={loading || !portReady}
                    onClick={onLinkAllDetectedSkills}
                  >
                    一键接入全部 Skill ({detectedLinkableCount})
                  </Button>
                )}
                {modeTab === 'mcp' && onSyncAllDetectedMcp && detectedSyncableMcpCount > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={loading || !portReady}
                    onClick={onSyncAllDetectedMcp}
                  >
                    一键接入全部 MCP ({detectedSyncableMcpCount})
                  </Button>
                )}
              </div>
            </div>

            {/* Agent 列表（按当前模式共用路径去重合并） */}
            {visibleGroups.length === 0 ? (
              <EmptyState
                compact
                loading={loading}
                title={loading ? '正在扫描本机已安装的 Agent…' : '暂未检测到支持该方式的本机 Agent'}
                description={loading ? undefined : '点击「全部」查看全部支持的 Agent 列表。'}
              />
            ) : (
              <div className="rounded-control border border-edge bg-raised/25 overflow-hidden divide-y divide-edge">
                {visibleGroups.map((group) => {
                  const agent = group.primary;
                  const isShared = group.members.length > 1;
                  const combinedLabel = group.members.map((m) => m.label).join(' · ');

                  if (modeTab === 'skill') {
                    const checked = agent.skill.status === 'linked';
                    const needsRepair =
                      agent.skill.status === 'copied' || agent.skill.status === 'drifted';
                    return (
                      <div
                        key={group.key}
                        className="px-4 py-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0 flex-1 flex items-center gap-2.5">
                          <div className="flex items-center -space-x-1.5 shrink-0">
                            {group.members.map((m) => (
                              <span key={m.id} title={m.label}>
                                <AgentLogo id={m.id} label={m.label} />
                              </span>
                            ))}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-medium text-ink">{combinedLabel}</span>
                              {group.detected && (
                                <span
                                  className="inline-block size-1.5 rounded-full bg-emerald-400"
                                  title="已自动发现本机安装目录"
                                />
                              )}
                              {isShared && <Tag>共用目录</Tag>}
                              {needsRepair && <Badge value="副本可转链接" tone="warn" />}
                            </div>
                            <p
                              className="m-0 mt-0.5 font-mono text-[11px] text-muted truncate"
                              title={group.path}
                            >
                              {group.path}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {checked && onOpenSkillFolder && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => onOpenSkillFolder(group.path)}
                            >
                              打开目录
                            </Button>
                          )}
                          <ToggleSwitch
                            checked={checked}
                            disabled={loading || (!checked && !portReady)}
                            label={`${combinedLabel} Skill 符号链接`}
                            title={
                              checked
                                ? '点击取消 Skill 符号链接'
                                : needsRepair
                                  ? '点击切换为指向托管库的符号链接'
                                  : '点击创建 Skill 符号链接'
                            }
                            onToggle={() => {
                              if (checked) onUnlinkSkill?.(agent.id);
                              else onLinkSkill?.(agent.id);
                            }}
                          />
                        </div>
                      </div>
                    );
                  }

                  // MCP 模式行
                  const checked =
                    agent.mcp.status === 'synced' || agent.mcp.status === 'outdated';
                  const needsUpdate = agent.mcp.status === 'outdated';
                  const conflict = agent.mcp.status === 'conflict';
                  return (
                    <div
                      key={group.key}
                      className="px-4 py-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1 flex items-center gap-2.5">
                        <div className="flex items-center -space-x-1.5 shrink-0">
                          {group.members.map((m) => (
                            <span key={m.id} title={m.label}>
                              <AgentLogo id={m.id} label={m.label} />
                            </span>
                          ))}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-ink">{combinedLabel}</span>
                            {group.detected && (
                              <span
                                className="inline-block size-1.5 rounded-full bg-emerald-400"
                                title="已自动发现本机安装目录"
                              />
                            )}
                            {isShared && <Tag>共用配置</Tag>}
                            {needsUpdate && <Badge value="MCP 有更新" tone="warn" />}
                            {conflict && <Badge value="手动配置" tone="danger" />}
                          </div>
                          <p
                            className="m-0 mt-0.5 font-mono text-[11px] text-muted truncate"
                            title={group.path}
                          >
                            {group.path}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {needsUpdate && onSyncMcp && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={loading || !portReady}
                            onClick={() => onSyncMcp(agent.id)}
                          >
                            更新
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => onCopy(group.path, '配置文件路径已复制')}
                        >
                          复制路径
                        </Button>
                        {!conflict ? (
                          <ToggleSwitch
                            checked={checked}
                            disabled={loading || (!checked && !portReady)}
                            label={`${combinedLabel} MCP 配置`}
                            title={
                              checked
                                ? '点击从配置文件移除 PrismGate MCP'
                                : '点击写入 PrismGate MCP 配置'
                            }
                            onToggle={() => {
                              if (checked) onRemoveMcp?.(agent.id);
                              else onSyncMcp?.(agent.id);
                            }}
                          />
                        ) : (
                          <span
                            className="text-xs text-critical"
                            title="配置文件已有手动 prismgate 节点，避免覆盖"
                          >
                            存在手动配置
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* 当前模式对应的托管库文件预览 */}
            {modeTab === 'skill' ? (
              <div className="grid grid-cols-1 md:grid-cols-12 rounded-panel border border-edge bg-base overflow-hidden min-w-0">
                <div className="md:col-span-4 lg:col-span-3 border-b md:border-b-0 md:border-r border-edge bg-raised/45 p-2 space-y-0.5">
                  {renderTreeNode(skillTree, 0)}
                </div>

                <div className="md:col-span-8 lg:col-span-9 min-w-0 flex flex-col">
                  <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-edge bg-raised/60">
                    <span className="text-[11px] font-mono text-muted">
                      prismgate/{activeSkillFile.path}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!activeSkillFile.content}
                      onClick={() =>
                        activeSkillFile.content &&
                        onCopy(activeSkillFile.content, `${activeSkillFile.path} 已复制`)
                      }
                    >
                      复制
                    </Button>
                  </div>
                  <pre className="m-0 p-3 max-h-[300px] overflow-auto font-mono text-[11.5px] leading-relaxed text-ink">
                    <code>{activeSkillFile.content || '正在生成文件内容…'}</code>
                  </pre>
                </div>
              </div>
            ) : (
              <div className="rounded-panel border border-edge bg-base overflow-hidden min-w-0">
                <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-edge bg-raised/60">
                  <span className="text-[11px] font-mono text-muted">
                    mcp/prismgate.json · 标准 MCP stdio 配置
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!portReady}
                    onClick={() => portReady && onCopy(configJson, 'MCP 配置 JSON 已复制')}
                  >
                    复制
                  </Button>
                </div>
                <pre className="m-0 p-3 max-h-[300px] overflow-auto font-mono text-[11.5px] leading-relaxed text-ink">
                  <code>{configJson}</code>
                </pre>
              </div>
            )}
          </Panel>
        </>
      ) : (
        /* 向后兼容：无 skill 数据时直接展示标准 MCP JSON 与工具清单 */
        <Panel className="mb-0 min-w-0 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-ink">标准 MCP stdio 配置</span>
            <Button
              size="sm"
              variant="primary"
              disabled={!portReady}
              onClick={() => portReady && onCopy(configJson, '配置 JSON 已复制')}
            >
              复制配置 JSON
            </Button>
          </div>
          <div className="rounded-panel border border-edge bg-base overflow-hidden min-w-0">
            <pre className="m-0 p-3 overflow-x-auto font-mono text-[11.5px] leading-relaxed text-ink">
              <code>{configJson}</code>
            </pre>
          </div>
        </Panel>
      )}

      {/* 3. 已暴露多模态能力 */}
      <Panel className="mb-0 min-w-0 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-ink">已暴露多模态能力</span>
            <Tag accent>
              {enabledToolCount} / {tools.length} 工具可用
            </Tag>
          </div>
          {onOpenConfig && (
            <Button size="sm" variant="ghost" onClick={onOpenConfig}>
              调整权限
            </Button>
          )}
        </div>

        {tools.length === 0 ? (
          <EmptyState compact loading={loading} title="暂无已暴露的工具" />
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {tools.map((tool) => {
              const active = isToolEnabled(tool.name, enabled, mcpInfo?.config);
              return (
                <button
                  key={tool.name}
                  type="button"
                  onClick={() => onCopy(tool.name, `已复制工具名 ${tool.name}`)}
                  title={tool.description || tool.name}
                  className={
                    'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border font-mono text-[11.5px] transition-colors cursor-pointer ' +
                    (active
                      ? 'border-edge bg-raised/70 text-ink hover:border-accent/50'
                      : 'border-edge/60 bg-base/40 text-muted line-through opacity-60')
                  }
                >
                  <span
                    className={'inline-block size-1.5 rounded-full ' + (active ? 'bg-emerald-400' : 'bg-edge-strong')}
                  />
                  {tool.name}
                </button>
              );
            })}
          </div>
        )}
      </Panel>
    </div>
  );
}
