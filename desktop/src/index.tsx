import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Icon,
  Logo,
  hasBuiltinLogo,
  Tag,
  Badge,
  Tabs,
  Button,
  Row,
  Panel,
  Group,
  Toolbar,
  Empty,
  LoadingState,
  Notice,
  PageHeader,
  NavItem,
  Field,
  Select,
  SearchBox,
  Spinner,
  ThemeToggle,
  Toast,
  applyTheme,
  getStoredTheme,
  normalizeThemeMode,
  resolveTheme,
  setStoredTheme,
  subscribeSystemTheme,
  type ThemeMode,
} from './components.js';
import { TasksPage } from './pages/TasksPage.js';
import { StatsPage } from './pages/StatsPage.js';
import { AccessPage } from './pages/AccessPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { PluginAboutView } from './pages/PluginAboutView.js';
import { PluginsPage, findCommunityUpdate } from './pages/PluginsPage.js';
import { AppModals } from './modals/AppModals.js';
declare global {
  interface Window {
    gate: {
      loginState: (fn: (product: string, state: string) => void) => () => void;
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
  error: '异常',
  expired: '登录过期',
  verification: '需验证',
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

function modelTierMeta(raw?: unknown): { label: string; className: string } | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  switch (key) {
    case 'free':
      return { label: 'Free', className: 'bg-positive/10 text-positive border-positive/25' };
    case 'plus':
      return { label: 'Plus+', className: 'bg-accent/15 text-accent-bright border-accent/30' };
    case 'pro':
      return { label: 'Pro 专属', className: 'bg-warning/15 text-warning border-warning/35' };
    case 'ultra':
      return { label: 'Ultra 专属', className: 'bg-critical/15 text-critical border-critical/35' };
    case 'paid':
      return { label: '付费', className: 'bg-warning/10 text-warning border-warning/25' };
    default:
      return { label: raw.trim(), className: 'bg-accent/10 text-accent-bright border-accent/25' };
  }
}

function normalizeTopicUpdates(
  res: any,
): Record<string, { latestCommit: string; latestSpec: string; compareUrl?: string }> {
  const map: Record<string, { latestCommit: string; latestSpec: string; compareUrl?: string }> = {};
  if (Array.isArray(res)) {
    for (const item of res) {
      if (item?.id && item?.latestSpec) {
        map[item.id] = {
          latestCommit: String(item.latestCommit || ''),
          latestSpec: String(item.latestSpec),
          compareUrl: typeof item.compareUrl === 'string' ? item.compareUrl : undefined,
        };
      }
    }
  } else if (res && typeof res === 'object') {
    for (const [id, item] of Object.entries<any>(res)) {
      if (item?.latestSpec) {
        map[id] = {
          latestCommit: String(item.latestCommit || ''),
          latestSpec: String(item.latestSpec),
          compareUrl: typeof item.compareUrl === 'string' ? item.compareUrl : undefined,
        };
      }
    }
  }
  return map;
}

function extractFreedBytes(res: any): number {
  if (typeof res?.freedBytes === 'number' && Number.isFinite(res.freedBytes)) return res.freedBytes;
  if (Array.isArray(res)) return res.reduce((sum, item) => sum + extractFreedBytes(item), 0);
  if (Array.isArray(res?.results)) return res.results.reduce((sum: number, item: any) => sum + extractFreedBytes(item), 0);
  return 0;
}

function formatFreedMb(bytes: number): string {
  const mb = Math.max(0, Number.isFinite(bytes) ? bytes : 0) / (1024 * 1024);
  if (mb === 0) return '0 MB';
  if (mb < 0.01) return '< 0.01 MB';
  return (mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)) + ' MB';
}

function AccountIdentity({ account, product, onError }: {
  account: any; product: string; onError: (msg: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const request = React.useRef(0);
  const hide = () => { request.current++; setEmail(''); setBusy(false); };
  useEffect(() => {
    window.addEventListener('blur', hide);
    return () => { request.current++; window.removeEventListener('blur', hide); };
  }, []);
  useEffect(() => {
    if (!email) return;
    const timer = setTimeout(hide, 15000);
    return () => clearTimeout(timer);
  }, [email]);
  async function toggle() {
    if (email || busy) return hide();
    const serial = ++request.current;
    setBusy(true);
    try {
      const value = await api('revealIdentity', {
        product, id: account.id, profileId: account.profileId, masked: account.identity,
      });
      if (serial === request.current && typeof value === 'string') setEmail(value);
    } catch {
      if (serial === request.current) onError('未能确认当前邮箱，请刷新账号后重试');
    } finally {
      if (serial === request.current) setBusy(false);
    }
  }
  const hint = email ? '隐藏邮箱' : busy ? '取消显示' : '显示完整邮箱';
  return <span className="inline-flex min-w-0 items-center gap-1.5">
    <span className="break-all">{email || account.identity}</span>
    <button type="button" className="inline-flex shrink-0 items-center justify-center rounded p-1 text-muted hover:text-ink"
      aria-label={hint} title={hint} aria-pressed={!!email} aria-busy={busy} onClick={toggle}>
      {busy ? <Spinner size={14} /> : <Icon size={15} path={email
        ? 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12A3 3 0 1 1 9 12A3 3 0 1 1 15 12'
        : 'M3 3L21 21M9 5Q17 3 22 12L19 16M6 6Q3 9 2 12Q8 22 17 18M9 9Q7 15 15 15'} />}
    </button>
  </span>;
}

function AccountBenefits({ info }: { info: any }) {
  const amount = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 6 });
  const facts = [
    info.tier && '订阅 ' + info.tier,
    info.computeUnits != null && '剩余 ' + amount(info.computeUnits) + ' 计算单元',
    info.unitsPerHour != null && '消耗 ' + amount(info.unitsPerHour) + ' 单元/小时',
    info.credits != null && '剩余 ' + amount(info.credits) + ' 积分',
    info.tokens != null && '剩余 ' + amount(info.tokens) + ' tokens',
    info.expiresAt && '到期 ' + new Date(info.expiresAt).toLocaleDateString(),
    info.refreshAt && '额度刷新 ' + new Date(info.refreshAt).toLocaleDateString(),
    ...(info.quotas || []).map((q: any) => q.label + ' 剩余 ' + q.remaining + '/' + q.total),
    info.modelCount && '可见模型 ' + info.modelCount + ' 个',
  ].filter(Boolean);
  const resources = [
    info.runtimeCount != null && '已分配 ' + info.runtimeCount + ' 台',
    info.eligibleGpus?.length && '可申请规格 ' + info.eligibleGpus.join(' / '),
  ].filter(Boolean);
  return <>
    <small className="block mt-1 text-ink">{facts.join(' · ') || (!resources.length && '暂未查询到可核实的权益')}</small>
    {resources.length > 0 && <small className="block mt-1">{resources.join(' · ')}</small>}
    <small className="block mt-1 text-muted">{info.source && info.source + ' · '}查询于 {new Date(info.checkedAt).toLocaleString()}</small>
  </>;
}

function ProfileGuide({ product, guide, rows, onError }: {
  product: string; guide: any; rows: any[]; onError: (msg: string) => void;
}) {
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const accounts = rows.filter(a => a.enabled && a.mode === 'web' && a.profileId);
  const id = selected || (accounts.length === 1 ? accounts[0].profileId : '');
  const valid = accounts.some(a => a.profileId === id);
  return <>
    <Select aria-label="运行账号" value={valid ? id : ''} onChange={e => select(e.target.value)}>
      <option value="">{accounts.length ? '选择运行账号' : '请先网页登录'}</option>
      {accounts.map(a => <option key={a.id} value={a.profileId}>{a.alias || a.identity || a.label}</option>)}
    </Select>
    <Button size="sm" variant="primary" disabled={busy || !valid} onClick={async () => {
      setBusy(true);
      try { await api('openProfileGuide', { product, id, guideId: guide.id }); }
      catch (e: any) {
        onError(/未知操作|不支持的操作|未知指令/.test(e.message) ? '请重启桌面端以启用独立账号窗口' : e.message);
      }
      finally { setBusy(false); }
    }}>{guide.urlLabel}</Button>
  </>;
}

function App() {
  const [cat, setCat] = useState<any>({
      products: [],
      installed: [],
      settings: { refresh: 10, start: 1, theme: 'dark', enableTray: true, closeToBackground: true, autoLaunch: false },
      community: [],
      topic: [],
    }),
    [themeMode, setThemeMode] = useState<ThemeMode>(() => getStoredTheme()),
    [page, P] = useState(1),
    [services, S] = useState<any[]>([]),
    [online, O] = useState(false),
    [q, Q] = useState(''),
    [archive, setArchive] = useState(false),
    [days, setDays] = useState(30),
    [offset, setOffset] = useState(0),
    [product, Prod] = useState(''),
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
    [busyKey, setBusyKey] = useState(''),
    [src, A] = useState(0),
    [spec, V] = useState(''),
    [profiles, setProfiles] = useState<any[]>([]),
    [endpoint, setEndpoint] = useState(''),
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
    [diagnostics, setDiagnostics] = useState<any>(null),
    [diagLoading, setDiagLoading] = useState(false),
    [cacheStats, setCacheStats] = useState<any>(null),
    [cacheBusy, setCacheBusy] = useState(false),
    [storageReport, setStorageReport] = useState<any>(null),
    [storageBusy, setStorageBusy] = useState(''),
    [topicUpdates, setTopicUpdates] = useState<
      Record<string, { latestCommit: string; latestSpec: string; compareUrl?: string }>
    >({}),
    [usageByProduct, setUsageByProduct] = useState<Record<string, number>>({}),
    [seq, refresh] = useState(0);

  const ext = cat.installed.find((x: any) => x.current.id === product);
  const codeEnabled = Boolean(ext?.enabled && ext.current.codePlugin);
  const products: any[] = cat.products,
    p = ext?.current.codePlugin ? ext.current : products.find((x) => x.id === product),
    state = (x: any) => services.find((s) => s.id === x?.service);
  const driver = ext?.current?.runtime?.type === 'openai-http' ? 'api-key' : state(p)?.accountDriver ?? (state(p)?.webUrl && p?.accountDriver === 'api-key' ? 'web' : p?.accountDriver);
  const isHttpExt = driver === 'api-key' || driver === 'web+api-key';
  const canWebLogin = codeEnabled || !ext && ['web', 'web+api-key'].includes(driver) && state(p)?.webUrl;
  const target = ext?.current?.runtime
    ? ext.current
    : p || products.find((x) => x.id === ext?.current.adapter);
  const logo = (x: any, boxed = true) => {
    if (typeof x?.icon === 'string' && x.icon.startsWith('data:image/svg+xml;base64,')) {
      const img = <img src={x.icon} alt="" width={20} height={20} className="w-5 h-5 object-contain" />;
      return boxed ? <span className="logo-box">{img}</span> : img;
    }
    if (hasBuiltinLogo(x?.id)) return <Logo id={x.id} boxed={boxed} />;
    if (typeof x?.avatarUrl === 'string' && x.avatarUrl.startsWith('https://avatars.githubusercontent.com/')) {
      const img = <img src={x.avatarUrl} alt="" width={22} height={22} className="w-[22px] h-[22px] rounded object-cover" />;
      return boxed ? <span className="logo-box">{img}</span> : img;
    }
    const label = String(x?.name || x?.id || '').trim();
    if (label) {
      const ch = label.slice(0, 1).toUpperCase();
      return (
        <span className="logo-box text-accent-bright text-xs font-semibold">
          {ch}
        </span>
      );
    }
    return (
      <span className="logo-box text-accent-bright">
        <Icon i={0} size={18} />
      </span>
    );
  };
  const title = details ? ext?.current.name || p?.name : nav[page];
  const enabledExtensions = cat.installed.filter((e: any) => e.enabled && e.current);
  const activeServicesList = [...products, ...enabledExtensions.map((e: any) => e.current)];
  const totalActivePlugins = activeServicesList.length;
  const runningCount = activeServicesList.filter((x) => (x?.service ? Boolean(state(x)?.running) : true)).length;
  const totalReadyAccounts = services.reduce((acc, s) => acc + Number(s.account?.ready || 0), 0);
  const totalAccounts = services.reduce((acc, s) => acc + Number(s.account?.total || 0), 0);
  const warnProductsCount = activeServicesList.filter((x) => {
    const s = state(x);
    if (!x?.service && !s) return false;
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

  useEffect(() => {
    applyTheme(themeMode);
    setStoredTheme(themeMode);
    if (themeMode !== 'system') return;
    return subscribeSystemTheme((prefersDark) => applyTheme('system', document.documentElement, prefersDark));
  }, [themeMode]);

  const changeTheme = (next: ThemeMode) => {
    const normalized = normalizeThemeMode(next);
    setThemeMode(normalized);
    applyTheme(normalized);
    setStoredTheme(normalized);
    mutate('settings', { ...cat.settings, theme: normalized });
  };

  const busyRef = useRef(false);
  const setPage = (n: number, id = '', detail = false) => {
    if (n === page && id === product && detail === details && !archive) return;
    P(n);
    setArchive(false);
    setOffset(0);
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
  useEffect(() => window.gate.loginState((id, status) => {
    const name = products.find(item => item.id === id)?.name || id;
    refresh(x => x + 1);
    showToast(name + (status === 'success' ? ' 登录成功，账号已同步' :
      status === 'closed' ? ' 登录窗口已关闭，可从待登录账号继续' : ' 同步失败，请检查连接后重试'));
  }), [products]);
  useEffect(() => {
    reload()
      .then((c) => {
        if (c.settings?.theme) setThemeMode(normalizeThemeMode(c.settings.theme));
        setPage(c.settings.start);
      })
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
  const mode = details ? ['accounts', 'models', 'about'][tab] : pages[page][0];
  useEffect(() => {
    let live = true;
    if (mode !== 'tasks') U(null);
    E('');
    if (mode === 'plugins') {
      api('usage', { days: 30 })
        .then((u) => {
          if (!live || !u?.by_gateway) return;
          const map: Record<string, number> = {};
          for (const [k, v] of Object.entries<any>(u.by_gateway)) {
            const n = Number(v?.total || 0);
            if (n > 0) map[k] = n;
          }
          setUsageByProduct(map);
        })
        .catch(() => {});
      api('checkTopicUpdates')
        .then((res) => {
          if (live && res) setTopicUpdates(normalizeTopicUpdates(res));
        })
        .catch(() => {});
      return () => {
        live = false;
      };
    }
    if (mode === 'about') {
      if (state(target)?.guides?.some((g: any) => g.profileScoped))
        api('accounts', { product: target.id, includeIdentity: true })
          .then(list => { if (live) U(list); }).catch(e => { if (live) E(e.message); });
      return () => { live = false; };
    }
    if (mode === 'tasks') {
      U([]);
      const query = Object.keys(labels).find((key) => labels[key] === q.trim()) || q.trim();
      const update = () => {
        api(archive ? 'archiveRows' : 'tasks', { offset, query, paged: true })
          .then((rows) => {
            if (live) U(rows);
          })
          .catch((e) => {
            if (live) E(e.message);
          });
      };
      const timer = setTimeout(update, q ? 180 : 0);
      const repeat = archive ? null : setInterval(update, 10000);
      return () => {
        live = false;
        clearTimeout(timer);
        if (repeat) clearInterval(repeat);
      };
    }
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
        api('cacheStats').catch(() => null),
        api('storageInspect').catch(() => null),
      ]).then(([lg, bk, cache, st]) => {
        if (!live) return;
        setLogText(lg?.text || '');
        setBackups(Array.isArray(bk?.backups) ? bk.backups : []);
        if (cache) setCacheStats(cache);
        if (st) setStorageReport(st);
      });
      return () => {
        live = false;
      };
    }
    if (
      (!target && ['accounts', 'models'].includes(mode)) ||
      !['accounts', 'models', 'tasks', 'usage', 'keys', 'overview'].includes(mode) ||
      (ext && !ext.enabled)
    )
      return;
    setProfiles([]);
    if (target?.adapter === 'node-stdio' && mode === 'accounts') {
      U([]);
      return;
    }
    if (mode === 'accounts' && canWebLogin) {
      api('profiles', { product: target.id })
        .then((list) => {
          if (live) setProfiles(list);
        })
        .catch(() => {
          if (live) E('无法读取网页会话');
        });
    }
    const load = () =>
      api(mode === 'overview' ? 'tasks' : mode === 'usage' && archive ? 'archiveUsage' : mode, {
        product: target?.id,
        ...(mode === 'accounts' ? { includeIdentity: true, includeBenefits: canWebLogin } : {}),
        days,
      })
        .then((x) => {
          if (live) {
            U(x);
            E('');
          }
        })
        .catch((e) => {
          if (live) E(e.message);
        });
    void load();
    const timer = mode === 'overview' ? setInterval(load, 10000) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [
    mode,
    product,
    seq,
    ext?.enabled,
    target?.id,
    logService,
    canWebLogin,
    archive,
    offset,
    days,
    mode === 'tasks' ? q : null,
  ]);
  async function work(fn: () => Promise<void>, key = '') {
    if (busyRef.current || loading) return;
    busyRef.current = true;
    L(true);
    setBusyKey(key);
    E('');
    try {
      await fn();
    } catch (e) {
      E((e as Error).message);
    } finally {
      busyRef.current = false;
      L(false);
      setBusyKey('');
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
    submitCode: '账号授权码已提交',
    toggleAccount: '账号状态已更新',
    removeAccount: '账号已移除',
    cancel: '已请求停止本地任务',
    deleteGroup: '路由组已删除',
    settings: '偏好设置已保存',
    createBackup: '已创建安全配置备份',
    restoreBackup: '已从安全备份恢复配置',
  };
  function mutate(action: string, args: any = {}) {
    work(async () => {
      if (action === 'sync') showToast('如果页面显示「登录」，请点击一次，PrismGate 会自动检查同步结果。');
      const d = await api(action, args);
      if (action === 'attachArchive' || action === 'detachArchive') {
        if (!d) return;
        setArchive(action === 'attachArchive');
        setOffset(0);
        Q('');
        showToast(action === 'attachArchive' ? '已只读连接旧版作品库' : '已断开，旧版数据保持原样');
      }
      if (action === 'importProvider' && d?.id) {
        await reload();
        setPage(1, d.id, true);
        return;
      }
      const catalogData = await reload();
      if (action === 'restoreBackup' && catalogData?.settings?.theme) {
        setThemeMode(normalizeThemeMode(catalogData.settings.theme));
      }
      M('');
      if (
        action === 'install' ||
        action === 'uninstall' ||
        action === 'removeProvider' ||
        action === 'importProvider'
      )
        setPage(1);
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
      setEndpoint(rows.find((r: any) => r.id === id)?.baseUrl || state(target)?.defaultUrl || '');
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
  function mediaPreview(url: string, kind: 'image' | 'audio' | 'video', alt = '') {
    if (url.startsWith('data:' + kind + '/')) {
      if (kind === 'image') return <img src={url} alt={alt} />;
      if (kind === 'audio') return <audio src={url} controls className="w-full" />;
      return <video src={url} controls />;
    }
    try {
      const source = new URL(url);
      if (source.protocol === 'https:' && !source.username && !source.password) {
        return (
          <Button
            size="sm"
            onClick={() =>
              work(async () => {
                await api('openUrl', { url });
              })
            }
          >
            在浏览器打开 · {source.hostname}
          </Button>
        );
      }
    } catch {}
    return <small>此媒体无法直接预览</small>;
  }
  function openTaskDetail(id: string) {
    work(async () => {
      const detail = await api(archive ? 'archiveDetail' : 'taskDetail', { id });
      I(detail);
      M('任务与作品详情');
    });
  }
  function openModelTest(modelId: string) {
    I({ model: modelId });
    setTestResult(null);
    M('模型在线试运行');
  }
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
  const rows = Array.isArray(data) ? data : [];
  const jobs = rows.slice(0, page === 0 ? 5 : 50).map((x) => (
    <Row key={x.id} onClick={() => openTaskDetail(x.id)}>
      <span className="logo-box text-soft">
        <Icon i={2} size={16} />
      </span>
      <span className="fill">
        <b className="font-medium text-ink">{x.model || tr(x.kind)}</b>
        <br />
        <small className="font-mono text-muted">{x.id}</small>
        {x.uncertain && (
          <div role="status" className="text-warning">
            结果待确认，不要重新提交
          </div>
        )}
      </span>
      {!!x.pollable && ['queued', 'processing', 'running'].includes(x.status) && (
        <Button
          size="sm"
          disabled={loading}
          onClick={(e) => {
            e.stopPropagation();
            mutate('refreshTask', { id: x.id });
          }}
        >
          查询进度
        </Button>
      )}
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
  const visibleModels =
    mode === 'models'
      ? rows.filter(
          (x) =>
            match(x.id) &&
            (!ext || codeEnabled ||
              isHttpExt ||
              pack.capabilities.includes(
                pack.capabilities.includes('web')
                  ? x.id.split('/')[0].toLowerCase()
                  : x.category === 'audio'
                    ? 'speech'
                    : x.category,
              )),
        )
      : [];
  const endpointUrl = cat.apiPort ? 'http://127.0.0.1:' + cat.apiPort + '/v1' : '';
  function body() {
    if (details && !target) return <Empty>插件已移除</Empty>;
    if (ext && !ext.enabled && mode !== 'about') return <Empty>扩展已停用，请在使用说明中启用。</Empty>;
    switch (mode) {
      case 'overview':
        return (
          <>
            <div className="pad">
              {statGrid([
                [
                  '运行中',
                  online ? runningCount : '—',
                  online
                    ? cat.installed.length
                      ? `共 ${totalActivePlugins} 个活跃插件（${products.length} 官方 · ${enabledExtensions.length} 扩展）`
                      : `共 ${products.length} 个官方插件`
                    : '等待后台连接',
                ],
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
          <PluginsPage
            tab={tab}
            onTabChange={(n) => {
              T(n);
              Q('');
            }}
            query={q}
            onQueryChange={Q}
            filterAttention={filter}
            onToggleFilterAttention={() => F(!filter)}
            capFilter={capFilter}
            onCapFilterChange={setCapFilter}
            products={products}
            installed={cat.installed || []}
            community={cat.community || []}
            topic={cat.topic || []}
            topicUpdates={topicUpdates}
            services={services}
            online={online}
            loading={loading}
            busyKey={busyKey}
            usageByProduct={usageByProduct}
            tr={tr}
            renderLogo={(item, boxed = true) => logo(item, boxed)}
            onOpenPlugin={(id) => setPage(1, id, true)}
            onPowerAll={(op) =>
              confirm(
                op === 'start' ? '启动所有未运行的内置产品网关' : '停止所有运行中的产品网关（可能中断进行中任务）',
                'powerAll',
                { op },
              )
            }
            onPreview={(kind, specValue) => preview(kind, specValue)}
            onDiscover={(kind, silent) =>
              work(async () => {
                try {
                  await api('discover', { kind });
                  await reload();
                  if (kind === 'topic') {
                    api('checkTopicUpdates')
                      .then((res) => {
                        if (res) setTopicUpdates(normalizeTopicUpdates(res));
                      })
                      .catch(() => {});
                  }
                  if (!silent) showToast('目录已同步');
                } catch (e: any) {
                  if (!silent) throw e;
                }
              }, 'discover')
            }
          />
        );
      case 'accounts':
        if (target.adapter === 'node-stdio')
          return (
            <Panel>
              <div className="pad">
                <p>
                  本机代码插件 ·{' '}
                  {target.trusted ? '已授权，使用本地模型，无需账号' : '尚未授权。请核实来源后再运行。'}
                </p>
                <Button
                  onClick={() =>
                    mutate(target.trusted ? 'revokeProvider' : 'trustProvider', { id: target.id })
                  }
                >
                  {target.trusted ? '撤销信任' : '核对并授权'}
                </Button>
                {target.local && (
                  <Button
                    variant="danger"
                    onClick={() => confirm('卸载本地插件并撤销授权', 'removeProvider', { id: target.id })}
                  >
                    卸载
                  </Button>
                )}
              </div>
            </Panel>
          );
        return (
          <>
            <Group>
              <span>
                {target.name} · {canWebLogin ? '登录账号' : isHttpExt ? 'API Key 账号池' : `${target.family} 账号托管`}
              </span>
              <span className="text-muted font-mono">{rows.length}</span>
            </Group>
            {rows.map((x) => {
              const linkedProfile = x.profileId ? profiles.find((pr) => pr.id === x.profileId) : null;
              const isWebAcc = x.mode === 'web' || Boolean(x.profileId);
              const displayName = x.alias || x.identity || x.label;
              const identity = x.identity && !x.identity.includes('@') ? x.identity : x.identity && <AccountIdentity
                key={[target.id, x.id, x.profileId, x.identity, seq].join(':')}
                product={target.id} account={x} onError={showToast} />;
              return (
                <Row key={x.id}>
                  <span className="avatar">{String(displayName || '?')[0].toUpperCase()}</span>
                  <span className="fill">
                    <span className="r gap-1.5">
                      <b className="min-w-0 font-medium text-ink">{x.alias || identity || x.label}</b>
                      <Tag>{isWebAcc ? '网页会话' : 'API Key'}</Tag>
                    </span>
                    {x.alias && <small className="block">{identity || x.label}</small>}
                    {x.identity === null && isWebAcc && x.enabled !== false && (
                      <small className="block">未识别当前邮箱，请打开产品网页确认账号后刷新</small>
                    )}
                    {x.enabled !== false && x.statusReason && x.status !== 'ok' && (
                      <small className="block mt-1 text-warning">异常原因：{x.statusReason}</small>
                    )}
                    {isWebAcc && x.accountInfo && <AccountBenefits info={x.accountInfo} />}
                    {!x.accountInfo && linkedProfile?.lastKeepaliveAt && (
                      <small className="block">
                        上次续登：{new Date(linkedProfile.lastKeepaliveAt).toLocaleTimeString()}
                      </small>
                    )}
                  </span>
                  <Badge
                    value={x.enabled === false ? '已停用' : tr(x.status)}
                    tone={
                      x.enabled === false
                        ? 'neutral'
                        : ['ok', 'active', 'ready', 'valid', 'healthy'].includes(x.status)
                          ? 'success'
                          : x.status === 'verification'
                            ? 'warn'
                            : 'danger'
                    }
                  />
                  {isWebAcc && x.profileId && (
                    <Button size="sm" loading={busyKey === 'sync:' + x.profileId} disabled={loading} onClick={() => work(async () => {
                      await api('syncProfile', { product: target.id, id: x.profileId });
                      refresh(n => n + 1);
                      showToast('已刷新账号信息');
                    }, 'sync:' + x.profileId)}>刷新账号</Button>
                  )}
                  {isWebAcc && x.profileId && (
                    <Button size="sm" loading={busyKey === 'keepalive:' + x.profileId} disabled={loading} onClick={() => work(async () => {
                      const r = await api('keepaliveNow', { product: target.id, profileId: x.profileId });
                      await reload();
                      refresh(n => n + 1);
                      const first = r?.results?.[0];
                      showToast(first?.ok ? '该账号续登成功' : `续登异常：${first?.error || '请打开网页核对登录状态'}`);
                    }, 'keepalive:' + x.profileId)}>续登</Button>
                  )}
                  {isWebAcc && x.profileId ? (
                    <Button
                      size="sm"
                      onClick={() =>
                        work(async () => {
                          await api('openProfile', { product: target.id, id: x.profileId });
                        })
                      }
                    >
                      打开网页
                    </Button>
                  ) : isHttpExt && (
                    <Button size="sm" onClick={() => login(x.id, x.label)}>
                      更新密钥
                    </Button>
                  )}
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
                      isWebAcc && x.profileId
                        ? confirm('移除该网页账号并清除其独立浏览器登录数据', 'removeProfile', {
                            product: target.id,
                            id: x.profileId,
                          })
                        : confirm('从当前插件移除该账号', 'removeAccount', {
                            product: target.id,
                            id: x.id,
                          })
                    }
                  >
                    移除
                  </Button>
                </Row>
              );
            })}
            {data && rows.length === 0 && (ext || !profiles.length) && <Empty>尚未添加账号</Empty>}
            {canWebLogin && (() => {
              const syncedIds = new Set(rows.map((r) => r.profileId).filter(Boolean));
              const pendingProfiles = profiles.filter((pr) => !syncedIds.has(pr.id));
              return (
                <>
                  {profiles.some(pr => syncedIds.has(pr.id)) && <Group>
                    <span>网页账号使用独立会话，每 20 分钟自动检查并续登</span>
                    <span className="fill" />
                      <Button
                        size="sm"
                        loading={busyKey === 'keepaliveAll'}
                        disabled={loading}
                        onClick={() =>
                          work(async () => {
                            const r = await api('keepaliveNow', { product: target.id });
                            await reload();
                            refresh((x) => x + 1);
                            showToast(`全部续登完成：${r.ok}/${r.total} 个会话正常`);
                          }, 'keepaliveAll')
                        }
                      >
                        全部续登
                      </Button>
                  </Group>}
                  {pendingProfiles.map((x) => (
                    <Row key={x.id}>
                      <span className="fill">
                        <b className="font-medium text-ink">{x.label}</b>
                        <small className="block">{x.windowOpen ? '完成登录并返回产品页面后自动同步，成功后关闭登录窗口' : '登录尚未完成，可继续使用原来的独立窗口'}</small>
                      </span>
                      <Badge good={false} value={x.windowOpen ? '待登录' : '未完成'} />
                      <Button
                        size="sm"
                        onClick={() =>
                          work(async () => {
                            await api('openProfile', { product: target.id, id: x.id });
                            refresh(n => n + 1);
                          })
                        }
                      >
                        {x.windowOpen ? '查看窗口' : '继续登录'}
                      </Button>
                      {x.windowOpen && <Button
                        size="sm"
                        variant="primary"
                        onClick={() =>
                          work(async () => {
                            await api('syncProfile', { product: target.id, id: x.id });
                            await reload();
                            refresh(n => n + 1);
                            showToast('网页登录态已同步，模型可用性需单独验证');
                          })
                        }
                      >
                        同步登录态
                      </Button>}
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() =>
                          confirm('清除此待登录网页会话数据', 'removeProfile', {
                            product: target.id,
                            id: x.id,
                          })
                        }
                      >
                        移除
                      </Button>
                    </Row>
                  ))}
                </>
              );
            })()}
          </>
        );
      case 'models':
        return (
          <>
            <Toolbar>
              <SearchBox value={q} placeholder="搜索模型" onChange={Q} />
              <span className="fill" />
              <Button
                size="sm"
                loading={busyKey === 'refreshModels'}
                disabled={loading || !online}
                onClick={() =>
                  work(async () => {
                    const fresh = await api('refreshModels', { product: target.id });
                    U(fresh);
                    showToast(`已按当前账号刷新 ${Array.isArray(fresh) ? fresh.length : 0} 个模型`);
                  }, 'refreshModels')
                }
              >
                刷新模型
              </Button>
            </Toolbar>
            {data && !visibleModels.length && <Empty>没有匹配的模型</Empty>}
            {visibleModels.map((x) => {
              const tierInfo = modelTierMeta(x.requiredTier ?? x.tier);
              const isExhausted = x.quotaState === 'exhausted';
              const isLowQuota = x.quotaState === 'low';
              const hasEligibleCount = typeof x.eligibleAccountCount === 'number';
              const hasTotalCount = typeof x.totalAccountCount === 'number';
              const noEligibleAccount = hasEligibleCount && x.eligibleAccountCount === 0;
              const isUnavailable = isExhausted || noEligibleAccount;
              const disabledReason =
                x.unavailableReason ||
                (isExhausted ? '当前无可用账号或额度已耗尽' : '当前无可用账号或额度已耗尽');
              return (
                <Row key={x.id}>
                  {logo(target)}
                  <span className="fill min-w-0 text-xs text-ink">
                    <span className="inline-flex items-center gap-1.5 flex-wrap">
                      <span>{x.title || x.id}</span>
                      {tierInfo && (
                        <span
                          className={
                            'inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium border ' +
                            tierInfo.className
                          }
                        >
                          {tierInfo.label}
                        </span>
                      )}
                    </span>
                    {x.input && (
                      <small className="block text-muted">
                        {x.id} · 输入{x.input} · 超时 {x.timeoutSeconds} 秒
                      </small>
                    )}
                  </span>
                  {x.source === 'live' && <Tag accent>实时发现</Tag>}
                  {x.offline && (
                    <Tag>{x.computePlan ? (x.notebookUrl ? '需初始化' : 'CLI 未绑定') : '未连接'}</Tag>
                  )}
                  {x.computeTier && <Tag>{x.computeTier}</Tag>}
                  {isExhausted ? (
                    <Badge tone="danger" value="额度耗尽" />
                  ) : isLowQuota ? (
                    <Badge tone="warn" value="额度紧张" />
                  ) : null}
                  {hasEligibleCount && (
                    <Badge
                      tone={noEligibleAccount ? 'danger' : 'neutral'}
                      value={
                        hasTotalCount
                          ? `${x.eligibleAccountCount}/${x.totalAccountCount} 账号可用`
                          : `${x.eligibleAccountCount} 账号可用`
                      }
                    />
                  )}
                  <Tag>{tr(x.category)}</Tag>
                  {x.notebookUrl && x.offline ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        U(null);
                        T(2);
                      }}
                    >
                      查看部署说明
                    </Button>
                  ) : (
                    !x.offline && (
                      <Button
                        size="sm"
                        disabled={isUnavailable}
                        title={isUnavailable ? disabledReason : undefined}
                        className={isUnavailable ? 'opacity-50 cursor-not-allowed' : undefined}
                        onClick={() => openModelTest(x.id)}
                      >
                        试运行
                      </Button>
                    )
                  )}
                  {!x.offline && (
                    <Button
                      size="sm"
                      onClick={() => {
                        R(target.id + '/' + x.id);
                        setPage(2);
                      }}
                    >
                      路由预检
                    </Button>
                  )}
                </Row>
              );
            })}
          </>
        );
      case 'about': {
        const availableUpdate = findCommunityUpdate(ext?.current, cat.community || []);
        return (
          <PluginAboutView
            key={[target.id, pack.version, pack.bundleSha256, pack.commit].join(':')}
            target={target}
            pack={pack}
            ext={ext}
            serviceState={state(p)}
            logo={logo(pack.icon ? pack : target)}
            tr={tr}
            rows={rows}
            availableUpdate={availableUpdate}
            onCheckPrerequisites={() => api('checkPrerequisites', { product: pack.id })}
            renderProfileGuide={(g) => (
              <ProfileGuide key={target.id} product={target.id} guide={g} rows={rows} onError={showToast} />
            )}
            onOpenUrl={async (url) => {
              try {
                await api('openUrl', { url });
                showToast('已在浏览器打开链接');
              } catch (e: any) {
                E(e.message);
              }
            }}
            onRevealFile={async (filePath) => {
              try {
                await api('revealFile', { path: filePath });
                showToast('已在资源管理器定位文件，路径已复制');
              } catch (e: any) {
                E(e.message);
              }
            }}
            onCopy={copyText}
            onAction={{
              toggle: () => mutate('toggle', { id: product }),
              upgrade: () => availableUpdate && preview(availableUpdate.kind, availableUpdate.spec),
              reload: () =>
                pack.kind === 'example'
                  ? preview('example')
                  : pack.kind === 'folder'
                    ? preview('folder')
                    : install(pack.kind === 'git' ? 1 : 0, pack.source),
              rollback: () =>
                ext?.previous && confirm('回滚到 ' + ext.previous.version, 'rollback', { id: product }),
              uninstall: () => confirm('卸载扩展并清除回滚记录', 'uninstall', { id: product }),
              manageAuth: () => T(0),
              power: () =>
                confirm(state(p)?.running ? '停止服务可能中断任务' : '启动服务', 'power', {
                  product,
                  op: state(p)?.running ? 'stop' : 'start',
                }),
            }}
          />
        );
      }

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
                      loading={busyKey === 'route'}
                      disabled={!model || loading}
                      onClick={() => work(async () => U(await api('route', { model, session: sessionId })), 'route')}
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
          <TasksPage
            q={q}
            archive={archive}
            hasArchive={Boolean(cat.hasArchive)}
            offset={offset}
            rowsLength={rows.length}
            loading={loading}
            jobs={jobs}
            onQuery={(value) => {
              Q(value);
              setOffset(0);
            }}
            onToggleArchive={() => {
              setArchive(!archive);
              Q('');
              setOffset(0);
            }}
            onAttachArchive={() => mutate('attachArchive')}
            onDetachArchive={() => mutate('detachArchive')}
            onOffset={setOffset}
          />
        );
      case 'usage':
        return (
          <StatsPage
            days={days}
            archive={archive}
            hasArchive={Boolean(cat.hasArchive)}
            data={data}
            tr={tr}
            onDays={setDays}
            onToggleArchive={() => setArchive(!archive)}
          />
        );
      case 'keys':
        return (
          <AccessPage
            endpointUrl={endpointUrl}
            loaded={Boolean(data)}
            rows={rows}
            onCreateKey={() => {
              V('');
              M('创建子密钥');
            }}
            onCopyEndpoint={() => copyText(endpointUrl, '接口地址已复制')}
            onRevoke={(id) => confirm('撤销此客户端授权', 'revoke', { id })}
          />
        );
      case 'settings':
        return (
          <SettingsPage
            nav={nav}
            settings={cat.settings}
            themeMode={themeMode}
            backups={backups}
            products={products}
            logService={logService}
            logText={logText}
            diagnostics={diagnostics}
            diagLoading={diagLoading}
            loading={loading}
            cacheStats={cacheStats}
            cacheBusy={cacheBusy}
            storage={{
              report: storageReport,
              busy: storageBusy,
              onInspect: () => {
                if (storageBusy) return;
                setStorageBusy('inspect');
                E('');
                api('storageInspect')
                  .then((res) => {
                    setStorageReport(res);
                    showToast('存储空间统计已更新');
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onCleanCaches: () => {
                if (storageBusy) return;
                setStorageBusy('caches');
                E('');
                api('storageCleanCaches')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`安全缓存清理完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onCleanOrphans: () => {
                if (storageBusy) return;
                setStorageBusy('orphans');
                E('');
                api('storageCleanOrphans')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`孤儿分区清理完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onCleanAssets: () => {
                if (storageBusy) return;
                setStorageBusy('assets');
                E('');
                api('storageCleanAssets')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`过期资产清理完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onMaintainDb: () => {
                if (storageBusy) return;
                setStorageBusy('db');
                E('');
                api('storageMaintainDb')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`数据库优化完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
            }}
            onChangeTheme={changeTheme}
            onChangeSettings={(next) => mutate('settings', next)}
            onCreateBackup={() => mutate('createBackup')}
            onRestoreBackup={(id) =>
              confirm('恢复此安全备份（仅恢复偏好设置与路由组，不覆盖账号凭据与子密钥）', 'restoreBackup', {
                id,
              })
            }
            onRunDiagnostics={() => {
              if (diagLoading) return;
              setDiagLoading(true);
              E('');
              api('diagnostics')
                .then((res) => {
                  setDiagnostics(res);
                  showToast('系统诊断已完成');
                })
                .catch((e) => E((e as Error).message))
                .finally(() => setDiagLoading(false));
            }}
            onChangeLogService={setLogService}
            onRefreshLog={() => refresh((x) => x + 1)}
            onRefreshCache={() => {
              if (cacheBusy) return;
              setCacheBusy(true);
              api('cacheStats')
                .then((res) => setCacheStats(res))
                .catch((e) => E((e as Error).message))
                .finally(() => setCacheBusy(false));
            }}
            onClearCache={(includeLogs) => {
              if (cacheBusy) return;
              setCacheBusy(true);
              E('');
              api('clearCache', { includeLogs })
                .then((res) => {
                  setCacheStats(res);
                  const freed = Number(res?.freedBytes || 0);
                  showToast(freed > 0 ? `已清理缓存，释放 ${freed} 字节` : '缓存已清理');
                })
                .catch((e) => E((e as Error).message))
                .finally(() => setCacheBusy(false));
            }}
          />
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
              {runningCount}/{totalActivePlugins}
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
          <ThemeToggle compact value={resolveTheme(themeMode)} onChange={changeTheme} />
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
            {mode === 'plugins' && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    work(async () => {
                      await api('openUrl', {
                        url: 'https://github.com/prismgate-dev/PrismGate/blob/main/docs/plugin-development.md',
                      });
                      showToast('已在浏览器打开插件开发指南');
                    })
                  }
                >
                  开发指南 ↗
                </Button>
                <Button variant="primary" onClick={() => install()}>
                  <Icon i={5} size={14} />
                  安装插件
                </Button>
              </>
            )}
            {details && (!ext || codeEnabled) && p && p.accountDriver !== 'none' && state(p) && (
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
            {mode === 'accounts' && isHttpExt && (
              <Button variant={canWebLogin ? 'default' : 'primary'} disabled={!online || (ext && !ext.enabled)} onClick={() => login()}>
                添加 API Key
              </Button>
            )}
            {mode === 'accounts' && canWebLogin && (
              <Button variant="primary" loading={busyKey === 'quickLogin'} disabled={!online || loading} onClick={() => work(async () => {
                showToast('请在独立窗口完成登录，账号同步成功后窗口会自动关闭');
                await api('quickAddProfile', { product: target.id });
                refresh(n => n + 1);
              }, 'quickLogin')}>一键网页登录</Button>
            )}
          </PageHeader>
          {details && (
            <Tabs
              items={['登录账号', '模型能力', '使用说明']}
              index={tab}
              on={(i) => {
                if (i === tab) return;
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
            <LoadingState label="正在读取本机数据…" />
          ) : (
            body()
          )}
        </div>
        <footer>
          <span className="fill">
            {products.length} 个官方 · {cat.installed.length} 个扩展
            {online
              ? ` · ${runningCount}/${totalActivePlugins} 运行中 · ${totalReadyAccounts}/${totalAccounts} 可用账号`
              : ''}
          </span>
          <span className="inline-flex items-center gap-1.5">
            {loading ? (
              <>
                <Spinner size={12} />
                <span>正在处理…</span>
              </>
            ) : (
              'PrismGate · 本机工作区'
            )}
          </span>
        </footer>
      </div>
      <Toast message={toast} />
      <AppModals
        modal={modal}
        close={() => M('')}
        spec={spec}
        setSpec={V}
        q={q}
        setQ={Q}
        src={src}
        setSrc={A}
        info={info}
        target={target}
        endpoint={endpoint}
        setEndpoint={setEndpoint}
        secretInput={secretInput}
        setSecretInput={setSecretInput}
        testPrompt={testPrompt}
        setTestPrompt={setTestPrompt}
        testResult={testResult}
        loading={loading}
        err={err}
        setErr={E}
        nav={nav}
        glyph={glyph}
        products={products}
        match={match}
        tr={tr}
        state={state}
        logo={logo}
        mediaPreview={mediaPreview}
        fetchMediaPreview={(args) => api('fetchMediaPreview', args)}
        onOpenUrl={(url) =>
          work(async () => {
            await api('openUrl', { url });
          })
        }
        setPage={setPage}
        mutate={mutate}
        preview={preview}
        copyText={copyText}
        runTestModel={() =>
          work(async () => {
            const res = await api('testModel', {
              product: target.id,
              model: info.model,
              prompt: testPrompt.trim(),
            });
            setTestResult(res);
          })
        }
      />
    </section>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
