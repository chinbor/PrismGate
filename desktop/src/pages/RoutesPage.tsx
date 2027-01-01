import React, { useState } from 'react';
import { Button, EmptyState, Field, Panel, Row, Select, Tag } from '../components.js';

const AUTO_ALIASES = [
  'auto/text-best',
  'auto/image-best',
  'auto/video-best',
  'auto/tts-best',
  'auto/music-best',
  'auto/transcribe-best',
];

async function callGate(action: string, args: any = {}) {
  const r = await (window as any).gate.call(action, args);
  if (r.error) throw Error(r.error);
  return r.data;
}

export function useRoutesPageState() {
  const [group, setGroup] = useState('');
  const [strategy, setStrategy] = useState('priority');
  const [targets, setTargets] = useState<string[]>([]);
  const [sessionId, setSessionId] = useState('');
  return { group, setGroup, strategy, setStrategy, targets, setTargets, sessionId, setSessionId };
}

export type RoutesPageProps = {
  viewState: ReturnType<typeof useRoutesPageState>;
  groups: any[];
  options: any[];
  model: string;
  onModelChange: (v: string) => void;
  loading: boolean;
  busyKey: string;
  tr: (v: string) => string;
  work: (fn: () => Promise<void>, key?: string) => void;
  confirm: (title: string, action: string, args: any) => void;
  reload: () => Promise<any>;
  showToast: (msg: string) => void;
};

