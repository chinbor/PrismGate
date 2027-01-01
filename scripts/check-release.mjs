import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function checkRelease(root, tag) {
  const read = file => readFileSync(resolve(root, file), 'utf8');
  const json = file => JSON.parse(read(file));
  const version = json('package.json').version;
  assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  if (tag) assert.equal(tag, 'v' + version, '发布标签与源码版本不一致');
  for (const file of ['desktop/package.json', 'desktop/package-lock.json', 'packages/gateway/package.json']) {
    assert.equal(json(file).version, version, file + ' 版本不一致');
  }
  assert.equal(json('desktop/package-lock.json').packages[''].version, version, '锁文件根包版本不一致');
  const zip = 'PrismGate-Desktop-v' + version + '-windows-amd64.zip';
  assert.ok(read('README.md').includes(zip), 'README 下载文件名与版本不一致');
  const changes = read('CHANGELOG.md').split(/^##\s+/m).slice(1);
  const [title, ...lines] = (changes[0] ?? '').split(/\r?\n/);
  assert.equal(title.split(/\s/)[0], 'v' + version, '变更日志首个版本与源码不一致');
  assert.ok(lines.join('').trim(), '缺少本版变更说明');
  return version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined;
  console.log('发布材料校验通过', checkRelease(resolve(import.meta.dirname, '..'), tag));
}
