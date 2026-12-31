#!/usr/bin/env node
/**
 * PrismGate 纯 Node 插件开发调试与脚手架工具。
 *
 * 用法：
 *   node scripts/plugin-dev.mjs new <id> [--name 名称] [--family 生态] [--baseUrl https://api.example.com/v1]
 *   node scripts/plugin-dev.mjs dev <plugin-dir> [--watch]
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from '../packages/plugin-sdk/check.mjs';

import { instantiate } from '../packages/plugin-sdk/instantiate.mjs';

const [, , cmd, target, ...rest] = process.argv;

function parseFlags(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) out[k] = true;
      else {
        out[k] = next;
        i++;
      }
    }
  }
  return out;
}

const flags = parseFlags(rest);

if (cmd === 'new' || cmd === 'check') {
  await import('../packages/plugin-sdk/cli.mjs');
  process.exit(process.exitCode ?? 0);
}

if (cmd === 'dev') {
  if (!target) {
    console.error('用法: npm run plugin:dev --prefix desktop -- <插件目录> [--watch]');
    process.exit(1);
  }
  const dir = path.resolve(process.cwd(), target);
  const memoryStore = new Map();
  const preinstallPath = path.resolve(import.meta.dirname, '../config/preinstalled.json');
  const internal = fs.existsSync(preinstallPath) && path.dirname(fs.realpathSync(dir)) === fs.realpathSync(path.resolve(import.meta.dirname, '../plugins')) &&
    JSON.parse(fs.readFileSync(preinstallPath, 'utf8')).includes(path.basename(dir));

  async function verifyOnce() {
    if (!internal) {
      const m = inspect(dir);
      console.log(m.id + '@' + m.version + ' 校验通过');
      return;
    }
    const pkgPath = path.join(dir, 'package.json');
    const mfPath = path.join(dir, 'prism-plugin.json');
    if (!fs.existsSync(pkgPath) || !fs.existsSync(mfPath)) {
      throw new Error('缺少 package.json 或 prism-plugin.json');
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    if (pkg.version !== mf.version) throw new Error(`版本号不一致: ${pkg.version} !== ${mf.version}`);
    const entryPath = path.resolve(dir, mf.entry || pkg.main || 'index.mjs');
    const mod = await import(pathToFileURL(entryPath).href + `?t=${Date.now()}`);
    const plugin = instantiate(mod.default);
    if (!plugin || typeof plugin.status !== 'function' || typeof plugin.accounts !== 'function') {
      throw new Error('插件必须默认导出包含 status() 与 accounts() 的标准 PrismGatePlugin 对象');
    }
    const ctx = {
      pluginDir: dir,
      manifest: mf,
      store: {
        read: (k) => memoryStore.get(k) ?? null,
        save: (k, v) => memoryStore.set(k, v),
      },
      bridge: async (action) => (action === 'accounts' ? [] : []),
    };
    const st = await plugin.status(ctx);
    const guides = typeof plugin.guides === 'function' ? plugin.guides(ctx) : [];
    console.log(
      JSON.stringify(
        {
          ok: true,
          package: `${pkg.name}@${pkg.version}`,
          id: mf.id,
          family: mf.family,
          capabilities: mf.capabilities,
          status: st,
          guidesCount: guides.length,
        },
        null,
        2,
      ),
    );
  }

  try {
    await verifyOnce();
  } catch (e) {
    console.error('[plugin-dev] 校验失败:', e.message);
    if (!flags.watch) process.exit(1);
  }

  if (flags.watch) {
    console.log(`[plugin-dev] 监听 ${dir} 中，保存文件自动重载校验...`);
    let timer;
    fs.watch(dir, (_evt, file) => {
      if (!file || !['index.mjs', 'prism-plugin.json', 'package.json'].includes(String(file))) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        console.log(`\n[plugin-dev] 检测到 ${file} 变更，重新加载...`);
        try {
          await verifyOnce();
        } catch (e) {
          console.error('[plugin-dev] 校验失败:', e.message);
        }
      }, 120);
    });
  }
  process.exitCode = 0;
} else {
  console.error('未知命令。支持: new | dev');
  process.exit(1);
}
