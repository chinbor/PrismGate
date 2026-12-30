import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

test('内置插件进程隔离、无损热更新及故障恢复', async (t) => {
  const output = join(desktopDir, 'dist', 'host-test.cjs');
  await build({
    entryPoints: [resolve(root, 'packages/gateway/src/plugin-host.ts')],
    platform: 'node',
    bundle: true,
    packages: 'external',
    nodePaths: [join(desktopDir, 'node_modules')],
    outfile: output,
  });
  t.after(() => rmSync(output, { force: true }));
  const { PluginHost } = desktopRequire(output);
  const pluginsDir = mkdtempSync(join(tmpdir(), 'Prism 线程 '));
  const data = new Map();
  const host = new PluginHost({
    pluginsRoot: pluginsDir,
    read: (key) => data.get(key),
    save: (k, v) => data.set(k, v),
  });
  t.after(async () => {
    await host.close();
    rmSync(pluginsDir, { recursive: true, force: true });
  });
  function install(id, version) {
    const dir = join(pluginsDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'prism-plugin.json'),
      JSON.stringify({ id, protocolVersion: 1, entry: 'index.mjs' }),
    );
    writeFileSync(
      join(dir, 'index.mjs'),
      `
     const threadId=process.pid; let running=false;
     export default {id:'${id}',power:(_,op)=>{running=op==="start"},isRunning:()=>running,status:()=>({running,threadId,version:${version}}),
       async testModel(ctx,args){
         if(args.crash)process.exit(1);
         ctx.store.save('scope',threadId);
         await new Promise(resolve=>setTimeout(resolve,args.delay));
         return ctx.store.read('scope');
       }};
   `,
    );
  }
  install('flow', 1);
  install('grok', 1);
  await assert.rejects(host.loadOne('../flow'));
  const status = (id) => host.callPlugin(id, 'status');
  await host.powerAll('start');
  assert.equal((await status('flow')).running, true);
  await host.powerAll('stop');
  assert.equal((await status('flow')).running, false);
  const a = await status('flow'),
    b = await status('grok');
  assert.notEqual(a.threadId, process.pid);
  assert.notEqual(a.threadId, b.threadId);
  const inFlight = host.callPlugin('flow', 'testModel', { delay: 180 });
  install('flow', 2);
  const reload = host.loadOne('flow', true);
  assert.equal(await inFlight, a.threadId);
  await reload;
  const c = await status('flow');
  assert.equal(c.version, 2);
  assert.notEqual(c.threadId, a.threadId);
  await assert.rejects(host.callPlugin('flow', 'testModel', { crash: true }));
  assert.equal((await status('grok')).threadId, b.threadId);
  const recovered = await status('flow');
  assert.equal(recovered.version, 2);
  assert.notEqual(recovered.threadId, c.threadId);
});
