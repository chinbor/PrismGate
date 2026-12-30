import { parentPort, workerData } from 'node:worker_threads';
import { createOpenAIHttpPlugin } from './index.mjs';

function configure({ manifest, accounts }) {
  const { id, capabilities, runtime } = manifest;
  const plugin = createOpenAIHttpPlugin({ id, capabilities, baseUrl: runtime.baseUrl });
  const ctx = { store: { read: () => accounts } };
  return { plugin, ctx };
}
let current = configure(workerData);
parentPort.on('message', async ({ seq, action, body }) => {
  if (action === 'configure') {
    current = configure(body);
    return;
  }
  const { plugin, ctx } = current;
  try {
    const result = action === 'models' ? await plugin.models(ctx) : await plugin.execute(ctx, body);
    parentPort.postMessage({ seq, result });
  } catch {
    parentPort.postMessage({ seq, failed: true });
  }
});