export function RoutesPage({
  viewState,
  groups,
  options,
  model,
  onModelChange,
  loading,
  busyKey,
  tr,
  work,
  confirm,
  reload,
  showToast,
}: RoutesPageProps) {
  const { group, setGroup, strategy, setStrategy, targets, setTargets, sessionId, setSessionId } = viewState;
  const [routeResult, setRouteResult] = useState<string | null>(null);

  const isEditing = groups.some((g: any) => g.name === group);
  const copyModel = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      showToast(`已复制 ${id}`);
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  };

  const moveTarget = (index: number, direction: -1 | 1) => {
    setTargets((current) => {
      const next = index + direction;
      if (next < 0 || next >= current.length) return current;
      const reordered = [...current];
      [reordered[index], reordered[next]] = [reordered[next], reordered[index]];
      return reordered;
    });
  };

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <Panel className="mb-0 min-w-0">
        <h2 className="panel-title mb-2">内置智能路由别名</h2>
        <div className="flex flex-wrap gap-2">
          {AUTO_ALIASES.map((id) => (
            <Button
              key={id}
              size="sm"
              className="font-mono"
              aria-label={`复制 ${id}`}
              onClick={() => void copyModel(id)}
            >
              {id} <span className="ml-1 font-sans text-muted">复制</span>
            </Button>
          ))}
        </div>
      </Panel>
      <section className="min-w-0">
        <h2 className="panel-title mb-2">
          已配置路由组 <span className="ml-1 font-mono tabular-nums text-muted">{groups.length}</span>
        </h2>
        <div className="card-list">
          {groups.length ? (
            groups.map((g: any) => (
              <Row
                key={g.name}
                className={
                  'flex-wrap sm:flex-nowrap' + (g.name === group ? ' bg-picked/50 border-l-2 border-l-accent' : '')
                }
              >
                <span className="fill min-w-0">
                  <span className="r wrap gap-2">
                    <b className="font-mono leading-6 text-ink wrap-anywhere">group/{g.name}</b>
                    <Tag accent>{tr(g.policy)}</Tag>
                  </span>
                  <small className="block mt-0.5 font-mono text-muted leading-4 break-all">
                    {(Array.isArray(g.targetStates) ? g.targetStates : (g.targets || []).map((id: string) => ({ id }))).map((item: any, index: number) => (
                      <span key={item.id || index} className={item.unavailable ? 'opacity-50 line-through' : undefined} title={item.reason || item.id}>
                        {index ? ' → ' : ''}
                        {item.id}
                        {item.unavailable ? '（不可用）' : ''}
                      </span>
                    ))}
                  </small>
                  {g.unavailable ? (
                    <small className="mt-0.5 block text-muted">{g.unavailableReason || '插件已卸载或未启用，重装后自动恢复'}</small>
                  ) : null}
                </span>
                <div className="r wrap max-w-full gap-2">
                  <Button
                    size="sm"
                    aria-label={`复制 group/${g.name}`}
                    onClick={() => void copyModel(`group/${g.name}`)}
                  >
                    复制
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      setGroup(g.name);
                      setTargets(g.targets);
                      setStrategy(g.policy);
                      onModelChange('group/' + g.name);
                      setRouteResult(null);
                    }}
                  >
                    编辑
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => confirm('删除路由组', 'deleteGroup', { name: g.name })}
                  >
                    删除
                  </Button>
                </div>
              </Row>
            ))
          ) : (
            <EmptyState
              compact
              title="尚未创建路由组"
              description="可在下方按能力类型组合多个候选模型，客户端通过 group/组名 自动容灾调度。"
            />
          )}
        </div>
      </section>
      <div className="grid-2">
        <Panel className="mb-0 min-w-0">
          <div className="panel-title">{isEditing ? '编辑路由组' : '新建路由组'}</div>
          <small className="block mb-3.5 leading-5">
            同组候选需为相同能力类型，客户端通过 <code>group/组名</code> 调用。
          </small>
          <Field
            label="组名"
            aria-label="组名"
            placeholder="如 video、image-fast"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          />
          <Select label="调度策略" aria-label="调度策略" value={strategy} onChange={(e) => setStrategy(e.target.value)}>
            <option value="priority">按顺序选择首个在线模型</option>
            <option value="manual">手动固定首项</option>
            <option value="session">按会话分配 · X-Session-Id</option>
          </Select>
          {targets.length > 0 && (
            <div className="mb-3.5 rounded-control border border-edge bg-base/60 overflow-hidden">
              {targets.map((id, i) => (
                <div
                  key={id}
                  className="flex flex-wrap items-center gap-2 min-h-9 px-3 py-1 border-b last:border-b-0 border-edge text-xs"
                >
                  <span className="font-mono tabular-nums text-muted w-5 shrink-0">{i + 1}.</span>
                  <span className="fill min-w-0 font-mono text-ink truncate" title={id}>
                    {id}
                  </span>
                  <div className="r wrap max-w-full gap-1">
                    {i > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setTargets([id, ...targets.filter((t) => t !== id)])}
                      >
                        置顶
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" disabled={i === 0} onClick={() => moveTarget(i, -1)}>
                      上移 ↑
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={i === targets.length - 1}
                      onClick={() => moveTarget(i, 1)}
                    >
                      下移 ↓
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="hover:text-critical hover:bg-critical/[0.08]"
                      onClick={() => setTargets(targets.filter((t) => t !== id))}
                    >
                      移除
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <Select
            label="添加候选模型"
            aria-label="添加候选"
            value=""
            onChange={(e) => setTargets([...targets, e.target.value])}
          >
            <option value="" disabled>
              选择在线模型加入候选队列…
            </option>
            {options
              .filter((x) => !targets.includes(x.id))
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {x.id} · {tr(x.category)}
                </option>
              ))}
          </Select>
          <div className="r justify-end gap-2 mt-4 pt-3 border-t border-edge">
            {targets.length > 0 && (
              <Button
                variant="ghost"
                onClick={() => {
                  setGroup('');
                  setTargets([]);
                  setStrategy('priority');
                }}
              >
                清空
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!targets.length || !group || loading}
              onClick={() =>
                work(async () => {
                  await callGate('saveGroup', {
                    name: group,
                    policy: strategy,
                    targets,
                  });
                  await reload();
                  onModelChange('group/' + group);
                  setRouteResult(null);
                  showToast('路由组已保存');
                })
              }
            >
              {isEditing ? '更新路由组' : '创建路由组'}
            </Button>
          </div>
        </Panel>
        <Panel className="mb-0 min-w-0">
          <div className="panel-title">路由预检</div>
          <small className="block mb-3.5 leading-5">
            输入 <code>插件/模型</code> 或 <code>group/组名</code>
            ，实时检查在线命中目标。
          </small>
          <Field
            label="目标模型或路由组"
            aria-label="模型或路由别名"
            placeholder="插件/模型 或 group/组名"
            value={model}
            onChange={(e) => {
              onModelChange(e.target.value);
              setRouteResult(null);
            }}
          />
          <Field
            label="会话标识（可选）"
            aria-label="预检会话"
            placeholder="X-Session-Id，留空默认 default"
            value={sessionId}
            onChange={(e) => {
              setSessionId(e.target.value);
              setRouteResult(null);
            }}
          />
          <div className="r split wrap gap-2 mt-4 pt-3 border-t border-edge">
            <small className="text-muted">仅预检在线性，不发送请求</small>
            <Button
              variant="primary"
              loading={busyKey === 'route'}
              disabled={!model || loading}
              onClick={() =>
                work(async () => {
                  const hit = await callGate('route', {
                    model,
                    session: sessionId,
                  });
                  setRouteResult(typeof hit === 'string' ? hit : null);
                }, 'route')
              }
            >
              预检路由
            </Button>
          </div>
          {typeof routeResult === 'string' && (
            <div className="code-bar mt-3 mb-0 min-w-0">
              <Tag accent>命中</Tag>
              <code className="fill">{routeResult}</code>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
