import { createHash, randomUUID } from 'node:crypto';
import { resolvePluginConfig } from './validation.mjs';

// 没有 revision 的历史记录也能参与条件更新，读取时不改写数据库。
function revision(row) {
  return row.revision ?? row.sessionRevision ?? createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

// 必须在持有存储的宿主内同步完成比较与写入，不能拆成两次 Worker RPC。
export function updateAccount(store, key, { accountId, expectedRevision, patch } = {}) {
  if (typeof accountId !== 'string' || !accountId || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
      ['id', 'revision', '__proto__', 'constructor', 'prototype'].some(k => Object.hasOwn(patch, k))) return false;
  const rows = store.read(key);
  if (!Array.isArray(rows)) return false;
  const index = rows.findIndex(row => row?.id === accountId);
  if (index < 0 || revision(rows[index]) !== expectedRevision) return false;
  const next = rows.slice();
  next[index] = { ...rows[index], ...patch, revision: randomUUID() };
  store.save(key, next);
  return true;
}

export function readConfig(manifest, store) {
  const saved = store.read('plugin-config/' + manifest.id) ?? store.read('ext-config/' + manifest.id);
  return resolvePluginConfig(manifest, saved).config;
}

export function contextCapabilities(manifest, store, update, snapshot) {
  const id = manifest.id;
  const key = 'ext-accounts/' + id;
  const provider = !manifest.pluginKind || manifest.pluginKind === 'provider';
  // 面板和中间件保留旧的可枚举配置快照，不把方法传入 JSON 响应。
  const config = { ...snapshot };
  Object.defineProperty(config, 'get', { value: () => readConfig({ ...manifest, id }, store) });
  return {
    config,
    accounts: {
      list() {
        const rows = provider && store.read(key);
        return Array.isArray(rows) ? rows.filter(row => row?.id).map(row => ({ ...row, revision: revision(row) })) : [];
      },
      update(accountId, expectedRevision, patch) {
        if (!provider) return false;
        const request = { accountId, expectedRevision, patch };
        return update ? update(key, request) : updateAccount(store, key, request);
      },
    },
    lifecycle: { isRunning: () => !store.read('stopped') },
  };
}
