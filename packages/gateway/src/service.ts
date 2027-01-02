import { isDeepStrictEqual } from 'node:util';
import {
  buildSkillBundleInfo,
  linkAgentSkill,
  linkAllDetectedSkills,
  removeAgentMcp,
  resolveDefaultLibraryRoot,
  syncAgentMcp,
  syncAllDetectedMcp,
  unlinkAgentSkill,
} from './agent-skills.js';
import { redactDiagnostics, redactText } from './redaction.js';
import { analytics } from './analytics.js';
import { archivePath, archiveRows, archiveDetail, withArchive } from './archive.js';
import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { validatePrerequisites } from './code-bundle.js';
import {
  installPrerequisite,
  probePrerequisites,
  type PrerequisiteDecl,
} from './prerequisite-manager.js';
import {
  products,
  migrateLegacyOfficialPlugins,
  preview,
  discover,
  checkGitHubTopicUpdates,
  fetchPluginRemoteVersions,
  verifyGitHubRepoTransfer,
  recordUninstalledPlugin,
  clearUninstalledPlugin,
} from './packages.js';
import { getAppVersion } from './app-updater.js';
import { diffPermissions, extractChangelogRange, fetchGitHubCompareSummary } from './changelog.js';
import { createStorageManager } from './storage-manager.js';
import { executor, resultText, parseBackupPayload, resolveBackupPath } from './executor.js';
import { HealthTracker } from './health.js';
import { formatUnavailableReason, rankAccounts } from './entitlements.js';
// @ts-expect-error SDK 校验模块没有独立的 .d.mts 声明
import { mergeAccountMeta, publicAccountMeta, resolvePluginConfig, validateAccountMeta, validateDeclarativeManifestFields, validatePanelSchema } from '../../plugin-sdk/validation.mjs';
import { router, fetchHttpModels, sendAsset } from './routes.js';
import { localProviders } from './local-providers.js';
import { PluginHost } from './plugin-host.js';
import { PluginEventBus } from './event-bus.js';
import {
  createCodeInstaller,
  assertHostVersion,
  recheckInstalled,
  extractGitHubRepo,
  reconcileStagedOrphans,
  samePluginSource,
  SOURCE_CONFLICT_REPO_ERROR,
} from './code-install.js';
import { contributionSummary, createPluginRegistry, isOfficialOverridePackage, resolveCatalogView } from './plugin-registry.js';
import {
  createDevPluginWatcher,
  loadDevPlugins,
  readDevPluginDir,
  type DevPluginMount,
  type DevPluginWatcher,
} from './dev-plugins.js';
import { fetchMediaPreview, mediaMime } from './media-preview.js';
import {
  type HookStage,
  CORE_PLUGINS,
  validateCorePluginConfig,
  resolveCorePluginConfig,
  WORKSPACE_PROFILES,
  createPluginKernel,
  resolveCorePluginStates,
} from './core-plugins.js';

const home = process.env.PRISMGATE_NEXT_HOME || path.resolve(__dirname, '../.runtime');
fs.mkdirSync(home, { recursive: true, mode: 0o700 });

function isPidAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

const serviceLockPath = path.join(home, 'service.lock.sqlite');
let serviceLockDb: DatabaseSync | null = null;

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function releaseServiceLock() {
  if (!serviceLockDb) return;
  try {
    serviceLockDb.exec('ROLLBACK');
  } catch {}
  try {
    serviceLockDb.close();
  } catch {}
  serviceLockDb = null;
}

function acquireServiceLock() {
  const waitMs = Number(process.env.PRISMGATE_LOCK_WAIT_MS);
  const deadline = Date.now() + (Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 8000);
  let lastError: unknown;
  while (Date.now() <= deadline) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(serviceLockPath);
      db.exec('PRAGMA busy_timeout=0');
      db.exec('BEGIN EXCLUSIVE');
      serviceLockDb = db;
      return;
    } catch (error) {
      lastError = error;
      try {
        db?.close();
      } catch {}
      sleepSync(200);
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError || '');
  throw new Error(`后台服务已在运行或单例锁暂不可用${detail ? `：${detail}` : ''}`);
}

try {
  acquireServiceLock();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
const db = new DatabaseSync(path.join(home, 'gate.sqlite'));
db.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
const read = (id: string) =>
  JSON.parse(String(db.prepare('SELECT value FROM config WHERE id=?').get(id)?.value || 'null'));
function save(id: string, value: any) {
  db.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run(id, JSON.stringify(value));
}

function getHttpPlugin(installed: Record<string, any>, id: string) {
  const entry = installed[id];
  if (entry?.current?.runtime?.type === 'openai-http') return entry;
  return null;
}

function httpAccounts(
  pluginId: string,
): { id: string; label: string; apiKey: string; baseUrl?: string; enabled: boolean; revision?: string; meta?: Record<string, string> }[] {
  return read('ext-accounts/' + pluginId) || [];
}

function saveHttpAccounts(pluginId: string, list: any[]) {
  savePluginState('ext-accounts/' + pluginId, list);
}

function summarizeHttpAccounts(list: any[]) {
  const total = list.length;
  if (!total) return { total: 0, ready: 0, warn: 0, disabled: 0, state: 'missing', summary: '未登录' };
  const ready = list.filter((x) => x.enabled !== false).length;
  const disabled = total - ready;
  return {
    total,
    ready,
    warn: 0,
    disabled,
    state: ready > 0 ? 'ok' : 'warn',
    summary: `${ready}/${total} 可用`,
  };
}

function redactProxyUrl(raw?: string): { masked: string | null; valid: boolean } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { masked: null, valid: true };
  try {
    const u = new URL(trimmed);
    const valid = ['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(
      u.protocol,
    );
    if (u.username || u.password) {
      u.username = '***';
      u.password = '***';
    }
    return { masked: u.toString(), valid };
  } catch {
    return { masked: trimmed.replace(/:\/\/[^/@]+@/, '://***:***@'), valid: false };
  }
}

const pluginsRoot = process.env.PRISMGATE_PLUGINS_DIR
  ? path.resolve(process.env.PRISMGATE_PLUGINS_DIR)
  : path.resolve(__dirname, '../../plugins');
const workspaceRoot = path.dirname(pluginsRoot);
const kernel = createPluginKernel();
const protectedKeys = new Set([
  'accountId', 'accountVersion', 'quote', 'idempotencyKey', 'billing',
  'accountIds', 'accountOptions', 'model', 'requestId', '__proto__', 'prototype', 'constructor',
]);

// 只合并正文补丁，宿主拥有路由、身份、计费凭据与原始请求。禁止替换含受保护字段的父节点。
function mergeBody(original: any, patch: any): any {
  if (Array.isArray(patch)) {
    if (original != null && !Array.isArray(original)) return original;
    const merged = [...(original ?? [])];
    patch.forEach((value, i) => { merged[i] = mergeBody(merged[i], value); });
    return merged;
  }
  if (!patch || typeof patch !== 'object') return original && typeof original === 'object' ? original : patch;
  if (Array.isArray(original)) return original;
  const merged = original && typeof original === 'object' ? { ...original } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (!protectedKeys.has(key)) merged[key] = mergeBody(merged[key], value);
  }
  return merged;
}

function mountMiddleware(id: string, declaration?: { hooks: HookStage[]; order: number }) {
  kernel.unmount(id);
  if (!declaration) return;
  let resumeAt = 0;
  kernel.mount({
    id,
    apply(ctx) {
      for (const hook of declaration.hooks) {
        ctx.hook(hook, async (payload, next) => {
          if (Date.now() < resumeAt) return next();
          try {
            const { product, kind, model, body, accountId } = payload.request;
            const response = await pluginHost.invokeMiddleware(id, hook, {
              action: payload.action, request: { product, kind, model, body, accountId },
              ...(payload.result && { result: { status: payload.result.status, body: payload.result.body } }),
              ...(payload.error && { error: payload.error }),
            });
            const key = hook === 'post-generate' ? 'result' : 'request';
            const patch = response?.[key]?.body;
            if (hook !== 'on-task-error' && patch && typeof patch === 'object' && !Array.isArray(patch) &&
                payload[key]?.body && !(key === 'request' && payload.request.quote)) {
              payload[key] = { ...payload[key], body: mergeBody(payload[key].body, patch) };
            }
          } catch (error) {
            resumeAt = Date.now() + 30000;
            pluginHost.appendLog(id, { level: 'warn', source: 'rpc', method: 'middleware/invoke',
              message: '中间件执行失败，暂停 30 秒：' + (error as Error).message });
          }
          return next();
        }, declaration.order);
      }
    },
  });
}

const pluginHost = new PluginHost({
  onMiddleware: mountMiddleware,
  pluginsRoot,
  home,
  read,
  save: savePluginState,
  contributions: currentContributions,
  onReload: (id) => {
    if (process.env.PRISMGATE_DEV === '1') {
      process.stderr.write(`[plugin-hot-reload] reloaded ${id}\n`);
    }
  },
});
const eventBus = new PluginEventBus({
  entries: () => pluginHost.eventSubscribers(),
  invoke: (id, event, signal) => pluginHost.invokeEvent(id, event, signal),
  onError: (id, type, timeout) => pluginHost.appendLog(id, {
    level: 'warn', source: 'rpc', method: 'onEvent', message: `事件 ${type} 处理${timeout ? '超时' : '失败'}`,
  }),
});

