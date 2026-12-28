import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { products } from './packages.js';

export function executor(home: string) {
  const root = path.resolve(__dirname, '../..');
  const embedded = path.join(root, 'runtime/python/python.exe');
  const python = fs.existsSync(embedded)
    ? embedded
    : process.platform === 'win32'
      ? path.join(root, '.venv/Scripts/python.exe')
      : 'python3';
  const file = process.env.NODE_ENV === 'test' ? 'fixture.py' : 'worker.py';
  const child = spawn(python, ['-X', 'utf8', '-u', path.resolve(__dirname, '..', file)], {
    cwd: root,
    env: { ...process.env, PRISMGATE_NEXT_HOME: home },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let serial = 0,
    closed = false;
  type Job = { resolve: (value: any) => void; reject: (e: Error) => void; chunk?: (data: Buffer) => void };
  const jobs = new Map<number, Job>();
  function close() {
    closed = true;
    for (const job of jobs.values()) job.reject(Error('产品执行器已退出，请重启后台'));
    jobs.clear();
  }
  child.once('error', close).once('exit', close);
  child.stdin.on('error', close);
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const job = jobs.get(msg.id);
    if (!job) return;
    if (msg.chunk !== undefined) {
      job.chunk?.(Buffer.from(msg.chunk, 'base64'));
      return;
    }
    jobs.delete(msg.id);
    if (msg.error) job.reject(Error(msg.error));
    else job.resolve(msg.value);
  });
  return (action: string, args: any = {}, chunk?: Job['chunk']) =>
    new Promise<any>((resolve, reject) => {
      if (closed || jobs.size >= 64) throw Error('产品执行器不可用或繁忙');
      const id = ++serial;
      const service = products.find((p) => p.id === args.product)?.service;
      jobs.set(id, { resolve, reject, chunk });
      child.stdin.write(JSON.stringify({ id, action, args: { ...args, service } }) + '\n');
    });
}
