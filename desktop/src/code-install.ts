import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bundleDigest, safeFile } from './code-bundle.js';
import type { PluginHost } from './plugin-host.js';

type CodeInstallDependencies = {
  home: string;
  pluginHost: Pick<PluginHost, 'registerExternal' | 'unregisterExternal' | 'has'>;
  products: readonly { service: string }[];
  saveCodeVersion: (id: string, installed: Record<string, any>) => void;
};

export function createCodeInstaller({ home, pluginHost, products, saveCodeVersion }: CodeInstallDependencies) {
  const installedRoot = path.resolve(home, 'installed-plugins');
  fs.mkdirSync(installedRoot, { recursive: true, mode: 0o700 });
  function codeDir(id: string) {
    if (!/^[a-z][a-z0-9-]{1,62}$/.test(id) || !fs.lstatSync(installedRoot).isDirectory())
      throw Error('插件目录无效');
    return path.join(installedRoot, id);
  }
  function prevCodeDir(id: string) {
    return codeDir(id) + '.prev';
  }
  function verifyCodeSnapshot(dir: string, item: any) {
    if (!item?.codePlugin || !Array.isArray(item.fileList) || !fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory())
      throw Error('上一版本快照目录不可用');
    const realDir = fs.realpathSync(dir);
    const files: Record<string, string> = {};
    for (const name of item.fileList) {
      if (!safeFile(name)) throw Error('快照文件名无效');
      const full = path.join(realDir, name);
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.size > 262144) throw Error('快照文件无效');
      const real = fs.realpathSync(full);
      if (!real.startsWith(realDir + path.sep)) throw Error('快照文件路径越界');
      files[name] = fs.readFileSync(real, 'utf8');
    }
    if (bundleDigest(item.fileList, files) !== item.bundleSha256) throw Error('上一版本快照完整性校验失败');
  }

  async function installCode(item: any, files: Record<string, string>, installed: any) {
    const { id, fileList } = item;
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const old = installed[id];
    if (!files || Object.keys(files).length !== fileList.length || bundleDigest(fileList, files) !== item.bundleSha256)
      throw Error('安装文件与预览不一致');
    if (products.some(p => p.service === item.service) ||
        Object.values(installed).some((x: any) => x.current.id !== id && x.current.service === item.service))
      throw Error('插件服务标识冲突');
    const stage = fs.mkdtempSync(path.join(installedRoot, '.stage-'));
    const backup = stage + '-old';
    const retired = stage + '-prev';
    let moved = false, replaced = false, snapshotSaved = false, retiredPrev = false;
    try {
      for (const name of fileList) {
        const dest = path.join(stage, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dest, files[name], { flag: 'wx', mode: 0o600 });
      }
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        if (!old?.current.codePlugin || !fs.lstatSync(dir).isDirectory()) throw Error('插件目录冲突');
        fs.renameSync(dir, backup);
        moved = true;
      }
      fs.renameSync(stage, dir);
      replaced = true;
      const enabled = old?.enabled ?? true;
      if (enabled) pluginHost.registerExternal(item, dir);
      let previous = null;
      if (moved && old?.current?.codePlugin) {
        if (fs.existsSync(prevDir)) {
          fs.renameSync(prevDir, retired);
          retiredPrev = true;
        }
        fs.renameSync(backup, prevDir);
        previous = old.current;
        snapshotSaved = true;
      }
      installed[id] = { current: item, previous, enabled };
      saveCodeVersion(id, installed);
    } catch (error) {
      if (replaced) {
        await pluginHost.unregisterExternal(id);
        fs.renameSync(dir, stage);
      }
      if (moved) fs.renameSync(snapshotSaved ? prevDir : backup, dir);
      if (retiredPrev) fs.renameSync(retired, prevDir);
      if (old?.enabled && !pluginHost.has(id) && fs.existsSync(dir)) pluginHost.registerExternal(old.current, dir);
      throw error;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    if (retiredPrev) cleanupSnapshot(retired);
    return true;
  }

  function cleanupSnapshot(dir: string) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch { console.warn('插件临时快照清理失败'); }
  }

  async function rollbackCode(id: string, installed: any) {
    const old = installed[id];
    if (!old?.current?.codePlugin || !old?.previous?.codePlugin) throw Error('没有可回滚的代码插件旧版本');
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    if (old.previous.id !== id || products.some(p => p.service === old.previous.service) ||
        Object.values(installed).some((x: any) => x.current.id !== id && x.current.service === old.previous.service))
      throw Error('旧版本插件标识或服务冲突');
    verifyCodeSnapshot(prevDir, old.previous);
    const temp = path.join(installedRoot, '.rollback-' + randomUUID().slice(0, 8));
    let movedCur = false, restoredPrev = false;
    try {
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        fs.renameSync(dir, temp);
        movedCur = true;
      }
      fs.renameSync(prevDir, dir);
      restoredPrev = true;
      if (old.enabled) pluginHost.registerExternal(old.previous, dir);
      installed[id] = { current: old.previous, previous: null, enabled: old.enabled };
      saveCodeVersion(id, installed);
    } catch (error) {
      if (restoredPrev) {
        await pluginHost.unregisterExternal(id);
        fs.renameSync(dir, prevDir);
      }
      if (movedCur) fs.renameSync(temp, dir);
      if (old.enabled && !pluginHost.has(id) && fs.existsSync(dir)) pluginHost.registerExternal(old.current, dir);
      throw error;
    }
    if (movedCur) cleanupSnapshot(temp);
    return true;
  }

  return { codeDir, prevCodeDir, installCode, rollbackCode };
}