function savePluginState(key: string, value: any, source?: string) {
  if (!key.startsWith('ext-accounts/')) {
    save(key, value);
    return;
  }
  const pluginId = key.slice('ext-accounts/'.length);
  const previous = read(key);
  if (isDeepStrictEqual(previous ?? [], value)) return;
  save(key, value);
  // 只通知来源，不转发账号、标签、会话、上游响应或用户输入。
  eventBus.publish('account.changed', { pluginId }, source);
  const quotas = (rows: any) => JSON.stringify(Array.isArray(rows) ? rows.flatMap(row => {
    const info = row?.accountInfo ?? row;
    return [info?.quotaState, info?.quota, info?.quotas, info?.credits, info?.tokens, info?.metrics]
      .filter(v => v !== undefined);
  }) : []);
  if (quotas(previous) !== quotas(value)) eventBus.publish('quota.changed', { pluginId }, source);
}
const local = localProviders(home, pluginHost, read, save);
const {
  codeDir,
  prevCodeDir,
  historyDir,
  installCode: installPackage,
  rollbackCode: rollbackPackage,
  installOfficialOverride,
  restoreBuiltin,
  rollbackToVersion,
} = createCodeInstaller({
  home, pluginHost, products, saveCodeVersion, saveOverrideVersion,
});
async function rollbackDeclarative(id: string, installed: Record<string, any>) {
  const { current, previous } = installed[id];
  if (current.runtime?.baseUrl !== previous.runtime?.baseUrl && httpAccounts(id).length)
    throw Error('请先移除旧地址的账号');
  ensureThemeAvailable(previous, installed);
  await rollbackPackage(id, installed);
  if (previous.theme?.id !== current.theme?.id) resetTheme(current);
  return true;
}
const builtinIds = products.map((p) => p.id);
function getRemovedBuiltins(): string[] {
  const raw = read('removed-builtins');
  return Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === 'string' && builtinIds.includes(x))
    : [];
}
function saveRemovedBuiltins(idsList: string[]) {
  save('removed-builtins', Array.from(new Set(idsList.filter((x) => builtinIds.includes(x)))));
}
const persistedPlugins = read('plugins') || {};
const persistedOverrides = read('overrides') || {};
try {
  reconcileStagedOrphans(home, { ...persistedPlugins, ...persistedOverrides });
} catch {
  // 保守对账异常不阻塞网关启动
}
let cleanedLegacyPlugins = false;
for (const id of Object.keys(persistedPlugins)) {
  if (builtinIds.includes(id) && !Object.hasOwn(persistedOverrides, id)) {
    delete persistedPlugins[id];
    cleanedLegacyPlugins = true;
  }
}
if (cleanedLegacyPlugins) {
  save('plugins', persistedPlugins);
}
for (const [key, records] of [['plugins', persistedPlugins], ['overrides', persistedOverrides]] as const) {
  let changed = false;
  for (const [id, record] of Object.entries<any>(records)) {
    if (!record?.current || record.current.id !== id) continue;
    const { hostCompatible, hostCompatReason } = record.current;
    const enabled = record.enabled;
    const hasBundle = record.current.codePlugin || record.current.bundleSha256;
    const dir = hasBundle && /^[a-z][a-z0-9-]{1,62}$/.test(id) ? codeDir(id) : undefined;
    recheckInstalled(record, dir);
    if (hostCompatible !== record.current.hostCompatible || hostCompatReason !== record.current.hostCompatReason ||
        enabled !== record.enabled) changed = true;
    if (record.current.hostCompatible === false) pluginHost.appendLog(id, {
      level: 'error', source: 'lifecycle', message: record.current.hostCompatReason,
    });
  }
  if (changed) save(key, records);
}
for (const [id, record] of Object.entries<any>(persistedPlugins)) {
  if (builtinIds.includes(id)) continue;
  if (!record?.enabled || !record.current?.codePlugin || record.current.id !== id) continue;
  try {
    const dir = codeDir(id);
    if (fs.lstatSync(dir).isDirectory()) pluginHost.registerExternal(record.current, dir);
  } catch { console.error('社区插件目录不可用', id); }
}
async function restorePersistedOverrides() {
  const removedSet = new Set(getRemovedBuiltins());
  for (const [id, record] of Object.entries<any>(read('overrides') || {})) {
    if (removedSet.has(id)) continue;
    if (record?.enabled === false || !record?.current?.codePlugin || record.current.id !== id) continue;
    if (!isOfficialOverridePackage(record.current.packageName, id, builtinIds)) continue;
    try {
      const dir = codeDir(id);
      if (fs.lstatSync(dir).isDirectory()) await pluginHost.registerOverride(record.current, dir);
    } catch {
      console.error('官方热覆盖目录不可用', id);
    }
  }
}

const devMounts = new Map<string, DevPluginMount>();
let devWatcher: DevPluginWatcher | null = null;
const deferredReloads = new Map<string, NodeJS.Timeout>();
function devMountRecords(): Record<string, { current: Record<string, any>; enabled: boolean }> {
  const out: Record<string, { current: Record<string, any>; enabled: boolean }> = {};
  for (const [id, mount] of devMounts.entries()) {
    out[id] = { current: mount.item, enabled: true };
  }
  return out;
}
function currentContributions() {
  const view = resolveCatalogView({
    builtins: products, installed: read('plugins'), overrides: read('overrides'),
    devMounts: devMountRecords(), removedBuiltins: getRemovedBuiltins(),
  });
  return contributionSummary(view.entries);
}
async function reloadDevPluginById(id: string, opts?: { skipIfUnchanged?: boolean }) {
  const oldMount = devMounts.get(id);
  if (!oldMount) throw Error('该插件未处于本地开发挂载模式');
  const fresh = readDevPluginDir(oldMount.dir, products);
  if (fresh.id !== id) throw Error('本地开发插件标识已变更，请重启服务重新挂载');
  if (
    opts?.skipIfUnchanged &&
    fresh.item.bundleSha256 &&
    oldMount.item.bundleSha256 === fresh.item.bundleSha256 &&
    oldMount.item.version === fresh.item.version
  ) {
    return {
      id,
      version: fresh.item.version,
      dir: fresh.dir,
      reloadedAt: oldMount.loadedAt,
      skipped: true,
    };
  }
  ensureThemeAvailable(fresh.item, read('plugins') ?? {});
  pluginHost.assertCanReplace(id);
  if (!fresh.item.codePlugin) {
    await pluginHost.unregisterExternal(id);
  } else if (fresh.isOfficialMatch) {
    await pluginHost.registerOverride(fresh.item, fresh.dir);
    clearAccountModelCache(id);
    await pluginHost.loadOne(id, true);
  } else {
    pluginHost.registerExternal(fresh.item, fresh.dir);
    if (isProvider(fresh.item)) clearAccountModelCache(id);
    await pluginHost.loadOne(id, true);
  }
  devMounts.set(id, fresh);
  return {
    id,
    version: fresh.item.version,
    dir: fresh.dir,
    reloadedAt: fresh.loadedAt,
    skipped: false,
  };
}
async function mountDevPlugins() {
  const loaded = loadDevPlugins({
    builtinProducts: products,
    envValue: process.env.PRISMGATE_DEV_PLUGINS,
    workspaceRoot,
  });
  for (const [id, mount] of loaded.entries()) {
    try {
      ensureThemeAvailable(mount.item, persistedPlugins);
      if (!mount.item.codePlugin) {
        if (pluginHost.has(id)) await pluginHost.unregisterExternal(id);
      } else if (mount.isOfficialMatch) {
        await pluginHost.registerOverride(mount.item, mount.dir);
      } else {
        if (pluginHost.has(id)) {
          await pluginHost.unregisterExternal(id);
        }
        pluginHost.registerExternal(mount.item, mount.dir);
      }
      devMounts.set(id, mount);
    } catch (error) {
      console.warn('[dev-plugins] 挂载开发插件失败:', id, redactText((error as Error)?.message || String(error)));
    }
  }
}

function isProvider(manifest: any) {
  return !manifest?.pluginKind || manifest.pluginKind === 'provider';
}

function clearAccountModelCache(id: string) {
  const key = 'ext-accounts/' + id;
  const accounts = read(key);
  if (Array.isArray(accounts)) {
    for (const account of accounts) {
      if (!account || typeof account !== 'object') continue;
      delete account.cachedModels;
      delete account.modelsUpdatedAt;
      delete account.discoveryRevision;
    }
    save(key, accounts);
  }
}

