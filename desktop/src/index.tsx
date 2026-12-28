import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Icon,
  Logo,
  Tag,
  Badge,
  Tabs,
  Button,
  Row,
  Panel,
  Group,
  Toolbar,
  Empty,
  Notice,
  PageHeader,
  Modal,
  NavItem,
  Field,
  Select,
  SearchBox,
} from './components.js';
declare global {
  interface Window {
    gate: {
      navigate: (fn: (page: string) => void) => () => void;
      call: (action: string, args?: unknown) => Promise<any>;
    };
  }
}
async function api(action: string, args: any = {}) {
  const r = await window.gate.call(action, args);
  if (r.error) throw Error(r.error);
  return r.data;
}
const pages = [
  ['overview', '概览', 16],
  ['plugins', '插件', 0],
  ['route', '路由策略', 4],
  ['tasks', '任务与作品', 2],
  ['usage', '用量统计', 14],
  ['keys', 'API 接入', 15],
  ['settings', '设置', 3],
] as const;
const nav = pages.map((x) => x[1]);
const glyph = pages.map((x) => x[2]);
const labels: Record<string, string> = {
  text: '对话',
  video: '视频',
  image: '图像',
  speech: '语音',
  audio: '音频',
  music: '音乐',
  web: 'Web',
  build: 'Build',
  queued: '排队中',
  running: '进行中',
  processing: '执行中',
  failed: '失败',
  succeeded: '已完成',
  cancelled: '已取消',
  ok: '正常',
  warn: '注意',
  err: '异常',
  missing: '未登录',
  disabled: '已停用',
  active: '可用',
  unknown: '未知',
  pending: '等待浏览器登录',
  success: '已登录',
  priority: '优先在线',
  manual: '固定首项',
  session: '会话粘性',
};
const tr = (v: string) => labels[v] || v || '未知';

function accountBadgeTone(acc?: any) {
  if (!acc) return { text: '检测中', good: false };
  return {
    text: acc.summary || '未知',
    good: acc.state === 'ok',
  };
}

