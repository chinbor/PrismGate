import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { checkRelease } from '../../scripts/check-release.mjs';

test('宿主、锁文件、下载文件名、变更说明与发布标签必须一致', () => {
  const root = resolve(import.meta.dirname, '../..');
  const version = checkRelease(root);
  assert.equal(checkRelease(root, 'v' + version), version);
  assert.throws(() => checkRelease(root, 'v' + version + '.99'), /发布标签/);
});
