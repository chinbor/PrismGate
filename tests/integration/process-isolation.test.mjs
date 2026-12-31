import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const pluginsDir = useProviders({ alpha: {}, beta: {} });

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
  const data = new Map();
  const host = new PluginHost({
    pluginsRoot: pluginsDir,
    read: (key) => data.get(key),
    save: (k, v) => data.set(k, v),
  });
  t.after(() => host.close());
  function install(id, version) {
    const dir = join(pluginsDir, id);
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
  install('alpha', 1);
  install('beta', 1);
  await assert.rejects(host.loadOne('../alpha'));
  const status = (id) => host.callPlugin(id, 'status');
  await host.powerAll('start');
  assert.equal((await status('alpha')).running, true);
  await host.powerAll('stop');
  assert.equal((await status('alpha')).running, false);
  const a = await status('alpha'),
    b = await status('beta');
  assert.notEqual(a.threadId, process.pid);
  assert.notEqual(a.threadId, b.threadId);
  const inFlight = host.callPlugin('alpha', 'testModel', { delay: 180 });
  install('alpha', 2);
  const reload = host.loadOne('alpha', true);
  assert.equal(await inFlight, a.threadId);
  await reload;
  const c = await status('alpha');
  assert.equal(c.version, 2);
  assert.notEqual(c.threadId, a.threadId);
  await assert.rejects(host.callPlugin('alpha', 'testModel', { crash: true }));
  assert.equal((await status('beta')).threadId, b.threadId);
  const recovered = await status('alpha');
  assert.equal(recovered.version, 2);
  assert.notEqual(recovered.threadId, c.threadId);
});