function App() {
  const [cat, setCat] = useState<any>({
      products: [],
      installed: [],
      settings: { refresh: 10, start: 1 },
      community: [],
      topic: [],
    }),
    [page, P] = useState(1),
    [services, S] = useState<any[]>([]),
    [online, O] = useState(false),
    [q, Q] = useState(''),
    [product, Prod] = useState('flow'),
    [tab, T] = useState(0),
    [filter, F] = useState(false),
    [capFilter, setCapFilter] = useState(''),
    [details, D] = useState(false),
    [data, U] = useState<any>(null),
    [modal, M] = useState(''),
    [info, I] = useState<any>(null),
    [err, E] = useState(''),
    [toast, setToast] = useState(''),
    [loading, L] = useState(false),
    [src, A] = useState(0),
    [spec, V] = useState(''),
    [secretInput, setSecretInput] = useState(''),
    [model, R] = useState(''),
    [sessionId, setSessionId] = useState(''),
    [strategy, B] = useState('priority'),
    [group, G] = useState(''),
    [targets, H] = useState<string[]>([]),
    [options, J] = useState<any[]>([]),
    [testPrompt, setTestPrompt] = useState('你好，请简要介绍一下自己'),
    [testResult, setTestResult] = useState<any>(null),
    [logService, setLogService] = useState('manager'),
    [logText, setLogText] = useState(''),
    [backups, setBackups] = useState<any[]>([]),
    [seq, refresh] = useState(0);

  const products: any[] = cat.products,
    p = products.find((x) => x.id === product),
    state = (x: any) => services.find((s) => s.id === x.service);
  const ext = cat.installed.find((x: any) => x.current.id === product);
  const isHttpExt = ext?.current?.runtime?.type === 'openai-http';
  const target = isHttpExt ? ext.current : p || products.find((x) => x.id === ext?.current.adapter);
  const logo = (x: any, boxed = true) => {
    if (x?.id) return <Logo id={x.id} boxed={boxed} />;
    return (
      <span className="logo-box text-accent-bright">
        <Icon i={0} size={18} />
      </span>
    );
  };
  const title = details ? ext?.current.name || p?.name : nav[page];
  const runningCount = services.filter((x) => products.some((pr) => pr.service === x.id) && x.running).length;
  const totalReadyAccounts = services.reduce((acc, s) => acc + Number(s.account?.ready || 0), 0);
  const totalAccounts = services.reduce((acc, s) => acc + Number(s.account?.total || 0), 0);
  const warnProductsCount = products.filter((x) => {
    const s = state(x);
    return !s?.running || ['warn', 'missing'].includes(s?.account?.state);
  }).length;
  const match = (s: string) => s.toLowerCase().includes(q.trim().toLowerCase());

  const showToast = (msg: string) => {
    setToast(msg);
  };
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const copyText = (text: string, label = '已复制到剪贴板') => {
    navigator.clipboard?.writeText(text).then(
      () => showToast(label),
      () => showToast('复制失败，请手动选中复制'),
    );
  };

  const setPage = (n: number, id = 'flow', detail = false) => {
    P(n);
    Prod(id);
    D(detail);
    T(0);
    Q('');
    F(false);
    setCapFilter('');
    U(null);
    M('');
    E('');
    refresh((x) => x + 1);
  };
  useEffect(
    () =>
      window.gate.navigate((id) => {
        if (id === 'tasks') setPage(3);
        else if (products.some((item) => item.id === id)) setPage(1, id, true);
      }),
    [products],
  );
  const reload = async () => {
    const c = await api('catalog');
    setCat(c);
    return c;
  };
  useEffect(() => {
    reload()
      .then((c) => setPage(c.settings.start))
      .catch((e) => E(e.message));
  }, []);
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const s = await api('status');
        if (live) {
          O(true);
          S(s);
        }
      } catch {
        if (live) {
          O(false);
          S([]);
        }
      }
    };
    poll();
    const t = setInterval(poll, cat.settings.refresh * 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [cat.settings.refresh, seq]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') M('');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        M('快速前往');
        Q('');
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  useEffect(() => {
    if (modal !== '登录进度' || !info?.sid || info.status !== 'pending' || loading || err) return;
    const timer = setTimeout(() => mutate('poll', { product: target.id, sid: info.sid }), 3000);
    return () => clearTimeout(timer);
  }, [modal, info, loading, err, target?.id]);
  const mode = details ? ['accounts', 'models', 'package'][tab] : pages[page][0];
  useEffect(() => {
    let live = true;
    U(null);
    E('');
    if (mode === 'route') {
      api('options')
        .then((x) => {
          if (live) J(x);
        })
        .catch((e) => {
          if (live) E(e.message);
        });
      return () => {
        live = false;
      };
    }
    if (mode === 'settings') {
      Promise.all([
        api('logs', { service: logService }).catch(() => ({ text: '' })),
        api('backups').catch(() => ({ backups: [] })),
      ]).then(([lg, bk]) => {
        if (!live) return;
        setLogText(lg?.text || '');
        setBackups(Array.isArray(bk?.backups) ? bk.backups : []);
      });
      return () => {
        live = false;
      };
    }
    if (
      !target ||
      !['accounts', 'models', 'tasks', 'usage', 'keys', 'overview'].includes(mode) ||
      (ext && !ext.enabled)
    )
      return;
    const load = () =>
      api(mode === 'overview' ? 'tasks' : mode, { product: target.id })
        .then((x) => {
          if (live) {
            U(x);
            E('');
          }
        })
        .catch((e) => {
          if (live) E(e.message);
        });
    load();
    const timer = ['overview', 'tasks'].includes(mode) ? setInterval(load, 10000) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [mode, product, seq, ext?.enabled, target?.id, logService]);
  async function work(fn: () => Promise<void>) {
    if (loading) return;
    L(true);
    E('');
    try {
      await fn();
    } catch (e) {
      E((e as Error).message);
    } finally {
      L(false);
    }
  }
  function confirm(title: string, action: string, args: any) {
    I({ action, args });
    M(title);
  }
  const toastMap: Record<string, string> = {
    issueKey: '子密钥已创建并复制到剪贴板',
    revoke: '客户端授权已撤销',
    alias: '账号备注已保存',
    install: '插件已安装',
    uninstall: '插件已卸载',
    rollback: '插件已回滚',
    toggle: '插件状态已更新',
    power: '服务指令已发送',
    powerAll: '批量服务指令已发送',
    sync: '账号同步已完成',
    submitCode: 'Colab 账号授权成功',
    toggleAccount: '账号状态已更新',
    removeAccount: '账号已移除',
    cancel: '已请求停止本地任务',
    deleteGroup: '路由组已删除',
    settings: '偏好设置已保存',
    createBackup: '已创建安全配置备份',
  };
  function mutate(action: string, args: any = {}) {
    work(async () => {
      if (action === 'sync' && args.product === 'flowmusic')
        showToast('如果页面显示「登录」，请点击一次，PrismGate 会自动检查同步结果。');
      const d = await api(action, args);
      await reload();
      M('');
      if (action === 'install' || action === 'uninstall') setPage(1);
      else refresh((x) => x + 1);
      if ((action === 'login' || action === 'poll') && !isHttpExt) {
        setSecretInput('');
        I({ ...d, id: args.id, sid: d.status === 'pending' ? d.sid || args.sid : undefined });
        M('登录进度');
      } else if (action === 'login' && isHttpExt) {
        showToast('API Key 账号已保存');
      } else if (d && toastMap[action]) {
        showToast(toastMap[action]);
      }
    });
  }
  function preview(kind: string, value = '') {
    work(async () => {
      const x = kind === 'folder' ? await api('folder') : await api('preview', { kind, spec: value });
      if (x) {
        I(x);
        M('确认安装');
      }
    });
  }
  function install(kind = 0, s = '') {
    A(kind);
    V(s);
    M('安装插件');
  }
  function login(id = '', label = '') {
    if (isHttpExt) {
      I({ id });
      V(label);
      setSecretInput('');
      M('配置 API Key 账号');
      return;
    }
    if (target.family === 'Google' && !id) {
      V('');
      M('添加 Google 账号');
    } else mutate('login', { product: target.id, id });
  }
  function openTaskDetail(id: string) {
    work(async () => {
      const detail = await api('taskDetail', { id });
      I(detail);
      M('任务与作品详情');
    });
  }
  function openModelTest(modelId: string) {
    I({ model: modelId });
    setTestResult(null);
    M('模型在线试运行');
  }
  const searchBar = (ph: string, showFilter = false) => (
    <Toolbar>
      <SearchBox value={q} placeholder={ph} onChange={Q} />
      <span className="fill" />
      {showFilter && (
        <>
          <Button
            size="sm"
            disabled={!online || loading}
            onClick={() => confirm('启动所有未运行的内置产品网关', 'powerAll', { op: 'start' })}
          >
            全部启动
          </Button>
          <Button
            size="sm"
            disabled={!online || loading}
            onClick={() => confirm('停止所有运行中的产品网关（可能中断进行中任务）', 'powerAll', { op: 'stop' })}
          >
            全部停止
          </Button>
          <Button variant={filter ? 'primary' : 'default'} onClick={() => F(!filter)}>
            <Icon i={8} size={14} />
            {filter ? '显示全部' : '待处理'}
          </Button>
        </>
      )}
    </Toolbar>
  );
  const statGrid = (stats: [string, any, string][]) => (
    <div className="stats">
      {stats.map(([k, v, sub]) => (
        <div className="stat-card" key={k}>
          <small>{k}</small>
          <b>{v ?? '—'}</b>
          <span className="text-[11px] text-muted">{sub}</span>
        </div>
      ))}
    </div>
  );
  function matchesCapability(caps: string[]) {
    if (!capFilter) return true;
    if (capFilter === 'audio') return caps.includes('audio') || caps.includes('speech');
    return caps.includes(capFilter);
  }
  function matchesProduct(x: any) {
    const s = state(x);
    const accNeedAttention = ['warn', 'missing'].includes(s?.account?.state);
    return (
      match(x.name + x.id + (x.family || '') + x.capabilities.map(tr).join('')) &&
      matchesCapability(x.capabilities || []) &&
      (!filter || !s?.running || accNeedAttention || ['warn', 'err'].includes(s.state))
    );
  }
  function renderProduct(x: any) {
    const s = state(x),
      ok = Boolean(s?.running && !['warn', 'err'].includes(s.state));
    const acc = accountBadgeTone(s?.account);
    if (!matchesProduct(x)) return null;
    return (
      <Row key={x.id} onClick={() => setPage(1, x.id, true)}>
        {logo(x)}
        <b className="name">{x.name}</b>
        <span className="fill r wrap gap-1.5">
          {x.capabilities.map((c: string) => (
            <Tag key={c}>{tr(c)}</Tag>
          ))}
        </span>
        {s && <Badge good={acc.good} value={acc.text} />}
        <Badge
          good={ok}
          value={!s ? '未连接' : s.pending ? '处理中' : !s.running ? '未运行' : ok ? '运行中' : '需处理'}
        />
        <span className="text-muted">
          <Icon i={7} size={14} />
        </span>
      </Row>
    );
  }
  const extensions = cat.installed.filter(
    (x: any) =>
      !filter &&
      match(x.current.name + x.current.packageName + (x.current.family || '')) &&
      matchesCapability(x.current.capabilities || []),
  );
  const families = Array.from(
    new Set([
      ...products.map((x) => x.family || '其他'),
      ...extensions.map((x: any) => x.current.family || '扩展平台'),
    ]),
  );
  const capFilters = [
    ['', '全部能力'],
    ['text', '对话'],
    ['image', '图像'],
    ['video', '视频'],
    ['music', '音乐'],
    ['audio', '音频 / 语音'],
  ] as const;
  const productSections = (
    <>
      {page === 1 && !details && (
        <div className="toolbar pt-0">
          {capFilters.map(([code, label]) => (
            <Button
              key={code || 'all'}
              size="sm"
              variant={capFilter === code ? 'primary' : 'default'}
              onClick={() => setCapFilter(code)}
            >
              {label}
            </Button>
          ))}
        </div>
      )}
      {families.map((f) => {
        const builtinRows = products
          .filter((x) => (x.family || '其他') === f)
          .map(renderProduct)
          .filter(Boolean);
        const extRows = extensions
          .filter((x: any) => (x.current.family || '扩展平台') === f)
          .map(({ current: c, enabled }: any) => {
            const s = state(c);
            const acc = s?.account ? accountBadgeTone(s.account) : null;
            return (
              <Row key={c.id} onClick={() => setPage(1, c.id, true)}>
                {logo(products.find((x) => x.id === c.adapter))}
                <span className="fill font-medium text-ink">
                  {c.name} · {c.version}
                  {c.runtime?.type === 'openai-http' && (
                    <span className="ml-2">
                      <Tag accent>外部 HTTP 运行时</Tag>
                    </span>
                  )}
                </span>
                <span className="r wrap gap-1">
                  {(c.capabilities || []).map((cap: string) => (
                    <Tag key={cap}>{tr(cap)}</Tag>
                  ))}
                </span>
                {acc && <Badge good={acc.good} value={acc.text} />}
                <Badge value={enabled ? '已启用' : '已停用'} good={enabled} />
                <span className="text-muted">
                  <Icon i={7} size={14} />
                </span>
              </Row>
            );
          });
        const totalRows = builtinRows.length + extRows.length;
        return totalRows ? (
          <section key={f}>
            <Group>
              <span>{f}</span>
              <span className="text-muted font-mono">{totalRows}</span>
            </Group>
            {builtinRows}
            {extRows}
          </section>
        ) : null;
      })}
      {!extensions.length && !products.some(matchesProduct) && (
        <Empty>{filter ? '没有需要处理的插件' : '没有匹配的插件'}</Empty>
      )}
    </>
  );
  const list = (
    <>
      {searchBar('搜索插件', page === 1 && !details)}
      {productSections}
    </>
  );
  const rows = Array.isArray(data) ? data : [];
  const jobs = rows
    .filter((x) => match((x.model || '') + ' ' + x.id + ' ' + tr(x.status)))
    .slice(0, page === 0 ? 5 : 50)
    .map((x) => (
      <Row key={x.id} onClick={() => openTaskDetail(x.id)}>
        <span className="logo-box text-soft">
          <Icon i={2} size={16} />
        </span>
        <span className="fill">
          <b className="font-medium text-ink">{x.model || tr(x.kind)}</b>
          <br />
          <small className="font-mono text-muted">{x.id}</small>
          {x.uncertain && (
            <div role="status" className="text-amber-400">
              结果待确认，不要重新提交
            </div>
          )}
        </span>
        {x.archived && <Tag>历史只读</Tag>}
        <Badge value={tr(x.status)} good={x.status === 'succeeded'} />
        {!x.uncertain && !x.archived && ['running', 'queued', 'processing'].includes(x.status) && (
          <Button
            size="sm"
            variant="danger"
            onClick={(e) => {
              e.stopPropagation();
              confirm('停止本地任务，上游可能仍在执行', 'cancel', { id: x.id });
            }}
          >
            取消
          </Button>
        )}
      </Row>
    ));
  const pack = ext?.current || p;
  const catalog = tab === 1 ? cat.community : cat.topic;
  const visibleModels =
    mode === 'models'
      ? rows.filter(
          (x) =>
            match(x.id) &&
            (!ext ||
              isHttpExt ||
              pack.capabilities.includes(
                target.id === 'grok'
                  ? x.id.split('/')[0].toLowerCase()
                  : x.category === 'audio'
                    ? 'speech'
                    : x.category,
              )),
        )
      : [];
  const endpointUrl = cat.apiPort ? 'http://127.0.0.1:' + cat.apiPort + '/v1' : '';
  function body() {
    if (!target) return null;
    if (ext && !ext.enabled && mode !== 'package') return <Empty>扩展已停用，请在插件包中启用。</Empty>;
    switch (mode) {
      case 'overview':
        return (
          <>
            <div className="pad">
              {statGrid([
                ['运行中', online ? runningCount : '—', online ? `共 ${products.length} 个内置产品` : '等待后台连接'],
                [
                  '可用账号',
                  online ? `${totalReadyAccounts}/${totalAccounts}` : '—',
                  warnProductsCount ? `${warnProductsCount} 个插件待处理` : '全部插件状态正常',
                ],
                ['最近任务', data?.length ?? '—', '点击任意任务可查看作品与详情'],
              ])}
              <Panel>
                <div className="r split wrap">
                  <div>
                    <div className="panel-title">本机统一网关</div>
                    <small>OpenAI 兼容接口 · 仅监听 127.0.0.1 · 子密钥鉴权</small>
                  </div>
                  <div className="r">
                    <Button size="sm" onClick={() => setPage(5)}>
                      管理子密钥
                    </Button>
                    <Button size="sm" onClick={() => setPage(2)}>
                      路由策略
                    </Button>
                  </div>
                </div>
                <div className="code-bar">
                  <code className="fill">{endpointUrl || '接口未启动，请检查端口占用'}</code>
                  {endpointUrl && (
                    <Button size="sm" variant="ghost" onClick={() => copyText(endpointUrl, '接口地址已复制')}>
                      复制
                    </Button>
                  )}
                </div>
              </Panel>
            </div>
            <Group>最近任务</Group>
            {jobs.length ? jobs : <Empty>暂无近期任务记录</Empty>}
          </>
        );
      case 'plugins':
        return (
          <>
            <Tabs
              items={['已安装', '插件市场', 'GitHub 发现']}
              index={tab}
              on={(n) => {
                T(n);
                Q('');
              }}
            />
            {tab === 0 ? (
              list
            ) : (
              <>
                {tab === 1 && (
                  <div className="pad">
                    <div
                      role="button"
                      tabIndex={0}
                      className="panel r split wrap cursor-pointer hover:bg-hover transition-colors duration-150"
                      onClick={() => preview('example')}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          preview('example');
                        }
                      }}
                    >
                      <div className="r gap-3">
                        {logo(products[0])}
                        <div>
                          <div className="r gap-2">
                            <b className="text-ink">Flow 视频 · 离线示例</b>
                            <Tag accent>随包示例</Tag>
                          </div>
                          <small>演示声明式能力裁剪插件包，安装后不影响内置账号与网关</small>
                        </div>
                      </div>
                      <span className="btn sm">预览</span>
                    </div>
                  </div>
                )}
                <Toolbar>
                  <SearchBox value={q} placeholder="按来源搜索" onChange={Q} />
                  <span className="fill muted text-xs">
                    {tab === 1 ? '社区收录 · 锁定版本与提交' : 'Topic: prismgate-plugin · 未审核'}
                  </span>
                  <Button
                    disabled={loading}
                    onClick={() =>
                      work(async () => {
                        await api('discover', { kind: tab === 1 ? 'community' : 'topic' });
                        await reload();
                        showToast('目录已同步');
                      })
                    }
                  >
                    同步目录
                  </Button>
                </Toolbar>
                {catalog.length === 0 && <Empty>暂无条目，可点击「同步目录」或直接安装</Empty>}
                {catalog
                  .filter((x: any) => match(x.spec))
                  .map((x: any) => (
                    <Row key={x.spec} onClick={() => preview(x.kind, x.spec)}>
                      <span className="fill font-mono text-xs text-ink">{x.spec}</span>
                      <Tag>{x.kind}</Tag>
                      <span className="text-xs text-soft">预览</span>
                      <span className="text-muted">
                        <Icon i={7} size={14} />
                      </span>
                    </Row>
                  ))}
              </>
            )}
          </>
        );
      case 'accounts':
        return (
          <>
            <Group>
              <span>
                {target.name} · {isHttpExt ? 'API Key 账号池' : `${target.family} 账号托管`}
              </span>
              <span className="text-muted font-mono">{rows.length}</span>
            </Group>
            {rows.map((x) => (
              <Row key={x.id}>
                <span className="avatar">{String(x.alias || x.label || '?')[0].toUpperCase()}</span>
                <span className="fill">
                  <b className="font-medium text-ink">{x.alias || x.label}</b>
                  {x.alias && (
                    <>
                      <br />
                      <small>{x.label}</small>
                    </>
                  )}
                </span>
                <Badge
                  value={x.enabled === false ? '未启用' : tr(x.status)}
                  good={x.enabled !== false && ['ok', 'active', 'ready', 'valid', 'healthy'].includes(x.status)}
                />
                <Button
                  size="sm"
                  onClick={() => {
                    I({ id: x.id });
                    V(x.alias);
                    M('账号备注');
                  }}
                >
                  备注
                </Button>
                <Button size="sm" onClick={() => login(x.id, x.label)}>
                  {isHttpExt ? '更新密钥' : '重新登录'}
                </Button>
                {!isHttpExt && target.family === 'Google' ? (
                  <>
                    <Button
                      size="sm"
                      onClick={() => confirm('仅同步到当前插件', 'sync', { product: target.id, id: x.id })}
                    >
                      同步
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        confirm('仅解除当前插件关联，不影响其他 Google 产品', 'removeAccount', {
                          product: target.id,
                          id: x.id,
                        })
                      }
                    >
                      移除关联
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      onClick={() =>
                        mutate('toggleAccount', {
                          product: target.id,
                          id: x.id,
                          enabled: x.enabled === false,
                        })
                      }
                    >
                      {x.enabled === false ? '启用' : '停用'}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        confirm('从当前插件移除该账号', 'removeAccount', { product: target.id, id: x.id })
                      }
                    >
                      移除
                    </Button>
                  </>
                )}
              </Row>
            ))}
            {data && rows.length === 0 && <Empty>尚未添加账号</Empty>}
            {Array.isArray(state(target)?.guides) &&
              state(target).guides.map((g: any) => (
                <div key={g.id} className="pad">
                  <Panel>
                    <div className="text-sm font-medium text-ink">{g.title}</div>
                    <p className="mt-1 text-xs text-soft leading-relaxed">{g.description}</p>
                    <div className="r gap-2 mt-2.5 wrap">
                      {g.url && (
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={async () => {
                            try {
                              await api('openUrl', { url: g.url });
                              showToast('已在浏览器打开 Colab Notebook');
                            } catch (e: any) {
                              E(e.message);
                            }
                          }}
                        >
                          {g.urlLabel || '在网页中打开'}
                        </Button>
                      )}
                      {g.localFile && (
                        <Button
                          size="sm"
                          onClick={async () => {
                            try {
                              await api('revealFile', { path: g.localFile });
                              showToast('已在资源管理器定位文件，路径已复制');
                            } catch (e: any) {
                              E(e.message);
                            }
                          }}
                        >
                          {g.localLabel || '定位本地文件'}
                        </Button>
                      )}
                    </div>
                  </Panel>
                </div>
              ))}
            <div className="info-bar">
              {isHttpExt
                ? `外部 OpenAI 兼容运行时（${target.runtime.baseUrl}），API Key 仅保存在本机 SQLite，不回显明文。`
                : target.family === 'Google'
                  ? '同一 Google 身份可关联多个产品；新增账号默认仅关联当前插件，手动同步不会改写其他插件状态。'
                  : '每个账号使用独立浏览器会话环境，互不串号。'}
            </div>
          </>
        );
      case 'models':
        return (
          <>
            {searchBar('搜索模型')}
            {data && !visibleModels.length && <Empty>没有匹配的模型</Empty>}
            {visibleModels.map((x) => (
              <Row key={x.id}>
                {logo(target)}
                <span className="fill font-mono text-xs text-ink">{x.id}</span>
                {x.computeTier && <Tag>{x.computeTier}</Tag>}
                <Tag>{tr(x.category)}</Tag>
                {x.notebookUrl ? (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={async () => {
                      try {
                        await api('openUrl', { url: x.notebookUrl });
                        showToast('已在浏览器打开 A100 Notebook，连接后网关将自动复用');
                      } catch (e: any) {
                        E(e.message);
                      }
                    }}
                  >
                    网页打开 Notebook
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => openModelTest(x.id)}>
                    试运行
                  </Button>
                )}
                <Button
                  size="sm"
                  onClick={() => {
                    R(target.id + '/' + x.id);
                    setPage(2);
                  }}
                >
                  路由预检
                </Button>
              </Row>
            ))}
          </>
        );
      case 'package':
        return (
          <div className="pad">
            <Panel>
              <div className="r split wrap mb-2">
                <div className="r gap-2.5">
                  {logo(target)}
                  <div>
                    <div className="r gap-2">
                      <b className="text-ink text-sm">{pack.packageName}</b>
                      <Tag accent>v{pack.version}</Tag>
                    </div>
                    <small>
                      {isHttpExt ? '外部 OpenAI HTTP 运行时插件' : ext ? '声明式扩展包' : '内置核心产品插件'}
                    </small>
                  </div>
                </div>
                {!ext && (
                  <Badge
                    good={Boolean(state(p)?.running)}
                    value={!state(p) ? '未连接' : state(p)?.running ? '运行中' : '未运行'}
                  />
                )}
              </div>
              <div className="kv-grid">
                <div className="kv-item">
                  <small>安装来源</small>
                  <span className="text-xs text-ink">{pack.source || '内置产品'}</span>
                </div>
                <div className="kv-item">
                  <small>支持能力</small>
                  <div className="r wrap gap-1 mt-1">
                    {pack.capabilities.map((c: string) => (
                      <Tag key={c}>{tr(c)}</Tag>
                    ))}
                  </div>
                </div>
              </div>
              {pack.runtime?.baseUrl && (
                <>
                  <small>上游运行时地址</small>
                  <div className="code-bar">
                    <code className="fill">{pack.runtime.baseUrl}</code>
                  </div>
                </>
              )}
              <small>清单摘要（SHA-256）</small>
              <div className="code-bar">
                <code className="fill">{pack.sha256}</code>
                <Button size="sm" variant="ghost" onClick={() => copyText(pack.sha256, '摘要已复制')}>
                  复制
                </Button>
              </div>
              <div className="r wrap mt-4 pt-3 border-t border-edge">
                {ext ? (
                  <>
                    <Button onClick={() => mutate('toggle', { id: product })}>
                      {ext.enabled ? '停用' : '启用'}
                    </Button>
                    <Button
                      onClick={() =>
                        pack.kind === 'example'
                          ? preview('example')
                          : pack.kind === 'folder'
                            ? preview('folder')
                            : install(pack.kind === 'git' ? 1 : 0, pack.source)
                      }
                    >
                      重新加载
                    </Button>
                    {ext.previous && (
                      <Button
                        onClick={() => confirm('回滚到 ' + ext.previous.version, 'rollback', { id: product })}
                      >
                        回滚
                      </Button>
                    )}
                    <span className="fill" />
                    <Button
                      variant="danger"
                      onClick={() => confirm('卸载扩展并清除回滚记录', 'uninstall', { id: product })}
                    >
                      卸载
                    </Button>
                  </>
                ) : (
                  <Button
                    variant={state(p)?.running ? 'danger' : 'primary'}
                    disabled={!state(p)}
                    onClick={() =>
                      confirm(state(p)?.running ? '停止服务可能中断任务' : '启动服务', 'power', {
                        product,
                        op: state(p)?.running ? 'stop' : 'start',
                      })
                    }
                  >
                    {state(p)?.running ? '停止服务' : '启动服务'}
                  </Button>
                )}
              </div>
            </Panel>
          </div>
        );

      case 'route':
        return (
          <>
            <Group>
              <span>已配置路由组</span>
              <span className="text-muted font-mono">{cat.groups?.length || 0}</span>
            </Group>
            {cat.groups?.length ? (
              cat.groups.map((g: any) => (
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
                      G(g.name);
                      H(g.targets);
                      B(g.policy);
                      R('group/' + g.name);
                      U(null);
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
                  <div className="panel-title">
                    {cat.groups?.some((g: any) => g.name === group) ? '编辑路由组' : '新建路由组'}
                  </div>
                  <small className="block mb-3">
                    同组候选需为相同能力类型，客户端通过 <code>group/组名</code> 调用。
                  </small>
                  <Field
                    label="组名"
                    aria-label="组名"
                    placeholder="如 video、image-fast"
                    value={group}
                    onChange={(e) => G(e.target.value)}
                  />
                  <Select
                    label="调度策略"
                    aria-label="调度策略"
                    value={strategy}
                    onChange={(e) => B(e.target.value)}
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
                              onClick={() => H([id, ...targets.filter((t) => t !== id)])}
                            >
                              置顶
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => H(targets.filter((t) => t !== id))}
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
                    onChange={(e) => H([...targets, e.target.value])}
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
                          G('');
                          H([]);
                          B('priority');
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
                          await api('saveGroup', { name: group, policy: strategy, targets });
                          await reload();
                          R('group/' + group);
                          U(null);
                          showToast('路由组已保存');
                        })
                      }
                    >
                      {cat.groups?.some((g: any) => g.name === group) ? '更新路由组' : '创建路由组'}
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
                      R(e.target.value);
                      U(null);
                    }}
                  />
                  <Field
                    label="会话标识（可选）"
                    aria-label="预检会话"
                    placeholder="X-Session-Id，留空默认 default"
                    value={sessionId}
                    onChange={(e) => {
                      setSessionId(e.target.value);
                      U(null);
                    }}
                  />
                  <div className="r justify-between mt-2">
                    <small className="text-muted">仅预检在线性，不发送请求</small>
                    <Button
                      variant="primary"
                      disabled={!model || loading}
                      onClick={() => work(async () => U(await api('route', { model, session: sessionId })))}
                    >
                      预检路由
                    </Button>
                  </div>
                  {typeof data === 'string' && (
                    <div className="code-bar mt-3">
                      <Tag accent>命中</Tag>
                      <code className="fill">{data}</code>
                    </div>
                  )}
                </Panel>
              </div>
            </div>
          </>
        );
      case 'tasks':
        return (
          <>
            {searchBar('搜索模型、状态或任务 ID')}
            {jobs.length ? jobs : <Empty>暂无匹配的任务</Empty>}
          </>
        );
      case 'usage': {
        const entries = Object.entries(data?.kinds || {});
        const maxVal = Math.max(1, ...entries.map(([, v]) => Number(v)));
        return (
          <div className="pad">
            {statGrid([
              ['近 30 天任务', data?.summary?.total ?? 0, '仅统计新独立任务库'],
              ['成功', data?.summary?.succeeded ?? 0, '执行完成并落盘'],
              ['失败', data?.summary?.failed ?? 0, '含上游拒绝与超时'],
            ])}
            <Panel>
              <div className="panel-title mb-3">按能力类型分布</div>
              {entries.length ? (
                entries.map(([k, v]) => (
                  <div key={k}>
                    <div className="r split text-xs">
                      <span className="text-ink font-medium">{tr(k)}</span>
                      <span className="font-mono text-soft">{String(v)} 次</span>
                    </div>
                    <div className="bar">
                      <i style={{ width: (100 * Number(v)) / maxVal + '%' }} />
                    </div>
                  </div>
                ))
              ) : (
                <Empty>近 30 天暂无新任务用量记录</Empty>
              )}
            </Panel>
          </div>
        );
      }
      case 'keys':
        return (
          <>
            <div className="pad">
              <Panel>
                <div className="r split wrap">
                  <div>
                    <div className="panel-title">OpenAI 兼容接口</div>
                    <small>Bearer 鉴权 · 仅允许本机 127.0.0.1 访问</small>
                  </div>
                  <Button
                    variant="primary"
                    onClick={() => {
                      V('');
                      M('创建子密钥');
                    }}
                  >
                    创建子密钥
                  </Button>
                </div>
                <div className="code-bar mt-3">
                  <code className="fill">{endpointUrl || '接口未启动，请检查端口占用'}</code>
                  {endpointUrl && (
                    <Button size="sm" variant="ghost" onClick={() => copyText(endpointUrl, '接口地址已复制')}>
                      复制
                    </Button>
                  )}
                </div>
              </Panel>
            </div>
            <Group>
              <span>客户端授权</span>
              <span className="text-muted font-mono">{rows.length}</span>
            </Group>
            {data && !rows.length && <Empty>暂无客户端授权</Empty>}
            {rows.map((x) => (
              <Row key={x.id}>
                <span className="fill font-medium text-ink">{x.name}</span>
                <code className="px-2 py-0.5 rounded bg-base border border-edge">{x.prefix}</code>
                {x.revoked ? (
                  <Badge value="已撤销" good={false} />
                ) : (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() => confirm('撤销此客户端授权', 'revoke', { id: x.id })}
                  >
                    撤销
                  </Button>
                )}
              </Row>
            ))}
          </>
        );
      case 'settings':
        return (
          <div className="pad">
            <div className="grid-2">
              <Panel>
                <div className="panel-title mb-3">工作区偏好</div>
                <Select
                  label="启动默认页面"
                  aria-label="启动页面"
                  value={cat.settings.start}
                  onChange={(e) => mutate('settings', { ...cat.settings, start: +e.target.value })}
                >
                  {nav.slice(0, 2).map((n, i) => (
                    <option key={n} value={i}>
                      {n}
                    </option>
                  ))}
                </Select>
                <Select
                  label="网关状态刷新间隔"
                  aria-label="网关状态刷新间隔"
                  value={cat.settings.refresh}
                  onChange={(e) => mutate('settings', { ...cat.settings, refresh: +e.target.value })}
                >
                  {[5, 10, 30, 60].map((i) => (
                    <option key={i} value={i}>
                      {i} 秒
                    </option>
                  ))}
                </Select>
              </Panel>
              <Panel>
                <div className="r split mb-2">
                  <div>
                    <div className="panel-title">配置安全备份</div>
                    <small>仅备份非敏感配置，不含账号凭据与密钥</small>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={loading}
                    onClick={() => mutate('createBackup')}
                  >
                    创建备份
                  </Button>
                </div>
                {backups.length ? (
                  <div className="mt-2 rounded-control border border-edge bg-base/60 overflow-hidden">
                    {backups.slice(0, 5).map((b: any) => (
                      <div
                        key={b.id || b.backup_id}
                        className="flex items-center justify-between px-3 py-2 border-b last:border-b-0 border-edge text-xs"
                      >
                        <code className="text-ink">{(b.id || b.backup_id || '').slice(0, 12)}</code>
                        <small>{b.created_at || b.timestamp || '已归档'}</small>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="muted text-xs mt-2">暂无安全备份记录。</p>
                )}
              </Panel>
            </div>
            <Panel>
              <div className="r split wrap mb-3">
                <div>
                  <div className="panel-title">服务日志</div>
                  <small>自动脱敏展示近期事件与网关日志</small>
                </div>
                <div className="r">
                  <Select
                    compact
                    aria-label="选择日志来源"
                    value={logService}
                    onChange={(e) => setLogService(e.target.value)}
                  >
                    <option value="manager">管家事件</option>
                    {products.map((pr) => (
                      <option key={pr.service} value={pr.service}>
                        {pr.name}
                      </option>
                    ))}
                  </Select>
                  <Button size="sm" onClick={() => refresh((x) => x + 1)}>
                    刷新日志
                  </Button>
                </div>
              </div>
              <pre className="log-box">{logText || '暂无日志内容。'}</pre>
            </Panel>
            <Panel>
              <div className="panel-title">系统托盘与独立后台</div>
              <p className="muted">
                关闭主窗口默认隐藏到系统托盘，单击托盘图标可直接回到主窗口；右键托盘可彻底退出桌面端。独立 Node
                服务与已启动的产品网关继续在后台运行。
              </p>
            </Panel>
          </div>
        );
    }
  }
  return (
    <section className="app">
      <aside>
        <Button variant="brand" onClick={() => setPage(0)}>
          <img width="28" height="28" src="logo.svg" alt="PrismGate" />
          <span>PrismGate</span>
        </Button>
        {pages.map((_, i) => (
          <React.Fragment key={i}>
            {i === 0 && <div className="caption">工作区</div>}
            {i === 4 && (
              <>
                <div className="fill" />
                <div className="caption">管理</div>
              </>
            )}
            <NavItem active={page === i} onClick={() => setPage(i)}>
              <Icon i={glyph[i]} />
              <span>{nav[i]}</span>
              {i === 1 && <span className="count">{products.length + cat.installed.length}</span>}
            </NavItem>
          </React.Fragment>
        ))}
        <div className="local r split">
          <Badge good={online} value={online ? '网关在线' : '网关离线'} />
          {online && (
            <span className="font-mono text-[11px] text-muted">
              {runningCount}/{products.length}
            </span>
          )}
        </div>
      </aside>
      <div className="main">
        <header>
          <span className="text-muted">
            <Icon i={glyph[page]} size={15} />
          </span>
          <Button variant="ghost" size="sm" onClick={() => setPage(page)}>
            {nav[page]}
          </Button>
          {details && (
            <>
              <span className="text-muted">/</span>
              <span className="text-ink font-medium">{title}</span>
            </>
          )}
          <span className="fill" />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              Q('');
              M('快速前往');
            }}
          >
            <Icon i={6} size={14} />
            <span>快速前往</span>
            <kbd className="kbd">Ctrl K</kbd>
          </Button>
        </header>
        <div className="scroll" key={page + product + details}>
          <PageHeader>
            {details && (
              <Button variant="ghost" size="sm" onClick={() => setPage(1)}>
                ← 返回
              </Button>
            )}
            {details && target && logo(target)}
            <div className="fill">
              <div className="r gap-2">
                <h1>{mode === 'plugins' ? '产品插件' : title}</h1>
                {details && target && <Tag>{target.family}</Tag>}
                {details && target && state(target)?.account && (
                  <Badge
                    good={accountBadgeTone(state(target).account).good}
                    value={accountBadgeTone(state(target).account).text}
                  />
                )}
              </div>
            </div>
            {mode === 'plugins' && <Button onClick={() => M('选择产品')}>添加账号</Button>}
            {mode === 'plugins' && (
              <Button variant="primary" onClick={() => install()}>
                <Icon i={5} size={14} />
                安装插件
              </Button>
            )}
            {details && !ext && p && state(p) && (
              <Button
                variant={state(p)?.running ? 'default' : 'primary'}
                onClick={() =>
                  confirm(state(p)?.running ? '停止服务可能中断任务' : '启动服务', 'power', {
                    product: p.id,
                    op: state(p)?.running ? 'stop' : 'start',
                  })
                }
              >
                {state(p)?.running ? '停止服务' : '启动服务'}
              </Button>
            )}
            {mode === 'accounts' && (
              <Button variant="primary" disabled={!online || (ext && !ext.enabled)} onClick={() => login()}>
                添加账号
              </Button>
            )}
          </PageHeader>
          {details && (
            <Tabs
              items={['登录账号', '模型能力', '插件包']}
              index={tab}
              on={(i) => {
                T(i);
                Q('');
                U(null);
              }}
            />
          )}
          {!modal && err && (
            <div className="pad">
              <Notice>
                <div className="r split">
                  <span>{err}</span>
                  <Button variant="ghost" size="sm" onClick={() => refresh((x) => x + 1)}>
                    刷新
                  </Button>
                </div>
              </Notice>
            </div>
          )}
          {!data &&
          !err &&
          ['accounts', 'models', 'keys', 'usage', 'tasks'].includes(mode) &&
          (!ext || ext.enabled) ? (
            <Empty>正在读取本机数据…</Empty>
          ) : (
            body()
          )}
        </div>
        <footer>
          <span className="fill">
            {products.length} 个产品 · {cat.installed.length} 个扩展
            {online ? ` · ${runningCount} 个网关运行中 · ${totalReadyAccounts}/${totalAccounts} 可用账号` : ''}
          </span>
          <span>{loading ? '正在处理…' : 'PrismGate · 本机工作区'}</span>
        </footer>
      </div>
      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}
      {modal && (
        <Modal title={modal} close={() => M('')}>
          {modal === '创建子密钥' ? (
            <>
              <Field
                label="客户端名称"
                placeholder="如 PrismCanvas、本机 Agent"
                value={spec}
                onChange={(e) => V(e.target.value)}
              />
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  disabled={!spec.trim() || loading}
                  onClick={() => mutate('issueKey', { name: spec })}
                >
                  下一步
                </Button>
              </div>
            </>
          ) : modal === '快速前往' ? (
            <>
              <Field
                autoFocus
                value={q}
                placeholder="搜索页面和产品"
                onChange={(e) => Q(e.target.value)}
              />
              <div className="max-h-80 overflow-auto">
                {nav.map(
                  (x, i) =>
                    match(x) && (
                      <Row key={i} onClick={() => setPage(i)}>
                        <span className="text-soft">
                          <Icon i={glyph[i]} />
                        </span>
                        <span className="fill text-ink">{x}</span>
                      </Row>
                    ),
                )}
                {products.map(renderProduct)}
              </div>
            </>
          ) : modal === '选择产品' ? (
            <div className="max-h-80 overflow-auto">
              {products.map((x) => (
                <Row key={x.id} onClick={() => setPage(1, x.id, true)}>
                  {logo(x)}
                  <span className="fill font-medium text-ink">{x.name}</span>
                  <Tag>{x.family}</Tag>
                </Row>
              ))}
            </div>
          ) : modal === '安装插件' ? (
            <>
              <Tabs
                items={['npm 包', 'Git 仓库', '本地文件夹']}
                index={src}
                on={(i) => {
                  A(i);
                  V('');
                  E('');
                }}
              />
              {src !== 2 && (
                <Field
                  label={src ? 'GitHub 仓库地址' : 'npm 包名与版本'}
                  placeholder={src ? 'https://github.com/owner/repo#main' : '@scope/plugin@1.0.0'}
                  value={spec}
                  onChange={(e) => V(e.target.value)}
                />
              )}
              <Notice>
                支持内置能力裁剪包与 OpenAI 兼容 HTTP 运行时插件，只读取包声明，不执行包内脚本。
              </Notice>
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button
                  disabled={loading}
                  variant="primary"
                  onClick={() => preview(['npm', 'git', 'folder'][src], spec.trim())}
                >
                  {src === 2 ? '选择目录并预览' : '预览安装'}
                </Button>
              </div>
            </>
          ) : modal === '确认安装' ? (
            <>
              <div className="kv-grid">
                <div className="kv-item">
                  <small>包名与版本</small>
                  <span className="text-xs text-ink font-mono">
                    {info.item.packageName}@{info.item.version}
                  </span>
                </div>
                <div className="kv-item">
                  <small>适配器 / 运行时</small>
                  <span className="text-xs text-ink">
                    {info.item.runtime?.type === 'openai-http' ? 'OpenAI HTTP 独立运行时' : info.item.adapter}
                  </span>
                </div>
              </div>
              <div className="r wrap gap-1.5 mb-2">
                {info.item.capabilities.map((c: string) => (
                  <Tag key={c}>{tr(c)}</Tag>
                ))}
              </div>
              <small className="block mb-1">来源：{info.item.source}</small>
              {info.item.runtime?.baseUrl && (
                <small className="block mb-1">上游地址：{info.item.runtime.baseUrl}</small>
              )}
              <div className="code-bar">
                <code>
                  {info.item.commit || info.item.integrity || '本地快照'}
                  <br />
                  SHA-256 {info.item.sha256}
                </code>
              </div>
              <Notice>{info.before ? '替换旧版本 ' + info.before.version : '仅安装本次预览的快照'}</Notice>
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button variant="primary" onClick={() => mutate('install', { ticket: info.ticket })}>
                  确认安装
                </Button>
              </div>
            </>
          ) : modal === '账号备注' ? (
            <>
              <Field
                label="账号备注"
                aria-label="账号备注"
                maxLength={48}
                value={spec}
                onChange={(e) => V(e.target.value)}
                placeholder="仅当前插件可见，留空清除"
              />
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  onClick={() => mutate('alias', { product: target.id, id: info.id, label: spec })}
                >
                  保存备注
                </Button>
              </div>
            </>
          ) : modal === '配置 API Key 账号' ? (
            <>
              <Field
                label="账号名称"
                value={spec}
                onChange={(e) => V(e.target.value)}
                placeholder="如主账号、团队 Key"
              />
              <Field
                label="API Key"
                type="password"
                value={secretInput}
                onChange={(e) => setSecretInput(e.target.value)}
                placeholder="sk-..."
              />
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  disabled={!spec.trim() || !secretInput.trim() || loading}
                  onClick={() =>
                    mutate('login', {
                      product: target.id,
                      id: info?.id || '',
                      label: spec.trim(),
                      apiKey: secretInput.trim(),
                    })
                  }
                >
                  保存账号
                </Button>
              </div>
            </>
          ) : modal === '添加 Google 账号' ? (
            <>
              <Field
                label="Google 邮箱"
                value={spec}
                onChange={(e) => V(e.target.value)}
                placeholder="example@gmail.com"
              />
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  onClick={() => mutate('login', { product: target.id, id: spec.trim(), add: true })}
                >
                  关联并打开登录窗口
                </Button>
              </div>
            </>
          ) : modal === '登录进度' ? (
            <>
              <p className="text-ink">{info.message || tr(info.status)}</p>
              {info.url && (
                <div className="code-bar">
                  <code className="fill">{info.url}</code>
                  <Button size="sm" variant="ghost" onClick={() => copyText(info.url, '授权链接已复制')}>
                    复制
                  </Button>
                </div>
              )}
              {info.status === 'pending_code' && (
                <Field
                  label="OAuth 授权码"
                  value={secretInput}
                  onChange={(e) => setSecretInput(e.target.value)}
                  placeholder="完成浏览器授权后粘贴授权码"
                />
              )}
              <div className="dialog-footer">
                {info.sid && (
                  <Button onClick={() => mutate('poll', { product: target.id, sid: info.sid })}>
                    检查登录结果
                  </Button>
                )}
                {info.status === 'pending_code' && (
                  <Button
                    variant="primary"
                    disabled={!secretInput.trim() || loading}
                    onClick={() =>
                      mutate('submitCode', { product: target.id, id: info.id, code: secretInput.trim() })
                    }
                  >
                    提交授权码
                  </Button>
                )}
                {target.family === 'Google' && target.id !== 'colab' && (
                  <Button variant="primary" onClick={() => mutate('sync', { product: target.id, id: info.id })}>
                    已登录，同步到 {target.name}
                  </Button>
                )}
              </div>
            </>
          ) : modal === '模型在线试运行' ? (
            <>
              <div className="code-bar">
                <code className="fill">
                  {target.id}/{info.model}
                </code>
              </div>
              <Field
                label="测试提示词"
                value={testPrompt}
                onChange={(e) => setTestPrompt(e.target.value)}
                placeholder="输入提示词进行一次在线测试"
              />
              {testResult && (
                <div className="mt-2">
                  <div className="r split mb-2">
                    <Badge good={Boolean(testResult.ok)} value={testResult.ok ? '测试成功' : '测试失败'} />
                    {typeof testResult.elapsed_ms === 'number' && <small>{testResult.elapsed_ms} ms</small>}
                  </div>
                  {testResult.error && <Notice>{testResult.error}</Notice>}
                  {testResult.text && <pre className="log-box">{testResult.text}</pre>}
                  {testResult.images?.length > 0 && (
                    <div className="media-grid">
                      {testResult.images.map((u: string, idx: number) => (
                        <div className="media-card" key={idx}>
                          <img src={u} alt="生成结果" />
                        </div>
                      ))}
                    </div>
                  )}
                  {testResult.videos?.length > 0 && (
                    <div className="media-grid">
                      {testResult.videos.map((u: string, idx: number) => (
                        <div className="media-card" key={idx}>
                          <video src={u} controls />
                        </div>
                      ))}
                    </div>
                  )}
                  {testResult.audios?.length > 0 && (
                    <div className="my-2">
                      {testResult.audios.map((u: string, idx: number) => (
                        <audio key={idx} src={u} controls className="w-full" />
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  关闭
                </Button>
                <Button
                  variant="primary"
                  disabled={!testPrompt.trim() || loading}
                  onClick={() =>
                    work(async () => {
                      const res = await api('testModel', {
                        product: target.id,
                        model: info.model,
                        prompt: testPrompt.trim(),
                      });
                      setTestResult(res);
                    })
                  }
                >
                  {loading ? '运行中…' : '开始试运行'}
                </Button>
              </div>
            </>
          ) : modal === '任务与作品详情' ? (
            <>
              <div className="kv-grid">
                <div className="kv-item">
                  <small>模型</small>
                  <span className="text-xs font-mono text-ink">{info.model || tr(info.kind)}</span>
                </div>
                <div className="kv-item">
                  <small>状态</small>
                  <div className="mt-0.5">
                    <Badge good={info.status === 'succeeded'} value={tr(info.status)} />
                  </div>
                </div>
              </div>
              <small>任务 ID</small>
              <div className="code-bar">
                <code className="fill">{info.id}</code>
                <Button size="sm" variant="ghost" onClick={() => copyText(info.id, '任务 ID 已复制')}>
                  复制
                </Button>
              </div>
              {info.prompt && (
                <>
                  <small>提示词</small>
                  <pre className="log-box my-2">{info.prompt}</pre>
                </>
              )}
              {info.error && <Notice>{info.error}</Notice>}
              {info.images?.length > 0 && (
                <div className="media-grid">
                  {info.images.map((u: string, idx: number) => (
                    <div className="media-card" key={idx}>
                      <img src={u} alt="任务图片" />
                      <Button size="sm" variant="ghost" onClick={() => copyText(u, '链接已复制')}>
                        复制链接
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {info.videos?.length > 0 && (
                <div className="media-grid">
                  {info.videos.map((u: string, idx: number) => (
                    <div className="media-card" key={idx}>
                      <video src={u} controls />
                      <Button size="sm" variant="ghost" onClick={() => copyText(u, '链接已复制')}>
                        复制链接
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {info.audios?.length > 0 && (
                <div className="my-2">
                  {info.audios.map((u: string, idx: number) => (
                    <div className="media-card mb-2" key={idx}>
                      <audio src={u} controls className="w-full" />
                      <Button size="sm" variant="ghost" onClick={() => copyText(u, '链接已复制')}>
                        复制链接
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {!info.images?.length && !info.videos?.length && !info.audios?.length && !info.error && (
                <p className="muted text-xs mt-2">暂无可预览的媒体作品。</p>
              )}
              <div className="dialog-footer">
                <Button variant="primary" onClick={() => M('')}>
                  完成
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-soft">请确认此操作。</p>
              <div className="dialog-footer">
                <Button variant="ghost" onClick={() => M('')}>
                  取消
                </Button>
                <Button variant="primary" onClick={() => mutate(info.action, info.args)}>
                  确认
                </Button>
              </div>
            </>
          )}
          {err && <Notice>{err}</Notice>}
          {loading && <p className="muted">正在处理…</p>}
        </Modal>
      )}
    </section>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
