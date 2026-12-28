import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Icon,
  Logo,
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
    gate: { call: (action: string, args?: unknown) => Promise<any> };
  }
}
async function api(action: string, args: any = {}) {
  const r = await window.gate.call(action, args);
  if (r.error) throw Error(r.error);
  return r.data;
}
const nav = [
  '概览',
  '插件',
  '账号',
  '模型',
  '路由策略',
  '任务与作品',
  '用量统计',
  'API 接入',
  '设置',
  '插件市场',
];
const glyph = [16, 0, 12, 1, 4, 2, 14, 15, 3, 13];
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
  active: '可用',
  unknown: '未知',
};
const tr = (v: string) => labels[v] || v || '未知';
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
    [details, D] = useState(false),
    [data, U] = useState<any>(null),
    [modal, M] = useState(''),
    [info, I] = useState<any>(null),
    [err, E] = useState(''),
    [loading, L] = useState(false),
    [src, A] = useState(0),
    [spec, V] = useState(''),
    [model, R] = useState('auto/image-best'),
    [strategy, B] = useState('balanced'),
    [seq, refresh] = useState(0);
  const products: any[] = cat.products,
    p = products.find((x) => x.id === product),
    state = (x: any) => services.find((s) => s.id === x.service);
  const ext = cat.installed.find((x: any) => x.current.id === product);
  const target = p || products.find((x) => x.id === ext?.current.adapter);
  const logo = (x: any) => <Logo i={products.indexOf(x)} />;
  const title = details ? ext?.current.name || p?.name : nav[page];
  const match = (s: string) => s.toLowerCase().includes(q.trim().toLowerCase());
  const setPage = (n: number, id = 'flow', detail = false) => {
    P(n);
    Prod(id);
    D(detail);
    T(0);
    Q('');
    F(false);
    U(null);
    M('');
    E('');
    refresh((x) => x + 1);
  };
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
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        M('快速前往');
        Q('');
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  const mode = details
    ? ['accounts', 'models', 'package'][tab]
    : ['overview', 'plugins', 'accounts', 'models', 'route', 'tasks', 'usage', 'keys', 'settings', 'market'][
        page
      ];
  useEffect(() => {
    let live = true;
    U(null);
    E('');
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
  }, [mode, product, seq, ext?.enabled, target?.id]);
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
  function mutate(action: string, args: any = {}) {
    work(async () => {
      const d = await api(action, args);
      await reload();
      M('');
      if (action === 'install' || action === 'uninstall') setPage(1);
      else refresh((x) => x + 1);
      if (action === 'login' || action === 'poll') {
        I({ ...d, sid: d.sid || args.sid });
        M('登录进度');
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
  function login(id = '') {
    if (target.family === 'Google' && !id) {
      V('');
      M('添加 Google 账号');
    } else mutate('login', { product: target.id, id });
  }
  const searchBar = (ph: string) => (
    <Toolbar>
      <SearchBox value={q} placeholder={ph} onChange={Q} />
      <span className="fill" />
      {page === 1 && !details && (
        <Button onClick={() => F(!filter)}>
          <Icon i={8} />
          {filter ? '显示全部' : '待处理'}
        </Button>
      )}
    </Toolbar>
  );
  const choose = (
    <Toolbar>
      <Select compact aria-label="产品" value={product} onChange={(e) => setPage(page, e.target.value)}>
        {products.map((x) => (
          <option key={x.id} value={x.id}>
            {x.name}
          </option>
        ))}
      </Select>
    </Toolbar>
  );
  const grid = (stats: any[]) => (
    <div className="stats">
      {stats.map(([k, v]) => (
        <Panel key={k}>
          <small>{k}</small>
          <b>{v ?? '—'}</b>
        </Panel>
      ))}
    </div>
  );
  function matchesProduct(x: any) {
    const s = state(x);
    return (
      match(x.name + x.id + x.capabilities.map(tr).join('')) &&
      (!filter || !s?.running || ['warn', 'err'].includes(s.state))
    );
  }
  function renderProduct(x: any) {
    let s = state(x),
      ok = s?.running && !['warn', 'err'].includes(s.state);
    if (!matchesProduct(x)) return null;
    return (
      <Row key={x.id} onClick={() => setPage(1, x.id, true)}>
        {logo(x)}
        <b className="name">{x.name}</b>
        <span className="fill muted">{x.capabilities.map(tr).join('、')}</span>
        <span className="num">{s?.total == null ? '—' : s.total + ' 个账号'}</span>
        <Badge
          good={ok}
          value={!s ? '未连接' : s.pending ? '处理中' : !s.running ? '未运行' : ok ? '运行中' : '需处理'}
        />
        <Icon i={7} />
      </Row>
    );
  }
  const extensions = cat.installed.filter(
    (x: any) => !filter && match(x.current.name + x.current.packageName),
  );
  const list = (
    <>
      {searchBar('搜索插件')}
      {['Google', 'Grok', 'Muse'].map((f) => {
        const rows = products
          .filter((x) => x.family === f)
          .map(renderProduct)
          .filter(Boolean);
        return rows.length ? (
          <section key={f}>
            <Group>
              {f}　{rows.length}
            </Group>
            {rows}
          </section>
        ) : null;
      })}
      {!extensions.length && !products.some(matchesProduct) && (
        <Empty>{filter ? '没有需要处理的插件' : '没有匹配的插件'}</Empty>
      )}
      {extensions.length > 0 && <Group>扩展</Group>}
      {extensions.map(({ current: c, enabled }: any) => (
        <Row key={c.id} onClick={() => setPage(1, c.id, true)}>
          {logo(products.find((x) => x.id === c.adapter))}
          <span className="fill">
            {c.name} · {c.version}
          </span>
          <Badge value={enabled ? '已启用' : '已停用'} good={enabled} />
          <Icon i={7} />
        </Row>
      ))}
    </>
  );
  const rows = Array.isArray(data) ? data : [];
  const jobs = rows
    .filter((x) => match(x.model + ' ' + x.id + ' ' + tr(x.status)))
    .slice(0, page === 0 ? 4 : 50)
    .map((x) => (
      <Row key={x.id}>
        <Icon i={2} />
        <span className="fill">
          {x.model || tr(x.kind)}
          <br />
          <small>{x.id}</small>
        </span>
        <Badge value={tr(x.status)} good={x.status === 'succeeded'} />
        {['running', 'queued', 'processing'].includes(x.status) && (
          <Button onClick={() => confirm('停止本地任务，上游可能仍在执行', 'cancel', { id: x.id })}>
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
              pack.capabilities.includes(
                target.id === 'grok'
                  ? x.id.split('/')[0].toLowerCase()
                  : x.category === 'audio'
                    ? 'speech'
                    : x.category,
              )),
        )
      : [];
  function body() {
    if (!target) return null;
    if (ext && !ext.enabled && mode !== 'package') return <Empty>扩展已停用，请在插件包中启用。</Empty>;
    switch (mode) {
      case 'overview':
        return (
          <>
            <div className="pad">
              {grid([
                ['运行中', online ? services.filter((x) => x.running).length : '—'],
                ['已安装扩展', cat.installed.length],
                ['最近任务', data?.length],
              ])}
              <Panel inline>
                <b className="fill">本机网关</b>
                <code>127.0.0.1:18999/v1</code>
              </Panel>
            </div>
            <Group>最近任务</Group>
            {jobs}
          </>
        );
      case 'plugins':
        return list;
      case 'market':
        return (
          <>
            <Tabs
              items={['内置产品', '社区清单', 'GitHub 发现']}
              index={tab}
              on={(n) => {
                T(n);
                Q('');
              }}
            />
            {tab === 0 ? (
              <>
                <Row onClick={() => preview('example')}>
                  {logo(products[0])}
                  <span className="fill">Flow 视频 · 离线示例</span>预览
                  <Icon i={7} />
                </Row>
                {list}
              </>
            ) : (
              <>
                <Toolbar>
                  <span className="fill muted">
                    {tab === 1 ? '社区收录 · 固定版本' : 'prismgate-plugin · 未审核'}
                  </span>
                  <Button
                    onClick={() =>
                      work(async () => {
                        await api('discover', { kind: tab === 1 ? 'community' : 'topic' });
                        await reload();
                      })
                    }
                  >
                    同步
                  </Button>
                </Toolbar>
                {searchBar('按来源搜索')}
                {catalog.length === 0 && <Empty>暂无条目，可手动同步或直接安装</Empty>}
                {catalog
                  .filter((x: any) => match(x.spec))
                  .map((x: any) => (
                    <Row key={x.spec} onClick={() => preview(x.kind, x.spec)}>
                      <span className="fill">{x.spec}</span>预览
                    </Row>
                  ))}
              </>
            )}
          </>
        );
      case 'accounts':
        return (
          <>
            {!details && choose}
            <Group>
              {target.name} · {target.family} 账号托管
            </Group>
            {rows.map((x) => (
              <Row key={x.id}>
                <span className="avatar">{String(x.label || '?')[0].toUpperCase()}</span>
                <span className="fill">{x.label}</span>
                <Badge
                  value={x.enabled === false ? '未启用' : tr(x.status)}
                  good={x.enabled !== false && ['ok', 'active', 'ready'].includes(x.status)}
                />
                <Button onClick={() => login(x.id)}>登录</Button>
                {target.family === 'Google' && (
                  <Button
                    onClick={() =>
                      confirm('同步此账号的所有已启用产品', 'sync', { product: target.id, id: x.id })
                    }
                  >
                    同步
                  </Button>
                )}
              </Row>
            ))}
            {data && rows.length === 0 && <Empty>尚未添加账号</Empty>}
            <div className="pad muted">
              <p>
                {target.family === 'Google'
                  ? '同一身份可关联多个 Google 产品。新账号默认只关联所选产品。'
                  : '每个账号使用独立浏览器环境。'}
              </p>
            </div>
          </>
        );
      case 'models':
        return (
          <>
            {!details && choose}
            {searchBar('搜索模型')}
            {data && !visibleModels.length && <Empty>没有匹配的模型</Empty>}
            {visibleModels.map((x) => (
              <Row key={x.id}>
                {logo(target)}
                <span className="fill">{x.id}</span>
                <small>{tr(x.category)}</small>
                <Button
                  onClick={() => {
                    R(x.id);
                    setPage(4);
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
              <b>
                {pack.packageName} · {pack.version}
              </b>
              <p>
                {pack.source || '内置产品'}　{pack.capabilities.map(tr).join('、')}
              </p>
              <code>{pack.sha256}</code>
            </Panel>
            {ext ? (
              <div className="r wrap">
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
                <Button
                  variant="danger"
                  onClick={() => confirm('卸载扩展并清除回滚记录', 'uninstall', { id: product })}
                >
                  卸载
                </Button>
              </div>
            ) : (
              <Button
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
        );

      case 'route':
        return (
          <div className="pad">
            <Panel>
              模型或路由别名
              <Field aria-label="模型或路由别名" value={model} onChange={(e) => R(e.target.value)} />
              调度策略
              <Select aria-label="调度策略" value={strategy} onChange={(e) => B(e.target.value)}>
                <option value="balanced">均衡</option>
                <option value="free">免费优先</option>
              </Select>
              <Button
                variant="primary"
                onClick={() => work(async () => U(await api('route', { model, strategy })))}
              >
                预检路由
              </Button>
              <p className="muted">只检查当前请求，不修改全局策略，也不会发起生成。</p>
            </Panel>
            {typeof data === 'string' && <Panel>{data}</Panel>}
          </div>
        );
      case 'tasks':
        return (
          <>
            {searchBar('搜索模型、状态或任务 ID')}
            {jobs.length ? jobs : <Empty>暂无匹配的任务</Empty>}
          </>
        );
      case 'usage':
        return (
          <div className="pad">
            {grid([
              ['近 30 天任务', data?.summary?.total],
              ['成功', data?.summary?.succeeded],
              ['失败', data?.summary?.failed],
            ])}
            <Panel>
              {Object.entries(data?.kinds || {}).map(([k, v]) => (
                <div key={k}>
                  {tr(k)}　{String(v)}
                  <div className="bar">
                    <i
                      style={{
                        width:
                          (100 * Number(v)) / Math.max(1, ...Object.values(data.kinds).map(Number)) + '%',
                      }}
                    />
                  </div>
                </div>
              ))}
            </Panel>
          </div>
        );
      case 'keys':
        return (
          <>
            <div className="pad">
              <Panel>
                <div className="r split">
                  <b>OpenAI 兼容接口</b>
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
                <p>
                  <code>http://127.0.0.1:18999/v1</code>
                </p>
                Bearer 鉴权 · 仅本机访问
              </Panel>
            </div>
            <Group>客户端授权</Group>
            {data && !rows.length && <Empty>暂无客户端授权</Empty>}
            {rows.map((x) => (
              <Row key={x.id}>
                <span className="fill">{x.name}</span>
                <code>{x.prefix}</code>
                {x.revoked ? (
                  '已撤销'
                ) : (
                  <Button onClick={() => confirm('撤销此客户端授权', 'revoke', { id: x.id })}>撤销</Button>
                )}
              </Row>
            ))}
          </>
        );
      case 'settings':
        return (
          <div className="pad">
            <Panel>
              启动页面
              <Select
                aria-label="启动页面"
                value={cat.settings.start}
                onChange={(e) => mutate('settings', { ...cat.settings, start: +e.target.value })}
              >
                {nav.slice(0, 3).map((n, i) => (
                  <option key={n} value={i}>
                    {n}
                  </option>
                ))}
              </Select>
              网关状态刷新间隔
              <Select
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
              本机后台
              <p className="muted">关闭窗口后继续运行。插件目录、缓存与偏好保存在本机 SQLite 数据库。</p>
            </Panel>
          </div>
        );
    }
  }
  return (
    <section className="app">
      <aside>
        <Button variant="brand" onClick={() => setPage(0)}>
          <img width="31" src="logo.svg" />
          PrismGate
        </Button>
        {[0, 1, 9, 2, 3, 4, 5, 6, 7, 8].map((i) => (
          <React.Fragment key={i}>
            {i === 0 && <div className="caption">工作区</div>}
            {i === 6 && (
              <>
                <div className="fill" />
                <div className="caption">管理</div>
              </>
            )}
            <NavItem active={page === i} onClick={() => setPage(i)}>
              <Icon i={glyph[i]} />
              {nav[i]}
              {i === 1 && <span className="count">{products.length + cat.installed.length}</span>}
            </NavItem>
          </React.Fragment>
        ))}
        <div className="local r">
          <Badge good={online} value={online ? '网关在线' : '网关离线'} />
        </div>
      </aside>
      <div className="main">
        <header>
          <Icon i={glyph[page]} />
          <Button variant="ghost" onClick={() => setPage(page)}>
            {nav[page]}
          </Button>
          {details && <> / {title}</>}
          <span className="fill" />
          <Button
            variant="ghost"
            onClick={() => {
              Q('');
              M('快速前往');
            }}
          >
            <Icon i={6} />
            快速前往　Ctrl K
          </Button>
        </header>
        <div className="scroll" key={page + product + details}>
          <PageHeader>
            {details && (
              <Button variant="ghost" onClick={() => setPage(1)}>
                ← 返回
              </Button>
            )}
            <h1 className="fill">{mode === 'plugins' ? '产品插件' : title}</h1>
            {mode === 'plugins' && <Button onClick={() => M('选择产品')}>添加账号</Button>}
            {['plugins', 'market'].includes(mode) && (
              <Button variant="primary" onClick={() => install()}>
                <Icon i={5} />
                安装插件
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
                {err}　
                <Button variant="ghost" onClick={() => refresh((x) => x + 1)}>
                  刷新
                </Button>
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
          </span>
          {loading ? '正在处理…' : 'PrismGate　/　本机工作区'}
        </footer>
      </div>
      {modal && (
        <Modal title={modal} close={() => M('')}>
          {modal === '创建子密钥' ? (
            <>
              <Field placeholder="客户端名称" value={spec} onChange={(e) => V(e.target.value)} />
              <Button
                variant="primary"
                disabled={!spec.trim() || loading}
                onClick={() => mutate('issueKey', { name: spec })}
              >
                下一步
              </Button>
            </>
          ) : modal === '快速前往' ? (
            <>
              <Field
                autoFocus

                value={q}
                placeholder="搜索页面和产品"
                onChange={(e) => Q(e.target.value)}
              />
              {nav.map(
                (x, i) =>
                  match(x) && (
                    <Row key={i} onClick={() => setPage(i)}>
                      {x}
                    </Row>
                  ),
              )}
              {products.map(renderProduct)}
            </>
          ) : modal === '选择产品' ? (
            products.map((x) => (
              <Row key={x.id} onClick={() => setPage(1, x.id, true)}>
                {logo(x)}
                {x.name}
              </Row>
            ))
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
                  placeholder={src ? 'https://github.com/owner/repo#main' : '@scope/plugin@1.0.0'}
                  value={spec}
                  onChange={(e) => V(e.target.value)}
                />
              )}
              <Notice>只读取包声明，不执行包内脚本。请勿填写凭据。</Notice>
              <Button
                disabled={loading}
                variant="primary"
                onClick={() => preview(['npm', 'git', 'folder'][src], spec.trim())}
              >
                {src === 2 ? '选择目录并预览' : '预览安装'}
              </Button>
            </>
          ) : modal === '确认安装' ? (
            <>
              <p>
                {info.item.packageName} · {info.item.version}
              </p>
              <p>
                {info.item.adapter} · {info.item.capabilities.map(tr).join('、')}
              </p>
              <p>{info.item.source}</p>
              <code>
                {info.item.commit || info.item.integrity}
                <br />
                SHA-256　{info.item.sha256}
              </code>
              <Notice>{info.before ? '替换旧版本 ' + info.before.version : '仅安装本次预览的快照'}</Notice>
              <Button variant="primary" onClick={() => mutate('install', { ticket: info.ticket })}>
                确认安装
              </Button>
            </>
          ) : modal === '添加 Google 账号' ? (
            <>
              <Field value={spec} onChange={(e) => V(e.target.value)} placeholder="Google 邮箱" />
              <Button
                variant="primary"
                onClick={() => mutate('login', { product: target.id, id: spec.trim(), add: true })}
              >
                关联并打开登录窗口
              </Button>
            </>
          ) : modal === '登录进度' ? (
            <>
              <p>{tr(info.status)}</p>
              {info.sid && (
                <Button onClick={() => mutate('poll', { product: target.id, sid: info.sid })}>
                  检查登录结果
                </Button>
              )}
            </>
          ) : (
            <>
              <p>请确认此操作。</p>
              <Button variant="primary" onClick={() => mutate(info.action, info.args)}>
                确认
              </Button>
            </>
          )}
          {err && <Notice>{err}</Notice>}
          {loading && <p>正在处理…</p>}
        </Modal>
      )}
    </section>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
