import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { list } from 'tar';
import { products, inspectProvider, providerDirs } from './packages.js';
import type { PluginHost } from './plugin-host.js';

// 仅展开普通文件。不执行 lifecycle，不自动信任，不允许目录链接、设备名或 NTFS 数据流。
function unpack(data: Buffer, dir: string) {
  const seen = new Set<string>();
  let error = false;
  const archive = list({
    sync: true,
    strict: true,
    onReadEntry(entry) {
      const [prefix, ...parts] = entry.path.split('/');
      const key = parts.join('/').toLowerCase();
      if (
        prefix !== 'package' ||
        !key ||
        entry.type !== 'File' ||
        seen.size >= 2048 ||
        seen.has(key) ||
        parts.some(
          (p) =>
            !/^[-@a-zA-Z0-9_.+]+$/.test(p) ||
            p.endsWith('.') ||
            /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(p),
        )
      ) {
        error = true;
        return;
      }
      seen.add(key);
      const chunks: Buffer[] = [];
      entry.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      entry.on('end', () => {
        if (error) return;
        const file = path.join(dir, ...parts);
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, Buffer.concat(chunks), { flag: 'wx', mode: 0o600 });
        } catch {
          error = true;
        }
      });
    },
  });
  archive.end(gunzipSync(data, { maxOutputLength: 16 * 1024 * 1024 }));
  if (error || !seen.has('package.json') || !seen.has('prism-plugin.json'))
    throw Error('压缩包内容不符合要求');
}

export function localProviders(
  home: string,
  host: PluginHost,
  read: (k: string) => any,
  save: (k: string, v: any) => void,
) {
  const root = path.join(home, 'providers');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const check = (dir: string) => {
    const m = inspectProvider(dir);
    if (m.adapter !== 'node-stdio' || !fs.lstatSync(path.join(dir, m.entry)).isFile())
      throw Error('仅支持独立 Prism 通用包');
    if (
      products.some((x) => x.id === m.id || x.service === m.id) ||
      Object.hasOwn(read('plugins') || {}, m.id)
    )
      throw Error('插件标识冲突');
    return m;
  };
  function register(m: any, dir: string) {
    providerDirs.set(m.id, dir);
    products.push({ ...m, local: true });
  }
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue;
    try {
      const dir = path.join(root, d.name);
      const m = check(dir);
      if (m.id === d.name) register(m, dir);
    } catch {
      console.error('本地插件未通过校验');
    }
  }
  return {
    install(file: string) {
      const stat = fs.lstatSync(file);
      if (!file.endsWith('.tgz') || !stat.isFile() || stat.size > 8 * 1024 * 1024)
        throw Error('请选择 8 MiB 以内的 npm 压缩包');
      const data = fs.readFileSync(file);
      const temp = fs.mkdtempSync(path.join(root, '.incoming-'));
      try {
        unpack(data, temp);
        const m = check(temp),
          dest = path.join(root, m.id);
        if (fs.existsSync(dest)) throw Error('请先卸载原版本');
        save('trust/' + m.id, null);
        fs.renameSync(temp, dest);
        register(m, dest);
        return { id: m.id, sha256: createHash('sha256').update(data).digest('hex') };
      } finally {
        if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true, force: true });
      }
    },
    async remove(id: string) {
      const dir = providerDirs.get(id);
      if (!dir || path.dirname(dir) !== root || path.basename(dir) !== id || !fs.lstatSync(dir).isDirectory())
        throw Error('未安装该本地插件');
      await host.authorize(id, null);
      fs.rmSync(dir, { recursive: true, maxRetries: 3 });
      providerDirs.delete(id);
      products.splice(
        products.findIndex((p) => p.id === id),
        1,
      );
      const groups = (read('groups') || [])
        .map((g: any) => ({ ...g, targets: g.targets.filter((x: string) => !x.startsWith(id + '/')) }))
        .filter((g: any) => g.targets.length);
      save('groups', groups);
      return true;
    },
  };
}
