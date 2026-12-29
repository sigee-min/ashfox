'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORKSPACE_LIMITS } from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '@ashfox/asset-build';
import { readRegularFileBounded } from '../../../../packages/asset-build/src/node/boundedRead';
import { cacheShape } from '../../../../packages/asset-build/src/node/cacheShape';
import {
  readCacheBinary,
  readCacheJson,
  writeCacheBinary,
  writeCacheJson,
} from '../../../../packages/asset-build/src/node/diskCache';
import { readSnapshot } from '@ashfox/asset-build';
import { withTempDir, writeFiles, workspaceConfig, writeWorkspace } from './support/workspace';

withTempDir('ashfox-read-budget-', (temp) => {
  // 1. Bounded regular-file reader: exact limit succeeds, +1 byte fails closed, symlink & directory fail closed.
  const exact = path.join(temp, 'exact.txt');
  const over = path.join(temp, 'over.txt');
  fs.writeFileSync(exact, '12345');
  fs.writeFileSync(over, '123456');
  const okRes = readRegularFileBounded(exact, 5);
  assert.equal(okRes.status, 'ok');
  assert.deepEqual(okRes.bytes, Buffer.from('12345'));
  assert.equal(readRegularFileBounded(over, 5).status, 'over-budget');
  const link = path.join(temp, 'link.txt');
  fs.symlinkSync(exact, link);
  assert.notEqual(readRegularFileBounded(link, 16).status, 'ok');
  assert.notEqual(readRegularFileBounded(temp, 16).status, 'ok');

  // 2. Non-regular FIFO fails closed without hanging.
  if (process.platform !== 'win32') {
    const fifo = path.join(temp, 'pipe.json');
    if (spawnSync('mkfifo', [fifo]).status === 0) {
      assert.notEqual(readRegularFileBounded(fifo, 1024).status, 'ok');
    }
  }

  // 3. Disk cache reader rejects malformed/wrong-shape payloads without throwing.
  const cacheDir = path.join(temp, 'cache');
  const cache = { directory: cacheDir, fingerprint: 'test', enabled: true };
  const shape = cacheShape.record({ name: cacheShape.text });
  writeCacheJson(cache, 'ok', { name: 'a' });
  assert.deepEqual(readCacheJson(cache, 'ok', shape), { name: 'a' });
  writeCacheJson(cache, 'bad', { name: 123 });
  assert.equal(readCacheJson(cache, 'bad', shape), null);
  writeCacheBinary(cache, 'bin', { name: 'a' }, [new Uint8Array([1, 2])]);
  const hit = readCacheBinary(cache, 'bin', (v): v is { name: string } => shape(v));
  assert.ok(hit && hit.meta.name === 'a' && hit.blobs[0]!.length === 2);

  // Local overrides consume the authored UTF-8 budget, including multibyte text.
  const ws = path.join(temp, 'ws');
  const chunk = '//' + 'é'.repeat(DEFAULT_WORKSPACE_LIMITS.maxSourceBytes / 16 - 1);
  writeFiles(
    ws,
    Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        `library/std/test/a${i}.ashfox`,
        chunk + (i ? '' : 'x'),
      ]),
    ),
  );
  assert.throws(
    () =>
      readSnapshot(
        writeWorkspace(
          ws,
          workspaceConfig(
            'test',
            [
              {
                name: 'test',
                root: 'assets/models',
                manifest: {
                  format: 'ashfox-package',
                  version: 1,
                  entries: [{ name: 'a', path: 'a.ashfox' }],
                  modules: [],
                  dependencies: [],
                },
              },
            ],
            { include: ['**/*.ashfox'] },
          ),
        ),
      ),
    (err: unknown) => err instanceof BuildFailure && err.code === 'source.budget',
  );

  console.log('read budgets: bounded reader, diskCache, and stdlib boundary checks ok');
});