// 插件切换和清除旧代码生成的模型缓存必须一起提交，保留账号和登录态。
function saveCodeVersion(id: string, installed: any) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (isProvider(installed[id]?.current)) clearAccountModelCache(id);
    save('plugins', installed);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function saveOverrideVersion(id: string, overrides: any) {
  db.exec('BEGIN IMMEDIATE');
  try {
    clearAccountModelCache(id);
    save('overrides', overrides);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const health = new HealthTracker();
function coreDefinition(input: unknown) {
  const id = typeof input === 'string' ? input.trim() : '';
  const def = CORE_PLUGINS.find(p => p.id === id);
  if (!def) throw Error('未知的内置功能插件');
  return def;
}

function coreConfig(id: string) {
  return resolveCorePluginConfig(coreDefinition(id), read('core-plugin-config/' + id));
}

function coreStates(map = read('core-plugins')) {
  const configs = Object.fromEntries(CORE_PLUGINS.map(({ id }) => [id, read('core-plugin-config/' + id)]));
  return resolveCorePluginStates(map, configs);
}

{
  const savedCorePlugins: Record<string, boolean> = read('core-plugins') || {};
  for (const def of CORE_PLUGINS) {
    const enabled =
      typeof savedCorePlugins[def.id] === 'boolean' ? savedCorePlugins[def.id] : def.defaultEnabled;
    if (enabled) kernel.mount(def);
  }
}
const storageManager = createStorageManager({
  userDataDir: process.env.PRISMGATE_USER_DATA_DIR || path.dirname(home),
  serviceDir: home,
});
const execute = executor(home, pluginHost, read, health);
// jobs 仅持久化提示词和结果，执行期间还需保护请求体里的输入资产。
const executing = new Set<{ body: unknown }>();
let held = 0;
let closing = false;
async function trackBusy<T>(work: () => Promise<T>): Promise<T> {
  held++;
  try {
    if (closing) throw Error('网关正在停止，请稍后重试');
    return await work();
  } finally {
    held = Math.max(0, held - 1);
  }
}
const gateway = Object.assign(async (action: string, args: any = {}, chunk?: (data: Buffer) => void) => {
  let terminal: 'task.finished' | 'task.failed' | undefined;
  const report = (id: string, event: 'task.started' | 'task.finished' | 'task.failed') => {
    if (event !== 'task.started') terminal = event;
    eventBus.publish(event, { requestId: id, taskId: id });
  };
  if (action === 'models' || action === 'refreshModels') return trackBusy(() => execute(action, args, chunk, report));
  if (action !== 'execute' && action !== 'refreshTask') return execute(action, args, chunk, report);
  if (closing) return { status: 503, body: { error: '网关正在停止，请稍后重试' } };
  let current = action === 'refreshTask' ? execute.refreshRequest(args.id, args.port) : args;
  const request = { body: current.originalBody ?? current.body };
  executing.add(request);
  try {
    // 轮询不再走生成前钩子。只有成功写入终态的调用才执行完成/失败钩子。
    if (!current.task) {
      for (const stage of ['pre-route', 'pre-generate'] as const) {
        const payload = await kernel.runHook(stage, { action: 'execute', request: current });
        current = payload.request;
      }
    }
    let result;
    try {
      result = await execute('execute', current, chunk, report);
    } catch (error) {
      if (terminal === 'task.failed')
        await kernel.runHook('on-task-error', { action: 'execute', request: current, error: '任务执行异常' });
      throw error;
    }
    const payload = { action: 'execute', request: current, result };
    if (terminal === 'task.failed')
      await kernel.runHook('on-task-error', { ...payload, error: '任务执行失败' });
    if (terminal === 'task.finished')
      result = (await kernel.runHook('post-generate', payload))?.result ?? result;
    if (action === 'refreshTask') {
      if (result.status >= 400) throw Error('暂未获取到上游状态，请稍后重试');
      return true;
    }
    return result;
  } finally {
    executing.delete(request);
  }
}, execute, {
  hold() { held++; },
  release() { held = Math.max(0, held - 1); },
  busy() { return Math.max(held, executing.size); },
  closing() { return closing; },
});

function pluginHasOpenJobs(product: string) {
  const file = path.join(home, 'tasks.db');
  if (!fs.existsSync(file)) return false;
  try {
    const tasks = new DatabaseSync(file, { readOnly: true });
    try {
      return Boolean(tasks.prepare(
        `SELECT 1 FROM jobs WHERE product=? AND (
          status IN ('submitting','queued','running','processing')
          OR (status='unknown' AND remote IS NOT NULL AND remote != '')
        ) LIMIT 1`,
      ).get(product));
    } finally {
      tasks.close();
    }
  } catch {
    return true;
  }
}

function scanActiveJobs(collect?: (value: unknown) => void, automatic = false) {
  const tasks = new DatabaseSync(path.join(home, 'tasks.db'), { readOnly: true });
  try {
    const active = "FROM jobs WHERE status IN ('submitting','queued','running','processing')";
    // 只放宽自动缓存维护。无人查询的远端任务仍可恢复，其输入资产继续受保护。
    if (automatic) {
      const cutoff = Date.now() / 1000 - 24 * 60 * 60;
      return Boolean(tasks.prepare('SELECT 1 ' + active +
        " AND (status!='processing' OR coalesce(updated,created,0)>=?) LIMIT 1").get(cutoff));
    }
    if (!collect) return Boolean(tasks.prepare('SELECT 1 ' + active + ' LIMIT 1').get());
    let found = false;
    for (const job of tasks.prepare('SELECT prompt, result ' + active).iterate()) {
      found = true;
      collect(job.prompt);
      collect(job.result);
    }
    return found;
  } finally {
    tasks.close();
  }
}

function activeAssetIds() {
  const ids = new Set<string>();
  function collect(value: unknown) {
    for (const match of String(value ?? '').matchAll(/(?:\/assets\/|["']asset_?id["']\s*:\s*["'])([\w.-]+)/gi))
      ids.add(match[1]);
  }
  for (const request of executing) collect(JSON.stringify(request.body));
  scanActiveJobs(collect);
  return ids;
}
const routes = router(gateway, read, save, health, id => pluginHost.has(id), () => kernel.isMounted('core.routes'));
let apiPort = 0;
let previewPort = 0;
let apiAvailable = false;
let apiListenError = '';
let requestShutdown: (() => Promise<void>) | null = null;
const streams = new Map<string, { file: string; mime: string; until: number }>();
async function previewMedia(a: any) {
  const found = await gateway('previewAsset', { url: a.url, kind: a.kind, taskId: a.taskId, port: apiPort });
  if (!found) return fetchMediaPreview(a, { proxyUrl: read('settings')?.proxyUrl || undefined });
  if (found.error) return found;
  const [file, mime] = found;
  if (!mediaMime(mime, a.kind)) return { error: '媒体格式与预期类型不符' };
  const stat = await fs.promises.lstat(file).catch(() => null);
  if (!stat?.isFile() || !stat.size) return { error: '本地媒体已被清理或文件为空' };
  const now = Date.now();
  for (const [key, value] of streams) if (value.until <= now) streams.delete(key);
  if (streams.size >= 512) streams.delete(streams.keys().next().value!);
  const token = randomBytes(32).toString('hex');
  streams.set(token, { file, mime, until: now + 15 * 60_000 });
  return { streamUrl: 'http://127.0.0.1:' + previewPort + '/media/' + token, mime, bytes: stat.size, local: true };
}
const pending = new Map<string, { until: number; item: any; before: any }>();

async function collectStatuses(installed: Record<string, any>) {
  const baseStatus = await pluginHost.statusAll();
  const httpStatuses = Object.values(installed)
    .filter((x: any) => x?.current?.runtime?.type === 'openai-http')
    .map((x: any) => {
      const list = httpAccounts(x.current.id);
      return {
        id: x.current.service,
        running: Boolean(x.enabled && list.some((acc) => acc.enabled !== false)),
        account: summarizeHttpAccounts(list),
      };
    });
  return [...baseStatus, ...httpStatuses];
}

// 串行更新插件表，避免等待子进程退出时覆盖另一笔安装。
let changes = Promise.resolve();
// 独立串行锁保护 CLI 依赖安装/更新，避免并发修改包管理器环境。
let prereqChanges = Promise.resolve();
function run(action: string, a: any): Promise<any> {
  if (action === 'installPrerequisite') {
    const result = prereqChanges.then(() => dispatch(action, a));
    prereqChanges = result.then(() => {}, () => {});
    return result;
  }
  if (
    ![
      'install',
      'toggle',
      'uninstall',
      'rollback',
      'restoreBuiltin',
      'rollbackToVersion',
      'reloadDevPlugin',
      'toggleCorePlugin',
      'saveCorePluginConfig',
      'savePluginConfig',
      'applyWorkspaceProfile',
    ].includes(action)
  )
    return dispatch(action, a);
  const result = changes.then(() => dispatch(action, a));
  changes = result.then(() => {}, () => {});
  return result;
}

async function testModel(product: string, candidate: any, inputPrompt: unknown, external: boolean,
  t0 = Date.now(), probe = false) {
  const kind =
    new Map([
      ['image', 'generate'],
      ['video', 'video'],
      ['music', 'audio'],
      ['audio', 'audio'],
      ['speech', 'speech'],
      ['transcribe', 'transcribe'],
    ]).get(candidate.category) || 'chat';
  const samplePrompt =
    typeof candidate.samplePrompt === 'string' ? candidate.samplePrompt.trim() : '';
  const prompt = String(inputPrompt || '').trim() || samplePrompt;
  if (!prompt) throw Error('请输入测试提示词');
  const needsSampleImage =
    (kind === 'video' && /(?:^|[_-])i2v(?:[_-]|$)|image.?to.?video/i.test(candidate.id)) ||
    (kind === 'generate' && /(?:^|[_-])edit(?:[_-]|$)/i.test(candidate.id));
  const SAMPLE_TEST_PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const makeSampleWavBase64 = () => {
    const sampleRate = 16000;
    const numSamples = 4000;
    const wav = Buffer.alloc(44 + numSamples * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + numSamples * 2, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(sampleRate, 24);
    wav.writeUInt32LE(sampleRate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(numSamples * 2, 40);
    for (let i = 0; i < numSamples; i++) {
      wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 3000), 44 + i * 2);
    }
    return wav.toString('base64');
  };
  const input =
    kind === 'chat'
      ? { messages: [{ role: 'user', content: prompt }] }
      : kind === 'speech'
        ? { input: prompt }
        : kind === 'transcribe'
          ? { prompt, file: makeSampleWavBase64(), content_type: 'audio/wav' }
          : { prompt, ...(needsSampleImage ? { images: [SAMPLE_TEST_PNG] } : {}) };
  const result = await gateway('execute', {
    product,
    accountId: candidate.accountId,
    ...(!probe && Array.isArray(candidate.accountIds) && candidate.accountIds.length > 0 && {
      accountIds: candidate.accountIds,
    }),
    ...(candidate.accountId && Array.isArray(candidate.accountOptions) && {
      accountOptions: candidate.accountOptions,
    }),
    principal: 'desktop',
    model: candidate.id,
    port: apiPort,
    kind,
    external,
    body: {
      ...input,
      model: product + '/' + candidate.id,
      testMode: true,
      ...(probe && kind === 'chat' && { max_tokens: 1 }),
      ...(typeof candidate.category === 'string' && candidate.category.trim()
        ? { modelCategory: candidate.category.trim() }
        : {}),
      ...(typeof candidate.input === 'string' && candidate.input.trim()
        ? { modelInput: candidate.input.trim() }
        : {}),
    },
  });
  const body = result.body || {};
  const pending = body.status === 'processing';
  const ok = result.status < 400 && !['failed', 'cancelled', 'unknown'].includes(body.status);
  const text = resultText(body);
  const rawErrorMsg = [body?.error?.message, body?.error, body?.message, text]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const pluginError =
    rawErrorMsg && /[\u4e00-\u9fff]/.test(rawErrorMsg)
      ? resultText({ text: rawErrorMsg }).trim().slice(0, 320)
      : '';
  const detail =
    result.localId && ok && !pending
      ? await gateway('taskDetail', { id: result.localId })
      : {};
  return {
    ok,
    pending,
    id: result.localId,
    text: pending
      ? '任务已提交，请在「任务与作品」中查询进度。'
      : text,
    images: detail.images || [],
    videos: detail.videos || [],
    audios: detail.audios || [],
    error: ok ? '' : pluginError || '试运行未完成，请检查任务状态和账号授权',
    elapsed_ms: Date.now() - t0,
  };
}

async function probeModels(args: any, httpExt: any) {
  const { product, accountId, modelIds } = args;
  if (typeof product !== 'string' || !product || (accountId !== undefined && (typeof accountId !== 'string' || !accountId)) ||
      (modelIds !== undefined && (!Array.isArray(modelIds) || modelIds.some(id => typeof id !== 'string' || !id))))
    throw Error('模型体检参数无效');
  if (modelIds?.length === 0) return [];
  const activeAccounts = () => (read('ext-accounts/' + product) ?? []).filter((a: any) => !accountId || a.id === accountId);
  const models: any[] = httpExt
    ? httpExt.enabled
      ? await fetchHttpModels(httpExt.current, activeAccounts(), false, health.scheduler, health)
      : []
    : await pluginHost.callPlugin(product, 'models', { accountId });
  const provider = devMounts.get(product)?.item ?? products.find(p => p.id === product) ?? (read('plugins') || {})[product]?.current;
  const accountRequired = provider?.accountDriver !== 'none' && provider?.adapter !== 'node-stdio';
  const accounts = activeAccounts();
  const byId = new Map(models.map(m => [m.id, m]));
  const ids = [...new Set<string>(modelIds ?? byId.keys())];
  const results = new Array(ids.length);
  // 同一账号的生成租约不能重叠。先按账号分组，再由两个工作循环依次消费。
  const groups = new Map<string, Array<() => Promise<void>>>();
  for (const [index, id] of ids.entries()) {
    const model = byId.get(id);
    const candidate = model && rankAccounts(product, { ...model, tiers: model.tiers ?? provider?.tiers }, accounts, health.scheduler, health, accountRequired);
    let reason = model ? model.unavailableReasonCode || model.unavailableReason : 'unknown';
    if (!reason && model.offline) reason = 'offline';
    if (!reason && (model.allowed === false || model.enabled === false || model.eligibleAccountCount === 0 ||
        (accountId && candidate.accountId !== accountId))) reason = 'unauthorized';
    reason ||= candidate?.unavailableReason;
    if (reason || (accountRequired && !candidate?.accountId)) {
      results[index] = { id, status: 'skipped', reason: formatUnavailableReason(reason || 'unknown', model), elapsedMs: 0 };
      continue;
    }
    const key = candidate.accountId ?? '';
    const group = groups.get(key) ?? [];
    group.push(async () => {
      if (key) {
        const snap = health.scheduler.snapshot(product, key);
        if (snap.state !== 'active') {
          results[index] = {
            id,
            status: 'skipped',
            reason: formatUnavailableReason(snap.state, model),
            elapsedMs: 0,
          };
          return;
        }
      }
      const started = Date.now();
      try {
        const result = await testModel(product, candidate, 'Hi', !!httpExt, started, true);
        results[index] = {
          id,
          status: result.ok ? 'ok' : 'error',
          elapsedMs: result.elapsed_ms,
          ...(result.error && { detail: result.error, reason: result.error }),
        };
      } catch {
        const msg = '模型探测失败，请检查账号和服务状态';
        results[index] = { id, status: 'error', elapsedMs: Date.now() - started, detail: msg, reason: msg };
      }
    });
    groups.set(key, group);
  }
  const queue = groups.values();
  const gapMs = process.env.NODE_ENV === 'test' ? 0 : 200;
  async function worker() {
    for (const group of queue) {
      for (let i = 0; i < group.length; i++) {
        if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
        await group[i]();
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return results;
}

function ensureThemeAvailable(item: any, installed: Record<string, any>) {
  if (item.pluginKind !== 'theme') return;
  const records = [...Object.values(installed), ...Object.values(devMountRecords())];
  if (records.some(r => r.current?.id !== item.id && r.current?.theme?.id === item.theme.id))
    throw Error('主题 ID 冲突，其他插件已使用该标识');
}

function resetTheme(item: any) {
  if (item?.pluginKind !== 'theme') return;
  const settings = read('settings');
  if (settings?.themeId !== item.theme.id) return;
  delete settings.themeId;
  save('settings', settings);
  eventBus.publish('theme.changed', { theme: settings.theme, themeId: null });
}

async function dispatch(action: string, a: any): Promise<any> {
  const installed = read('plugins') || {};
  const overrides = read('overrides') || {};
  const settings = {
    refresh: 10,
    start: 1,
    theme: 'dark',
    enableTray: true,
    closeToBackground: true,
    autoLaunch: false,
    ...(read('settings') || {}),
  };
  if (settings.start === 2) settings.start = 1;
  settings.enableTray = settings.enableTray !== false;
  settings.closeToBackground = settings.closeToBackground !== false;
  settings.autoLaunch = settings.autoLaunch === true;
  const httpExt = a?.product ? getHttpPlugin(installed, a.product) : null;
  const managedAgentKeyFile = path.join(home, '.agent-mcp-key');
  const ensureManagedAgentKeyFile = async (forceRotate = false): Promise<string> => {
    if (!forceRotate && fs.existsSync(managedAgentKeyFile)) {
      try {
        const existing = fs.readFileSync(managedAgentKeyFile, 'utf8').trim();
        if (existing) {
          const verified = await gateway('verify', { token: existing, readOnly: true });
          if (verified) return managedAgentKeyFile;
        }
      } catch {}
    }
    const token = String(await gateway('issueKey', { name: 'MCP & Skills 本机专用' }));
    fs.mkdirSync(path.dirname(managedAgentKeyFile), { recursive: true });
    fs.writeFileSync(managedAgentKeyFile, token + '\n', { encoding: 'utf8', mode: 0o600 });
    return managedAgentKeyFile;
  };

  switch (action) {
    case 'attachArchive': {
      const file = archivePath(a.folder);
      withArchive(file, (db) => archiveRows(db));
      save('archivePath', file);
      return true;
    }
    case 'detachArchive':
      save('archivePath', null);
      return true;
    case 'usage':
      if (!kernel.isMounted('core.analytics'))
        return { disabled: true, total: 0, ok: 0, rate: 0, avgMs: 0, byProduct: [], topModels: [], byDay: [] };
      return gateway(action, a);
    case 'archiveUsage':
      return withArchive(read('archivePath'), (db) =>
        analytics(db, [1, 7, 30, 90, 365].includes(a.days) ? a.days : 30, undefined, true),
      );
    case 'archiveRows':
      return withArchive(read('archivePath'), (db) =>
        archiveRows(
          db,
          Number.isSafeInteger(a.offset) && a.offset >= 0 ? a.offset : 0,
          String(a.query || '').slice(0, 256),
          a,
        ),
      );
    case 'archiveDetail': {
      const file = read('archivePath');
      return withArchive(file, (db) => archiveDetail(db, file, a.id));
    }
    case 'importProvider':
      return local.install(a.path);
    case 'removeProvider':
      return local.remove(a.id);
    case 'providerDigest':
      return pluginHost.fingerprint(a.id);
    case 'trustProvider':
      return pluginHost.authorize(a.id, a.digest);
    case 'revokeProvider':
      return pluginHost.authorize(a.id, null);
    case 'ping':
      return { protocol: 'prismgate-service-ipc-v4', version: getAppVersion(), pid: process.pid };
    case 'shutdown': {
      if (!requestShutdown) throw Error('服务尚未就绪');
      const busy = Math.max(held, executing.size, pluginHost.hasProtectedWork() ? 1 : 0);
      if (a?.ifIdle === true && busy > 0) {
        return { ok: false, busy, pid: process.pid };
      }
      closing = true;
      setTimeout(() => {
        void requestShutdown?.();
      }, 20);
      return { ok: true, busy: 0, pid: process.pid };
    }
    case 'contributions':
      return currentContributions();
    case 'catalog': {
      const removedBuiltins = getRemovedBuiltins();
      const view = resolveCatalogView({
        builtins: products.map((p) =>
          p.adapter === 'node-stdio' ? { ...p, trusted: !!read('trust/' + p.id) } : p,
        ),
        installed,
        overrides,
        devMounts: devMountRecords(),
        removedBuiltins,
      });
      const officialUpdatedAt = read('officialUpdatedAt');
      const communityUpdatedAt = read('communityUpdatedAt');
      const topicUpdatedAt = read('topicUpdatedAt');
      const registeredThemes: Array<{
        id: string;
        name: string;
        mode: 'dark' | 'light' | 'dual';
        variants?: { dark: Record<string, string>; light: Record<string, string> };
        builtin: boolean;
        pluginId?: string;
        tokens?: Record<string, string>;
      }> = [];
      const seenThemeIds = new Set<string>();
      for (const th of kernel.listThemes()) {
        if (seenThemeIds.has(th.id)) continue;
        seenThemeIds.add(th.id);
        registeredThemes.push({
          id: th.id,
          name: th.name,
          mode: th.mode,
          builtin: Boolean(th.builtin),
          ...(th.tokens ? { tokens: { ...th.tokens } } : {}),
        });
      }
      for (const rec of view.installed) {
        if (rec.enabled === false) continue;
        const cur = rec.current;
        if (cur?.pluginKind !== 'theme' || !cur?.theme?.id) continue;
        if (seenThemeIds.has(cur.theme.id)) continue;
        seenThemeIds.add(cur.theme.id);
        registeredThemes.push({
          id: cur.theme.id,
          name: cur.theme.name,
          mode: cur.theme.mode,
          ...('css' in cur.theme && { css: cur.theme.css }),
          ...(cur.theme.effects && { effects: cur.theme.effects }),
          configSchema: cur.configSchema ?? [],
          config: resolvePluginConfig(cur, read('plugin-config/' + cur.id) ?? read('ext-config/' + cur.id)).config,
          builtin: false,
          pluginId: cur.id,
          ...(cur.theme.variants ? { variants: cur.theme.variants } : {}),
          ...(cur.theme.tokens ? { tokens: { ...cur.theme.tokens } } : {}),
        });
      }
      const registeredPanels = view.installed
        .filter((rec) => rec.enabled !== false && rec.current?.pluginKind === 'panel' && rec.current?.panel)
        .map((rec) => {
          const cur = rec.current;
          const panel = cur.panel;
          return {
            id: cur.id,
            pluginId: cur.id,
            name: cur.name || cur.id,
            label: panel.label,
            ...(cur.icon && { icon: cur.icon }),
            ...(cur.panelNavIcon && { navIcon: cur.panelNavIcon }),
            ...(panel.icon && { panelIcon: panel.icon }),
            group: panel.group || 'extensions',
            order: typeof panel.order === 'number' && Number.isFinite(panel.order) ? panel.order : 100,
            schema: panel.schema,
            refreshable: Boolean(panel.refreshable),
            dynamic: Boolean(cur.codePlugin),
          };
        })
        .sort((x, y) => x.order - y.order || String(x.id).localeCompare(String(y.id)));
      return {
        ...contributionSummary(view.entries),
        products: view.products.map((p) => ({ ...p, ...validateDeclarativeManifestFields(p) })),
        hostVersion: getAppVersion(),
        removedBuiltins,
        hasArchive: !!read('archivePath'),
        groups: routes.groups(),
        apiPort,
        apiAvailable,
        apiListenError,
        installed: view.installed.map((rec) => rec?.current
          ? { ...rec, current: { ...rec.current, ...validateDeclarativeManifestFields(rec.current) } }
          : rec),
        overrides: view.overrides,
        settings: { ...settings, proxyUrl: undefined },
        official: read('official') || [],
        topic: read('topic') || [],
        community: read('community') || [],
        officialUpdatedAt: typeof officialUpdatedAt === 'number' && Number.isFinite(officialUpdatedAt) ? officialUpdatedAt : null,
        communityUpdatedAt: typeof communityUpdatedAt === 'number' && Number.isFinite(communityUpdatedAt) ? communityUpdatedAt : null,
        topicUpdatedAt: typeof topicUpdatedAt === 'number' && Number.isFinite(topicUpdatedAt) ? topicUpdatedAt : null,
        corePlugins: coreStates(),
        mcpEnabled: kernel.isMounted('core.mcp'),
        workspaceProfiles: WORKSPACE_PROFILES,
        registeredThemes,
        registeredPanels,
        kernelContributions: {
          tabs: kernel.listTabs(),
          themes: kernel.listThemes(),
          commands: kernel.listCommands(),
        },
      };
    }
    case 'corePluginConfig': {
      const { id, name, description, disableImpact, configSchema } = coreDefinition(a?.id);
      return { id, name, description, disableImpact, configSchema, config: coreConfig(id) };
    }
    case 'saveCorePluginConfig': {
      const def = coreDefinition(a?.id);
      const { id } = def;
      const config = validateCorePluginConfig(def, a.config);
      save('core-plugin-config/' + id, config);
      return { id, config, corePlugins: coreStates() };
    }
    case 'mcpConfig': {
      const config = coreConfig('core.mcp');
      const tools: { name: string }[] = require('../../../desktop/mcp-tools.json');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      return {
        enabled,
        baseUrl,
        entryPath,
        nodePath,
        config,
        tools: enabled ? tools.filter(({ name }) => {
          if (name === 'generate_image') return config.exposeImage;
          if (name === 'generate_video') return config.exposeVideo;
          if (['generate_music', 'text_to_speech', 'transcribe_audio'].includes(name)) return config.exposeAudio;
          return true;
        }) : [],
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'rotateAgentKey': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const apiKeyFile = await ensureManagedAgentKeyFile(true);
      return {
        rotated: true,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'installAgentSkill':
    case 'linkAgentSkill': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const targetId = typeof a?.targetId === 'string' ? a.targetId.trim() : '';
      const customDir = typeof a?.customDir === 'string' ? a.customDir : undefined;
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      const result = linkAgentSkill({
        targetId: targetId as any,
        customDir,
        libraryRoot,
        baseUrl,
        entryPath,
        nodePath,
        enabled,
        config,
        apiKeyFile,
      });
      return {
        ...result,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'uninstallAgentSkill':
    case 'unlinkAgentSkill': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const targetId = typeof a?.targetId === 'string' ? a.targetId.trim() : '';
      const customDir = typeof a?.customDir === 'string' ? a.customDir : undefined;
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      const result = unlinkAgentSkill({
        targetId: targetId as any,
        customDir,
      });
      return {
        ...result,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'linkAllDetectedSkills': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      const result = linkAllDetectedSkills({
        libraryRoot,
        baseUrl,
        entryPath,
        nodePath,
        enabled,
        config,
        apiKeyFile,
      });
      return {
        ...result,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'syncAllDetectedMcp': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      const result = syncAllDetectedMcp({
        libraryRoot,
        baseUrl,
        entryPath,
        nodePath,
        enabled,
        config,
        apiKeyFile,
      });
      return {
        ...result,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'syncAgentMcp': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const targetId = typeof a?.targetId === 'string' ? a.targetId.trim() : '';
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      const result = syncAgentMcp({
        targetId: targetId as any,
        libraryRoot,
        baseUrl,
        entryPath,
        nodePath,
        enabled,
        config,
        apiKeyFile,
      });
      return {
        ...result,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'removeAgentMcp': {
      const config = coreConfig('core.mcp');
      const enabled = kernel.isMounted('core.mcp');
      const baseUrl = 'http://127.0.0.1:' + (apiPort || 18998);
      const entryPath = path.resolve(__dirname, '../mcp.mjs');
      const nodePath = process.execPath;
      const libraryRoot = resolveDefaultLibraryRoot(home);
      const targetId = typeof a?.targetId === 'string' ? a.targetId.trim() : '';
      const apiKeyFile = await ensureManagedAgentKeyFile(false);
      const result = removeAgentMcp({
        targetId: targetId as any,
      });
      return {
        ...result,
        skill: buildSkillBundleInfo({ libraryRoot, baseUrl, entryPath, nodePath, enabled, config, apiKeyFile }),
      };
    }
    case 'toggleCorePlugin': {
      const def = coreDefinition(a?.id);
      const { id } = def;
      const map: Record<string, boolean> = { ...(read('core-plugins') || {}) };
      const current = typeof map[id] === 'boolean' ? map[id] : def.defaultEnabled;
      const next = typeof a?.enabled === 'boolean' ? a.enabled : !current;
      map[id] = next;
      if (next) kernel.mount(def);
      else kernel.unmount(id);
      save('core-plugins', map);
      if (next !== current) eventBus.publish('plugin.lifecycle', { pluginId: id, action: next ? 'enabled' : 'disabled' });
      return {
        id,
        enabled: next,
        corePlugins: coreStates(map),
      };
    }
    case 'applyWorkspaceProfile': {
      const profileId = typeof a?.profileId === 'string' ? a.profileId.trim() : '';
      const profile = WORKSPACE_PROFILES.find((p) => p.id === profileId);
      if (!profile) throw Error('未知的工作区预设');
      const enabledSet = new Set(profile.enabledIds);
      const map: Record<string, boolean> = {};
      for (const def of CORE_PLUGINS) {
        const enabled = enabledSet.has(def.id);
        map[def.id] = enabled;
        if (enabled) kernel.mount(def);
        else kernel.unmount(def.id);
      }
      save('core-plugins', map);
      return {
        profileId: profile.id,
        corePlugins: coreStates(map),
      };
    }
    case 'status':
      return collectStatuses(installed);
    case 'reloadPlugin': {
      if (a?.id) {
        const id = String(a.id);
        pluginHost.assertCanReplace(id);
        const rec = await pluginHost.loadOne(id, true);
        if (!rec) throw Error('找不到该插件');
        return { reloaded: [rec.id] };
      }
      await pluginHost.loadAll();
      return { reloaded: pluginHost.list().map((x) => x.id) };
    }
    case 'reloadDevPlugin': {
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      return reloadDevPluginById(id);
    }
    case 'pluginBridgePolicy': {
      // 与插件加载器使用同一份已校验记录，开发挂载和热更新都不读旧的安装目录。
      const id = a.product;
      const entry = overrides[id] ?? installed[id];
      const item = devMounts.get(id)?.item ?? (entry
        ? (entry.enabled !== false && entry.current)
        : (!getRemovedBuiltins().includes(id) && products.find(p => p.id === id)));
      if (!item || item.id !== id) return null;
      return { permissions: item.permissions, mediaHosts: item.mediaHosts };
    }
    case 'devPluginsStatus': {
      const watched = new Set(devWatcher?.watchedIds() || []);
      return Array.from(devMounts.values()).map((mount) => ({
        id: mount.id,
        name: String(mount.item.name || mount.id),
        version: String(mount.item.version || ''),
        dir: mount.dir,
        isOfficial: mount.isOfficialMatch,
        loadedAt: mount.loadedAt,
        watching: watched.has(mount.id),
      }));
    }
    case 'pluginLogs': {
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      if (!id) throw Error('缺少插件标识');
      const limit =
        typeof a?.limit === 'number' && Number.isFinite(a.limit) && a.limit > 0
          ? Math.floor(a.limit)
          : undefined;
      const watching = Boolean(devWatcher?.watchedIds().includes(id));
      return {
        id,
        watching,
        logs: pluginHost.getLogs(id, limit),
      };
    }
    case 'clearPluginLogs': {
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      if (!id) throw Error('缺少插件标识');
      pluginHost.clearLogs(id);
      return true;
    }
    case 'alias': {
      const validTarget =
        pluginHost.has(a.product) || Boolean(getHttpPlugin(installed, a.product));
      if (!validTarget || typeof a.label !== 'string' || a.label.length > 48)
        throw Error('备注最多 48 个字符');
      const id = 'alias/' + a.product + '/' + String(a.id);
      save(id, a.label.trim());
      return true;
    }
    case 'revealIdentity': {
      if (httpExt || !pluginHost.has(a.product) || products.some(p => p.id === a.product && p.adapter === 'node-stdio'))
        throw Error('仅支持已启用的网页账号');
      return pluginHost.callPlugin(a.product, action, { id: a.id, profileId: a.profileId, masked: a.masked });
    }
    case 'pluginConfig':
    case 'savePluginConfig': {
      const { id } = a;
      const registry = createPluginRegistry({
        builtins: products,
        installed,
        overrides,
        devMounts: devMountRecords(),
        removedBuiltins: getRemovedBuiltins(),
      });
      const item = typeof id === 'string' ? registry.resolve(id)?.manifest : null;
      if (typeof id !== 'string' || !item) throw Error('插件不存在');
      const key = read('plugin-config/' + id) != null ? 'plugin-config/' + id : 'ext-config/' + id;
      const writing = action === 'savePluginConfig';
      if (writing && a.reset !== undefined && typeof a.reset !== 'boolean') throw Error('reset 必须为布尔值');
      const reset = writing && a.reset === true;
      const { configSchema, defaults, overrides: savedOverrides, config } = resolvePluginConfig(
        item, reset ? undefined : read(key), writing && !reset ? a.config : undefined,
      );
      if (!writing) return { id, configSchema, defaults, config };
      if (reset) db.prepare('DELETE FROM config WHERE id IN (?,?)').run('plugin-config/' + id, 'ext-config/' + id);
      else save(key, savedOverrides);
      return { id, config };
    }
    case 'panelQuery':
    case 'panelAction': {
      const id = a.pluginId;
      const record = devMounts.get(id)?.item ?? (installed[id]?.enabled ? installed[id].current : null);
      if (typeof id !== 'string' || record?.pluginKind !== 'panel' || !record.codePlugin)
        throw Error('动态面板未启用或不存在');
      if (action === 'panelAction' && (typeof a.actionId !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(a.actionId)))
        throw Error('面板操作标识无效');
      const result = action === 'panelQuery'
        ? await pluginHost.callPanel(id, 'panel/query', a.params ?? {})
        : await pluginHost.callPanel(id, 'panel/action', { actionId: a.actionId, payload: a.payload ?? {} });
      if (result?.blocks !== undefined) return validatePanelSchema(result);
      if (result?.schema !== undefined) return { ...result, schema: validatePanelSchema(result.schema) };
      return result;
    }
    case 'accounts': {
      if (httpExt) {
        return httpAccounts(httpExt.current.id).map((item) => {
          const meta = publicAccountMeta(item.meta);
          return {
            id: item.id,
            label: item.label,
            enabled: item.enabled !== false,
            status: item.enabled !== false ? 'ok' : 'disabled',
            alias: read('alias/' + a.product + '/' + String(item.id)) || '',
            ...(meta ? { meta } : {}),
          };
        });
      }
      const list = await pluginHost.callPlugin(a.product, action, a);
      return list.map((item: any) => {
        const meta = publicAccountMeta(item?.meta);
        const next = { ...item, alias: read('alias/' + a.product + '/' + String(item.id)) || '' };
        if (meta) next.meta = meta;
        else delete next.meta;
        return next;
      });
    }
    case 'deviceAuthStart':
      return pluginHost.callPlugin(a.product, 'deviceAuthStart', a);
    case 'deviceAuthPoll': {
      const res = await pluginHost.callPlugin(a.product, 'deviceAuthPoll', a);
      if (res?.status === 'authorized') clearAccountModelCache(a.product);
      return res;
    }
    case 'login': {
      const loginArgs = a?.meta !== undefined ? { ...a, meta: validateAccountMeta(a.meta) } : a;
      if (httpExt) {
        const label = String(loginArgs.label || '').trim();
        const apiKey = String(loginArgs.apiKey || '').trim();
        if (!label || label.length > 48) throw Error('请输入账号名称，最多 48 个字符');
        if (!apiKey || apiKey.length > 4096 || /[\r\n\0]/.test(apiKey)) throw Error('请输入有效的 API Key');
        const list = httpAccounts(httpExt.current.id);
        const existing = loginArgs.id ? list.find((x) => x.id === loginArgs.id) : null;
        if (existing) {
          const nextMeta = mergeAccountMeta(existing.meta, loginArgs.meta);
          const sameMeta = JSON.stringify(publicAccountMeta(existing.meta) || null) === JSON.stringify(nextMeta || null);
          if (existing.label === label && existing.apiKey === apiKey && existing.enabled &&
              existing.baseUrl === httpExt.current.runtime.baseUrl && sameMeta) return { status: 'success' };
          existing.label = label;
          existing.apiKey = apiKey;
          existing.revision = randomUUID();
          existing.baseUrl = httpExt.current.runtime.baseUrl;
          existing.enabled = true;
          if (nextMeta) existing.meta = nextMeta;
          else delete existing.meta;
        } else {
          const created: {
            id: string;
            label: string;
            apiKey: string;
            baseUrl: string;
            enabled: boolean;
            meta?: Record<string, string>;
          } = {
            id: randomUUID().slice(0, 8),
            label,
            apiKey,
            baseUrl: httpExt.current.runtime.baseUrl,
            enabled: true,
          };
          const meta = mergeAccountMeta(undefined, loginArgs.meta);
          if (meta) created.meta = meta;
          list.push(created);
        }
        saveHttpAccounts(httpExt.current.id, list);
        return { status: 'success' };
      }
      return pluginHost.callPlugin(loginArgs.product, action, loginArgs);
    }
    case 'toggleAccount': {
      if (httpExt) {
        const list = httpAccounts(httpExt.current.id);
        const item = list.find((x) => x.id === a.id);
        if (!item) throw Error('找不到该账号');
        if (item.enabled === Boolean(a.enabled)) return true;
        item.enabled = Boolean(a.enabled);
        item.revision = randomUUID();
        saveHttpAccounts(httpExt.current.id, list);
        return true;
      }
      return pluginHost.callPlugin(a.product, action, a);
    }
    case 'removeAccount': {
      if (httpExt) {
        const list = httpAccounts(httpExt.current.id).filter((x) => x.id !== a.id);
        saveHttpAccounts(httpExt.current.id, list);
        return true;
      }
      return pluginHost.callPlugin(a.product, action, a);
    }
    case 'models':
    case 'refreshModels':
      return trackBusy(async () => {
        if (httpExt) {
          if (!httpExt.enabled) return [];
          return fetchHttpModels(httpExt.current, httpAccounts(httpExt.current.id));
        }
        return pluginHost.callPlugin(a.product, action, { accountId: a.accountId });
      });
    case 'probeModels':
      return trackBusy(() => probeModels(a, httpExt));
    case 'testModel':
      return trackBusy(async () => {
        const t0 = Date.now();
        const available = httpExt
          ? httpExt.enabled
            ? await fetchHttpModels(httpExt.current, httpAccounts(a.product))
            : []
          : await pluginHost.callPlugin(a.product, 'models');
        const candidate = available.find(
          (m: any) => m.id === a.model && (!m.offline || m.canTestWhenOffline === true),
        );
        if (!candidate) throw Error('该模型当前无法试运行');
        const provider = devMounts.get(a.product)?.item ?? products.find((p) => p.id === a.product) ?? installed[a.product]?.current;
        const accountRequired = provider?.accountDriver !== 'none' && provider?.adapter !== 'node-stdio';
        const activeAccounts = read('ext-accounts/' + a.product) ?? [];
        const ranked =
          Array.isArray(activeAccounts) && activeAccounts.length > 0
            ? rankAccounts(a.product, { ...candidate, tiers: candidate.tiers ?? provider?.tiers }, activeAccounts, health.scheduler, health, accountRequired)
            : candidate;
        return testModel(a.product, ranked?.accountId ? ranked : candidate, a.prompt, !!httpExt, t0);
      });
    case 'settings': {
      const refresh = a.refresh === undefined ? settings.refresh : a.refresh;
      const start = a.start === undefined ? settings.start : a.start;
      const theme = a.theme ?? settings.theme ?? 'dark';
      const enableTray = a.enableTray === undefined ? settings.enableTray !== false : a.enableTray;
      const closeToBackground =
        a.closeToBackground === undefined ? settings.closeToBackground !== false : a.closeToBackground;
      const autoLaunch = a.autoLaunch === undefined ? settings.autoLaunch === true : a.autoLaunch;
      let nextThemeId: string | undefined = typeof settings.themeId === 'string' ? settings.themeId : undefined;
      if (a.themeId !== undefined) {
        if (typeof a.themeId !== 'string') throw Error('设置无效');
        const trimmedThemeId = a.themeId.trim();
        if (trimmedThemeId === '') {
          nextThemeId = undefined;
        } else if (!/^[a-z0-9-]{2,48}$/.test(trimmedThemeId)) {
          throw Error('设置无效');
        } else {
          nextThemeId = trimmedThemeId;
        }
      }
      if (
        ![5, 10, 30, 60].includes(refresh) ||
        ![0, 1].includes(start) ||
        !['dark', 'light', 'system'].includes(theme) ||
        typeof enableTray !== 'boolean' ||
        typeof closeToBackground !== 'boolean' ||
        typeof autoLaunch !== 'boolean'
      )
        throw Error('设置无效');
      save('settings', {
        refresh,
        start,
        theme,
        enableTray,
        closeToBackground,
        autoLaunch,
        ...(nextThemeId ? { themeId: nextThemeId } : {}),
        ...(settings.proxyUrl ? { proxyUrl: settings.proxyUrl } : {}),
      });
      if (theme !== settings.theme || nextThemeId !== settings.themeId)
        eventBus.publish('theme.changed', { theme, themeId: nextThemeId ?? null });
      return true;
    }
    case 'discover': {
      const entries = await discover(a.kind);
      const updatedAt = Date.now();
      save(a.kind, entries);
      if (a.kind === 'official' || a.kind === 'community' || a.kind === 'topic') {
        save(a.kind + 'UpdatedAt', updatedAt);
      }
      return entries;
    }
    case 'checkTopicUpdates':
      return checkGitHubTopicUpdates(Object.values(installed));
    case 'preview': {
      const registry = createPluginRegistry({
        builtins: products,
        installed,
        overrides,
        devMounts: devMountRecords(),
        removedBuiltins: getRemovedBuiltins(),
      });
      const current = (id: string) => registry.resolve(id)?.manifest || null;
      const hinted = a.beforeId ? current(a.beforeId) : null;
      const item = await preview(a, hinted);
      if (hinted && hinted.id !== item.id) throw Error('预览插件标识与原插件不一致');
      const before = hinted || current(item.id);
      const ticket = randomUUID();
      const { bundleFiles, changelogRange, permissionDiff, compareCommits, sourceConflict: previewSourceConflict, ...manifest } = item;
      const officialList: any[] = Array.isArray(read('official')) ? read('official') : [];
      const communityList: any[] = Array.isArray(read('community')) ? read('community') : [];
      const marketList = [...officialList, ...communityList];
      const verifiedInMarket = Boolean(
        manifest.officialOverride ||
          marketList.some(
            (entry) =>
              (entry.tier === 'verified' || entry.tier === 'official') &&
              ((manifest.kind === 'git' &&
                entry.kind === 'git' &&
                manifest.commit &&
                entry.commit === manifest.commit &&
                entry.id === manifest.id) ||
                (manifest.kind === 'npm' &&
                  entry.kind === 'npm' &&
                  entry.spec === `${manifest.packageName}@${manifest.version}`)),
          ),
      );
      const isOverride = Boolean(
        manifest.officialOverride && isOfficialOverridePackage(manifest.packageName, manifest.id, builtinIds),
      );
      const priorRecord = isOverride ? overrides[item.id]?.current || null : installed[item.id]?.current || null;
      let sourceCheck = samePluginSource(priorRecord, manifest, { allowOfficialOverride: isOverride });
      if (!sourceCheck.ok && sourceCheck.reason === SOURCE_CONFLICT_REPO_ERROR && !manifest.repoTransferred) {
        const verified = await verifyGitHubRepoTransfer(priorRecord, manifest);
        if (verified) {
          manifest.repoTransferred = verified;
          sourceCheck = samePluginSource(priorRecord, manifest, { allowOfficialOverride: isOverride });
        }
      }
      const sourceConflict = sourceCheck.ok ? previewSourceConflict : sourceCheck.reason;
      const summary = { ...manifest, verifiedInMarket, changelogRange, permissionDiff, compareCommits };
      const sameVersion = Boolean(before && before.version === summary.version &&
        (!summary.commit || !before.commit || before.commit === summary.commit) &&
        (!summary.bundleSha256 || !before.bundleSha256 || before.bundleSha256 === summary.bundleSha256));
      if (before && !sameVersion && !summary.permissionDiff && !sourceConflict) {
        summary.permissionDiff = diffPermissions(before.permissions, summary.permissions);
        const range = extractChangelogRange(summary.changelog || '', before.version, summary.version);
        if (range) summary.changelogRange = range;
        else if (summary.kind === 'git' && before.commit && summary.commit && before.commit !== summary.commit) {
          const commits = await fetchGitHubCompareSummary(summary.repository || summary.source || a.spec || '',
            before.commit, summary.commit);
          if (commits.length) summary.compareCommits = commits;
        }
      }
      if (pending.size >= 32) pending.delete(pending.keys().next().value!);
      pending.set(ticket, { until: Date.now() + 600000, item: { ...manifest, bundleFiles }, before: priorRecord });
      return {
        ticket,
        item: summary,
        before,
        sameVersion,
        ...(sourceConflict ? { sourceConflict } : {}),
      };
    }
    case 'install': {
      const t = pending.get(a.ticket);
      pending.delete(a.ticket);
      if (!t || t.until < Date.now()) throw Error('请重新预览');
      const { item: { bundleFiles, ...item }, before } = t;
      if (devMounts.has(item.id)) throw Error('该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理');
      assertHostVersion(item);
      if (item.securityReport?.level === 'block') {
        const highFinding = Array.isArray(item.securityReport.findings)
          ? item.securityReport.findings.find((f: any) => f?.severity === 'high')
          : null;
        throw Error(
          '插件静态安全扫描未通过（高危拦截）：' +
            (highFinding?.message || highFinding?.code || '检测到禁止的高危代码模式'),
        );
      }
      const isOverride = Boolean(
        item.officialOverride && isOfficialOverridePackage(item.packageName, item.id, builtinIds),
      );
      const old = isOverride ? overrides[item.id] : installed[item.id];
      if (JSON.stringify(old?.current || null) !== JSON.stringify(before))
        throw Error('安装冲突，请重新核对');
      const sourceCheck = samePluginSource(before, item, { allowOfficialOverride: isOverride });
      if (!sourceCheck.ok) {
        throw Error(
          sourceCheck.reason || '检测到同名插件来源仓库变更，为防止账号与数据被劫持，请先卸载原插件后再安装',
        );
      }
      if (
        before &&
        (Boolean(before.codePlugin) !== Boolean(item.codePlugin) ||
          before.adapter !== item.adapter ||
          (before.pluginKind || 'provider') !== (item.pluginKind || 'provider'))
      )
        throw Error('安装冲突，请重新核对');
      if (before?.runtime?.baseUrl !== item.runtime?.baseUrl && httpAccounts(item.id).length)
        throw Error('请先移除旧地址的账号');
      pluginHost.assertCanReplace(item.id);
      const isActualUpgrade = Boolean(
        before &&
          (before.version !== item.version ||
            (item.commit && before.commit && before.commit !== item.commit) ||
            (item.bundleSha256 && before.bundleSha256 && before.bundleSha256 !== item.bundleSha256)),
      );
      const canaryVerify = isActualUpgrade
        ? async (pluginId: string) => {
            if (!pluginHost.has(pluginId)) return;
            await pluginHost.probeLoadedPlugin(pluginId);
          }
        : undefined;
      if (products.some((p) => p.id === item.id)) {
        if (!isOverride) throw Error('插件标识冲突');
        await installOfficialOverride(item, bundleFiles, overrides, { canaryVerify });
        const removed = getRemovedBuiltins();
        if (removed.includes(item.id)) {
          saveRemovedBuiltins(removed.filter((x) => x !== item.id));
        }
        clearUninstalledPlugin(db, item.id);
        eventBus.publish('plugin.lifecycle', { pluginId: item.id, action: 'installed' });
        return true;
      }
      if (item.pluginKind === 'theme') ensureThemeAvailable(item, installed);
      await installPackage(item, bundleFiles, installed, { canaryVerify });
      clearUninstalledPlugin(db, item.id);
      if (item.pluginKind === 'theme' && before?.theme?.id !== item.theme.id) resetTheme(before);
      eventBus.publish('plugin.lifecycle', { pluginId: item.id, action: 'installed' });
      return true;
    }
    case 'restoreBuiltin': {
      const restoreId = String(a?.id || '').trim();
      if (devMounts.has(restoreId)) {
        throw Error('该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理');
      }
      pluginHost.assertCanReplace(restoreId);
      const restored = await restoreBuiltin(restoreId, overrides);
      clearUninstalledPlugin(db, restoreId);
      return restored;
    }
    case 'pluginVersions': {
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      if (!id) throw Error('未找到指定插件');
      const builtin = products.find((p) => p.id === id) || null;
      const overrideRec = overrides[id] || null;
      const installedRec = !builtin ? installed[id] || null : null;
      if (!builtin && !installedRec?.current) throw Error('未找到指定插件');

      const isOfficial = Boolean(builtin);
      const activeManifest = isOfficial ? (overrideRec?.current || builtin) : installedRec.current;
      const isBuiltinRunning = isOfficial && !overrideRec?.current;
      const updated = isOfficial && Boolean(overrideRec?.current);

      const isSameAsCurrent = (ver?: string, commit?: string, sha?: string) => {
        if (!ver || ver !== activeManifest.version) return false;
        if (commit && activeManifest.commit && commit !== activeManifest.commit) return false;
        if (sha && activeManifest.bundleSha256 && sha !== activeManifest.bundleSha256) return false;
        return true;
      };

      const localVersions: Array<{
        snapshotId?: string;
        version: string;
        commit?: string;
        savedAt?: number;
        isBuiltin?: boolean;
        label: string;
      }> = [];

      if (isOfficial && !isBuiltinRunning) {
        localVersions.push({
          version: builtin.version,
          isBuiltin: true,
          label: '随包基线',
        });
      }

      const rawHistory = isOfficial
        ? (Array.isArray(overrideRec?.history) ? overrideRec.history : [])
        : (Array.isArray(installedRec?.history) ? installedRec.history : []);

      const seenKeys = new Set<string>();
      for (const snap of rawHistory) {
        if (!snap || typeof snap !== 'object' || !snap.snapshotId || !snap.version) continue;
        if (isSameAsCurrent(snap.version, snap.commit, snap.bundleSha256)) continue;
        const key = `${snap.version}|${snap.commit || ''}|${snap.bundleSha256 || ''}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        localVersions.push({
          snapshotId: snap.snapshotId,
          version: snap.version,
          ...(snap.commit ? { commit: snap.commit } : {}),
          ...(typeof snap.savedAt === 'number' ? { savedAt: snap.savedAt } : {}),
          label: '本地快照',
        });
      }

      if (!isOfficial && rawHistory.length === 0 && installedRec?.previous?.version) {
        const prev = installedRec.previous;
        if (!isSameAsCurrent(prev.version, prev.commit, prev.bundleSha256)) {
          localVersions.push({
            snapshotId: 'previous',
            version: prev.version,
            ...(prev.commit ? { commit: prev.commit } : {}),
            label: '本地快照',
          });
        }
      }

      let repoUrl: string | undefined;
      if (isOfficial) {
        const candidate = activeManifest.source || activeManifest.repository;
        const extracted = extractGitHubRepo(candidate);
        repoUrl = extracted
          ? `https://github.com/${extracted}`
          : `https://github.com/prismgate-dev/prismgate-plugin-${id}`;
      } else if (activeManifest.kind === 'git') {
        const extracted = extractGitHubRepo(activeManifest.source ?? activeManifest.spec ?? activeManifest.repository);
        if (extracted) repoUrl = `https://github.com/${extracted}`;
      }

      const remoteVersions =
        a?.includeRemote !== false && repoUrl
          ? await fetchPluginRemoteVersions(repoUrl)
          : [];

      return {
        id,
        name: activeManifest.name || builtin?.name || id,
        isOfficial,
        current: {
          version: activeManifest.version,
          ...(activeManifest.commit ? { commit: activeManifest.commit } : {}),
          isBuiltin: isBuiltinRunning,
          updated,
          ...(activeManifest.source ? { source: activeManifest.source } : {}),
        },
        localVersions,
        remoteVersions,
        ...(repoUrl ? { repoUrl } : {}),
      };
    }
    case 'rollbackToVersion': {
      const id = typeof a?.id === 'string' ? a.id.trim() : '';
      if (!id) throw Error('未找到指定插件');
      if (devMounts.has(id)) {
        throw Error('该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理');
      }
      pluginHost.assertCanReplace(id);
      const isOfficial = products.some((p) => p.id === id);
      if (isOfficial) {
        await rollbackToVersion(
          id,
          { snapshotId: a?.snapshotId, toBuiltin: Boolean(a?.toBuiltin) },
          overrides,
          { isOfficial: true },
        );
        clearAccountModelCache(id);
        return true;
      }
      if (!Object.hasOwn(installed, id) || !installed[id]?.current) throw Error('未找到指定插件');
      const old = installed[id];
      if (old.current.codePlugin) {
        await rollbackToVersion(
          id,
          { snapshotId: a?.snapshotId },
          installed,
          { isOfficial: false },
        );
        if (isProvider(old.current)) clearAccountModelCache(id);
        return true;
      }
      if (!old.previous) throw Error('没有可回滚的历史版本');
      return rollbackDeclarative(id, installed);
    }
    case 'toggle':
    case 'uninstall':
    case 'rollback': {
      const targetId = typeof a?.id === 'string' ? a.id.trim() : '';
      if (devMounts.has(targetId)) {
        throw Error('该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理');
      }
      if (action === 'uninstall' && pluginHasOpenJobs(targetId))
        throw Error('该插件仍有未完成的任务，请等待完成或取消后再卸载');
      if (action === 'rollback') pluginHost.assertCanReplace(targetId);
      if (action === 'uninstall' && !Object.hasOwn(installed, a.id) && builtinIds.includes(targetId)) {
        await pluginHost.unregisterExternal(targetId, { drain: true, force: true });
        const dir = codeDir(targetId);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(prevCodeDir(targetId), { recursive: true, force: true });
        fs.rmSync(historyDir(targetId), { recursive: true, force: true });
        if (Object.hasOwn(overrides, targetId)) {
          delete overrides[targetId];
          save('overrides', overrides);
        }
        saveRemovedBuiltins([...getRemovedBuiltins(), targetId]);
        recordUninstalledPlugin(db, targetId);
        clearAccountModelCache(targetId);
        eventBus.publish('plugin.lifecycle', { pluginId: targetId, action: 'uninstalled' });
        return true;
      }
      if (!Object.hasOwn(installed, a.id)) throw Error('插件不存在');
      const old = installed[a.id];
      if (action === 'toggle' && !old.enabled) {
        recheckInstalled(old, old.current.codePlugin || old.current.bundleSha256 ? codeDir(a.id) : undefined);
        if (old.current.hostCompatible === false) throw Error(old.current.hostCompatReason);
      }
      if (old.current.codePlugin && action !== 'rollback') {
        const dir = codeDir(a.id);
        if (action === 'toggle' && !old.enabled) {
          if (!fs.lstatSync(dir).isDirectory()) throw Error('插件目录无效');
          pluginHost.registerExternal(old.current, dir);
        } else await pluginHost.unregisterExternal(a.id, { drain: true, force: true });
      }
      if (action === 'uninstall' && (old.current.codePlugin || old.current.bundleSha256)) {
        fs.rmSync(codeDir(a.id), { recursive: true, force: true });
        fs.rmSync(prevCodeDir(a.id), { recursive: true, force: true });
        fs.rmSync(historyDir(a.id), { recursive: true, force: true });
      }
      if (action === 'uninstall' || (action === 'toggle' && old.enabled)) resetTheme(old.current);
      if (action === 'toggle') {
        old.enabled = !old.enabled;
        if (isProvider(old.current)) clearAccountModelCache(a.id);
      }
      if (action === 'uninstall') {
        delete installed[a.id];
        db.prepare('DELETE FROM config WHERE id IN (?,?)').run('plugin-config/' + a.id, 'ext-config/' + a.id);
        if (isProvider(old.current)) saveHttpAccounts(a.id, []);
        db.prepare('DELETE FROM config WHERE id GLOB ? OR id GLOB ?').run('plugin/' + a.id + '/*', 'alias/' + a.id + '/*');
        recordUninstalledPlugin(db, a.id);
      }
      if (action === 'rollback') {
        if (!old.previous) throw Error('没有旧版本');
        if (old.current.codePlugin) return rollbackPackage(a.id, installed);
        return rollbackDeclarative(a.id, installed);
      }
      save('plugins', installed);
      eventBus.publish('plugin.lifecycle', {
        pluginId: targetId, action: action === 'uninstall' ? 'uninstalled' : old.enabled ? 'enabled' : 'disabled',
      });
      return true;
    }
    case 'checkPrerequisites': {
      const registry = createPluginRegistry({
        builtins: products,
        installed,
        overrides,
        devMounts: devMountRecords(),
        removedBuiltins: getRemovedBuiltins(),
      });
      const target = registry.resolve(a.product)?.manifest ?? null;
      const list = Array.isArray(a.prerequisites) ? a.prerequisites : target?.prerequisites || [];
      return probePrerequisites((validatePrerequisites(list) ?? []) as PrerequisiteDecl[], {
        checkLatest: a?.checkLatest !== false,
      });
    }
    case 'installPrerequisite': {
      const product = typeof a?.product === 'string' ? a.product.trim() : '';
      const name = typeof a?.name === 'string' ? a.name.trim() : '';
      if (!product || !name) throw Error('缺少插件标识或依赖名称');
      const registry = createPluginRegistry({
        builtins: products,
        installed,
        overrides,
        devMounts: devMountRecords(),
        removedBuiltins: getRemovedBuiltins(),
      });
      const target = registry.resolve(product)?.manifest ?? null;
      if (!target) throw Error('找不到该插件');
      const list = (validatePrerequisites(target.prerequisites) ?? []) as PrerequisiteDecl[];
      const decl = list.find((item) => item.kind === 'cli' && item.name === name);
      if (!decl) throw Error('未找到对应的 CLI 依赖声明');
      const result = await installPrerequisite(decl, {
        upgrade: Boolean(a?.upgrade),
        checkLatest: true,
      });
      if (result.ok) {
        clearAccountModelCache(product);
        if (pluginHost.has(product)) {
          await pluginHost
            .callPlugin(product, 'refreshModels', {})
            .catch(() => pluginHost.callPlugin(product, 'models', { refresh: true }).catch(() => {}));
        }
      }
      return result;
    }
    case 'route':
    case 'options':
    case 'saveGroup':
    case 'deleteGroup':
      return routes.edit(action, a);
    case 'execute':
    case 'power':
    case 'sync':
    case 'poll':
    case 'submitCode':
    case 'syncWebAccount':
    case 'webAuthConfig':
    case 'externalLogin':
    case 'externalKeepalive':
      return pluginHost.callPlugin(a.product, action, a);
    case 'powerAll':
      if (!['start', 'stop'].includes(a.op)) throw Error('操作无效');
      return pluginHost.powerAll(a.op);
    case 'refreshTask':
      return gateway(action, { id: a.id, port: apiPort });
    case 'restoreBackup': {
      const backupFile = resolveBackupPath(path.join(home, 'backups'), a?.id);
      const payload = parseBackupPayload(fs.readFileSync(backupFile, 'utf8'));
      const restored: { settings: boolean; groups: number | null } = { settings: false, groups: null };
      if (payload.settings) {
        save('settings', payload.settings);
        restored.settings = true;
      }
      if (payload.groups) {
        save('groups', payload.groups);
        restored.groups = payload.groups.length;
      }
      return { ok: true, id: a.id, restored };
    }
    case 'diagnostics': {
      const httpProxy = redactProxyUrl(process.env.HTTP_PROXY || process.env.http_proxy);
      const httpsProxy = redactProxyUrl(process.env.HTTPS_PROXY || process.env.https_proxy);
      const gmProxy = redactProxyUrl(process.env.GM_PROXY_URL);
      const proxyVars = {
        HTTP_PROXY: httpProxy.masked,
        HTTPS_PROXY: httpsProxy.masked,
        GM_PROXY_URL: gmProxy.masked,
      };
      const proxyConfigured = Boolean(httpProxy.masked || httpsProxy.masked || gmProxy.masked);
      const proxyValid = httpProxy.valid && httpsProxy.valid && gmProxy.valid;

      const loadedProcesses = pluginHost.list().map((proc) => ({
        id: proc.id,
        service: proc.service,
        alive: proc.alive,
        power: proc.power,
      }));
      const aliveCount = loadedProcesses.filter((proc) => proc.alive).length;

      const bridgePath = path.join(home, 'web-bridge.json');
      let webBridge: {
        exists: boolean;
        port: number | null;
        pid: number | null;
        alive: boolean;
        status: 'ok' | 'warn' | 'err';
      } = { exists: false, port: null, pid: null, alive: false, status: 'warn' };
      if (fs.existsSync(bridgePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
          const port = Number.isInteger(parsed?.port) ? parsed.port : null;
          const pid = Number.isInteger(parsed?.pid) ? parsed.pid : null;
          const alive = isPidAlive(pid);
          webBridge = { exists: true, port, pid, alive, status: alive ? 'ok' : 'err' };
        } catch {
          webBridge = { exists: true, port: null, pid: null, alive: false, status: 'err' };
        }
      }

      const statuses = await collectStatuses(installed);
      const accountItems = statuses.map((s: any) => {
        const prod = products.find((pr) => pr.service === s.id);
        return {
          id: s.id,
          name: prod?.name || s.id,
          running: Boolean(s.running),
          state: String(s.account?.state || 'unknown'),
          summary: String(s.account?.summary || '未知'),
          total: Number(s.account?.total || 0),
          ready: Number(s.account?.ready || 0),
        };
      });
      const runningProducts = accountItems.filter((item) => item.running).length;
      const totalAccounts = accountItems.reduce((sum, item) => sum + item.total, 0);
      const readyAccounts = accountItems.reduce((sum, item) => sum + item.ready, 0);
      const warnProducts = accountItems.filter((item) => !item.running || item.state !== 'ok').length;

      const coolingItems = health.snapshot().filter((item) => item.cooling);
      const gatewayOnline = apiPort > 0;
      const proxyDetails = proxyConfigured
        ? Object.entries(proxyVars)
            .filter(([, val]) => Boolean(val))
            .map(([k, val]) => `${k}=${val}`)
            .join(' · ')
        : '未配置代理环境变量（直连）';

      const checks = [
        {
          id: 'node',
          label: 'Node 运行时',
          status: 'ok' as const,
          summary: process.version,
          detail: `${process.platform} / ${process.arch}`,
        },
        {
          id: 'gateway',
          label: 'API 网关',
          status: (gatewayOnline ? 'ok' : 'err') as 'ok' | 'err',
          summary: gatewayOnline ? `在线 · 端口 ${apiPort}` : '未监听',
          detail: gatewayOnline ? `127.0.0.1:${apiPort}` : apiListenError || '网关端口未就绪',
        },
        {
          id: 'proxy',
          label: '代理环境变量',
          status: (proxyValid ? 'ok' : 'warn') as 'ok' | 'warn',
          summary: proxyConfigured ? (proxyValid ? '已配置（已脱敏）' : '配置格式异常') : '未配置',
          detail: proxyDetails,
        },
        {
          id: 'plugins',
          label: '插件子进程',
          status: (aliveCount > 0 || products.length === 0 ? 'ok' : 'warn') as 'ok' | 'warn',
          summary: `${aliveCount}/${loadedProcesses.length} 存活`,
          detail: `内置产品 ${products.length} 个，已加载进程 ${loadedProcesses.length} 个`,
        },
        {
          id: 'webBridge',
          label: '网页桥接 (web-bridge.json)',
          status: webBridge.status,
          summary: webBridge.exists ? (webBridge.alive ? '进程存活' : '进程未存活') : '未生成',
          detail: webBridge.exists
            ? `端口 ${webBridge.port ?? '未知'} · PID ${webBridge.pid ?? '未知'}`
            : '仅在桌面端 Electron 主进程运行期间生成',
        },
        {
          id: 'accounts',
          label: '产品账号健康',
          status: (accountItems.length === 0 || (warnProducts === 0 && readyAccounts > 0)
            ? 'ok'
            : 'warn') as 'ok' | 'warn',
          summary: `${readyAccounts}/${totalAccounts} 可用`,
          detail: `${runningProducts}/${accountItems.length} 服务运行中${warnProducts ? ` · ${warnProducts} 项需注意` : ''}`,
        },
        {
          id: 'circuitBreakers',
          label: '模型熔断冷却',
          status: (coolingItems.length === 0 ? 'ok' : 'warn') as 'ok' | 'warn',
          summary: coolingItems.length === 0 ? '无冷却项' : `${coolingItems.length} 项冷却中`,
          detail:
            coolingItems.length === 0
              ? '所有模型健康可用'
              : coolingItems
                  .map(
                    (c) =>
                      `${c.modelId}${c.accountId ? ` (${c.accountId})` : ''} · 剩余 ${Math.ceil(c.cooldownRemainingMs / 1000)}s`,
                  )
                  .join('；'),
        },
      ];

      return redactDiagnostics({
        checkedAt: new Date().toISOString(),
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        gateway: {
          port: apiPort,
          online: gatewayOnline,
          status: gatewayOnline ? 'ok' : 'err',
        },
        proxy: {
          configured: proxyConfigured,
          valid: proxyValid,
          vars: proxyVars,
        },
        plugins: {
          loadedCount: loadedProcesses.length,
          aliveCount,
          items: loadedProcesses,
        },
        webBridge,
        accounts: {
          totalProducts: accountItems.length,
          runningProducts,
          totalAccounts,
          readyAccounts,
          warnProducts,
          items: accountItems,
        },
        cooling: coolingItems,
        checks,
      });
    }
    case 'fetchMediaPreview':
      return previewMedia(a);
    case 'storageInspect':
      return storageManager.inspect();
    case 'storageCleanCaches':
      return storageManager.cleanSafeCaches(a);
    case 'storageCleanOrphans':
      return storageManager.cleanOrphanPartitions(a);
    case 'storageCleanAssets':
      return storageManager.cleanAssets({
        maxBytes: a.maxBytes, maxAgeMs: a.maxAgeMs, dryRun: a.dryRun, activeAssetIds: activeAssetIds(),
      });
    case 'storageMaintainDb': {
      const hasActiveTasks = executing.size > 0 || scanActiveJobs();
      return ['tasks.db', 'gate.sqlite'].map(name => ({
        name, ...storageManager.maintainDatabase(name, { hasActiveTasks }),
      }));
    }
    case 'tasks':
    case 'taskDetail':
    case 'cancel':
    case 'keys':
    case 'revoke':
    case 'issueKey':
    case 'logs':
    case 'backups':
    case 'createBackup':
      return gateway(action, a);
    default:
      throw Error('未知操作');
  }
}

async function start() {
  await restorePersistedOverrides();
  await mountDevPlugins();
  if (devMounts.size > 0 && process.env.PRISMGATE_DEV_WATCH !== '0') {
    const scheduleReload = (id: string, filename: string) => {
      clearTimeout(deferredReloads.get(id));
      deferredReloads.delete(id);
      const task = changes.then(async () => {
        try {
          const remaining = pluginHost.keepAliveRemainingMs(id);
          if (remaining > 0) {
            pluginHost.appendLog(id, {
              level: 'info',
              source: 'dev-watch',
              message: `检测到文件变更（${filename}），保活期内延迟热重载`,
            });
            // 不在全局变更队列里等待，避免一个插件阻塞其他插件的安装、配置和停用。
            clearTimeout(deferredReloads.get(id));
            deferredReloads.set(id, setTimeout(() => {
              if (devWatcher) void scheduleReload(id, filename);
            }, remaining).unref());
            return;
          }
          const res = await reloadDevPluginById(id, { skipIfUnchanged: true });
          if (!res.skipped) {
            pluginHost.appendLog(id, {
              level: 'info',
              source: 'dev-watch',
              message: `检测到文件变更（${filename}），已自动热重载至 v${res.version}`,
            });
          }
        } catch (err) {
          pluginHost.appendLog(id, {
            level: 'error',
            source: 'dev-watch',
            message: `检测到文件变更（${filename}），自动热重载失败：${(err as Error)?.message || String(err)}`,
          });
        }
      });
      changes = task.then(() => {}, () => {});
      return task;
    };
    devWatcher = createDevPluginWatcher(devMounts, scheduleReload);
  }
  if (process.env.PRISMGATE_DEV === '1') pluginHost.watch();
  const api = routes.createApp();
  const requestedApiPort =
    process.env.NODE_ENV === 'test' ? 0 : Number(process.env.PRISMGATE_API_PORT ?? 18998);
  try {
    const apiUrl = await api.listen({
      host: '127.0.0.1',
      port: requestedApiPort,
    });
    apiPort = Number(new URL(apiUrl).port);
    if (!Number.isInteger(apiPort) || apiPort <= 0) {
      throw new Error('未获得有效端口');
    }
    apiAvailable = true;
    apiListenError = '';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    apiPort = 0;
    apiAvailable = false;
    apiListenError = `API 端口 ${requestedApiPort} 监听失败：${message}`;
    console.error(apiListenError);
  }
  const app = Fastify({ logger: false, bodyLimit: 13 * 1024 * 1024 });
  const token = randomBytes(32).toString('hex');
  const file = path.join(home, 'runtime.json');
  // 播放器会多次发起 Range，请求凭证只绑定单个文件，不能用于 RPC 或网关。
  app.get<{ Params: { token: string }; Querystring: { download?: string } }>('/media/:token', async (req, reply) => {
    const stream = streams.get(req.params.token);
    if (req.raw.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + previewPort ||
        req.headers.origin !== undefined || !stream || stream.until <= Date.now())
      return reply.code(403).send({ error: '预览链接无效或已过期' });
    if (req.query.download === '1') {
      const ext = stream.mime === 'audio/mpeg' ? 'mp3' : stream.mime.split('/')[1];
      reply.header('Content-Disposition', 'attachment; filename="media.' + ext + '"');
    }
    return sendAsset(req, reply, stream.file, stream.mime);
  });
  app.post('/rpc', async (req, reply) => {
    if (req.headers.origin || req.headers.authorization !== 'Bearer ' + token)
      return reply.code(403).send({ error: '无权限' });
    const { action, args } = req.body as any;
    try {
      const data = await run(action, args || {});
      const failed = data?.error || data?.body?.error || data?.status >= 400 || data?.state === 'failed';
      return { data: failed ? redactDiagnostics(data) : data };
    } catch (e) {
      return {
        error:
          e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message)
            ? redactText(e.message)
            : '无法访问来源或网关，请检查服务和包格式',
      };
    }
  });
  let port = 0;
  try {
    port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
    if (!Number.isInteger(port) || port <= 0) throw new Error('未获得有效端口');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`预览端口监听失败：${message}`);
  }
  previewPort = port;
  fs.writeFileSync(file + '.tmp', JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  function autoMaintenance() {
    try {
      if (!kernel.isMounted('core.storage') || coreConfig('core.storage').autoCleanEnabled === false) return;
      if (!executing.size && !scanActiveJobs(undefined, true)) storageManager.runAutoMaintenance();
    } catch {
      console.warn('自动存储维护失败');
    }
  }
  const timers: NodeJS.Timeout[] = [];
  if (process.env.NODE_ENV !== 'test') {
    void migrateLegacyOfficialPlugins({
      home, db, pluginHost,
      serialize(install) {
        const task = changes.then(install);
        changes = task.catch(() => {});
        return task;
      },
    }).catch(() => {
      console.warn('旧版官方插件迁移失败，将在下次启动时重试');
    });
    timers.push(setTimeout(autoMaintenance, 60_000).unref(), setInterval(autoMaintenance, 86_400_000).unref());
  }
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    requestShutdown = null;
    devWatcher?.close();
    devWatcher = null;
    for (const timer of deferredReloads.values()) clearTimeout(timer);
    deferredReloads.clear();
    timers.forEach(clearTimeout);
    const closed = await Promise.allSettled([app.close(), apiAvailable ? api.close() : Promise.resolve()]);
    let failed = closed.some(result => result.status === 'rejected');
    for (const close of [() => kernel.disposeAll(), () => pluginHost.close(), () => gateway.close(), () => db.close()]) {
      try { await close(); } catch { failed = true; }
    }
    try {
      fs.unlinkSync(file);
    } catch {}
    releaseServiceLock();
    process.exit(failed ? 1 : 0);
  }
  requestShutdown = shutdown;
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
start().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  releaseServiceLock();
  process.exit(1);
});
