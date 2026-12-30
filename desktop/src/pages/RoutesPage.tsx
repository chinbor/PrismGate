import React, { useState } from 'react';
import { Button, Empty, Field, Group, Panel, Row, Select, Tag } from '../components.js';

async function callGate(action: string, args: any = {}) {
  const r = await (window as any).gate.call(action, args);
  if (r.error) throw Error(r.error);
  return r.data;
}

export type RoutesPageProps = {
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
  const [group, setGroup] = useState('');
  const [strategy, setStrategy] = useState('priority');
  const [targets, setTargets] = useState<string[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [routeResult, setRouteResult] = useState<string | null>(null);

  const isEditing = groups.some((g: any) => g.name === group);
  return (
    <>
      <Group>
        <span>已配置路由组</span>
        <span className="text-muted font-mono">{groups.length || 0}</span>
      </Group>
      {groups.length ? (
        groups.map((g: any) => (
          <Row key={g.name}>
            <span className="fill">
              <span className="r gap-2">
                <b className="font-mono text-ink">group/{g.name}</b>
                <Tag accent>{tr(g.policy)}</Tag>
              </span>
              <small className="font-mono text-muted">{g.targets.join(' → ')}</small>
            </span>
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
          </Row>
        ))
      ) : (
        <Empty>尚未创建路由组，可在下方按能力类型组合多个候选模型</Empty>
      )}
      <div className="pad mt-4">
        <div className="grid-2">
          <Panel>
            <div className="panel-title">{isEditing ? '编辑路由组' : '新建路由组'}</div>
            <small className="block mb-3">
              同组候选需为相同能力类型，客户端通过 <code>group/组名</code> 调用。
            </small>
            <Field
              label="组名"
              aria-label="组名"
              placeholder="如 video、image-fast"
              value={group}
              onChange={(e) => setGroup(e.target.value)}
            />
            <Select
              label="调度策略"
              aria-label="调度策略"
              value={strategy}
              onChange={(e) => setStrategy(e.target.value)}
            >
              <option value="priority">按顺序选择首个在线模型</option>
              <option value="manual">手动固定首项</option>
              <option value="session">按会话分配 · X-Session-Id</option>
            </Select>
            {targets.length > 0 && (
              <div className="mb-3 rounded-control border border-edge bg-base/60 overflow-hidden">
                {targets.map((id, i) => (
                  <div
                    key={id}
                    className="flex items-center gap-2 px-3 py-2 border-b last:border-b-0 border-edge text-xs"
                  >
                    <span className="font-mono text-muted w-4">{i + 1}.</span>
                    <span className="fill font-mono text-ink">{id}</span>
                    {i > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setTargets([id, ...targets.filter((t) => t !== id)])}
                      >
                        置顶
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setTargets(targets.filter((t) => t !== id))}
                    >
                      移除
                    </Button>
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
            <div className="r justify-end mt-2">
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
                    await callGate('saveGroup', { name: group, policy: strategy, targets });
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
          <Panel>
            <div className="panel-title">路由预检</div>
            <small className="block mb-3">
              输入 <code>插件/模型</code> 或 <code>group/组名</code>，实时检查在线命中目标。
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
            <div className="r justify-between mt-2">
              <small className="text-muted">仅预检在线性，不发送请求</small>
              <Button
                variant="primary"
                loading={busyKey === 'route'}
                disabled={!model || loading}
                onClick={() =>
                  work(async () => {
                    const hit = await callGate('route', { model, session: sessionId });
                    setRouteResult(typeof hit === 'string' ? hit : null);
                  }, 'route')
                }
              >
                预检路由
              </Button>
            </div>
            {typeof routeResult === 'string' && (
              <div className="code-bar mt-3">
                <Tag accent>命中</Tag>
                <code className="fill">{routeResult}</code>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
