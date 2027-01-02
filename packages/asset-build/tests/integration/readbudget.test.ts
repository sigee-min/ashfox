'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_WORKSPACE_LIMITS } from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure } from '@ashfox/asset-build';
import { readRegularFileBounded } from '../../../../packages/asset-build/src/node/boundedRead';
import { cacheShape } from '../../../../packages/asset-build/src/node/cacheShape';
import { readCacheJson, writeCacheJson } from '../../../../packages/asset-build/src/node/diskCache';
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
  const cache = { directory: cacheDir, fingerprint: 'test', enabled: true, since: 0 };
  const shape = cacheShape.record({ name: cacheShape.text });
  writeCacheJson(cache, 'ok', { name: 'a' });
  assert.deepEqual(readCacheJson(cache, 'ok', shape), { name: 'a' });
  writeCacheJson(cache, 'bad', { name: 123 });
  assert.equal(readCacheJson(cache, 'bad', shape), null);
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

  // 4. Source compiler identity tracks runtime JS, JSON, and voxel WASM across fresh processes.
  const repo = path.resolve(__dirname, '../../../..'),
    reg = path.join(repo, 'scripts/tests/tsRegister.js'),
    [coA, coB] = [path.join(temp, 'co-a'), path.join(temp, 'co-b')],
    links =
      'node_modules packages/audio-core/src packages/engine-core/src packages/library/sdk/language packages/library/sdk/content',
    copies =
      'packages/asset-build/src packages/internal-contracts/src packages/library/sdk/spec packages/library/sdk/voxel-core/generated docs/public.json';
  for (const dir of [coA, coB]) {
    for (const r of links.split(' ')) {
      fs.mkdirSync(path.dirname(path.join(dir, r)), { recursive: true });
      fs.symlinkSync(path.join(repo, r), path.join(dir, r), 'junction');
    }
    for (const r of copies.split(' '))
      fs.cpSync(path.join(repo, r), path.join(dir, r), { recursive: true });
  }
  const probe = (co: string, w = false): string => {
    const code = `const d=require(${JSON.stringify(path.join(co, 'packages/asset-build/src/node/diskCache.ts'))}),c=d.createDiskCache(${JSON.stringify(co)},'t',{cacheDir:${JSON.stringify(path.join(temp, 'id-cache'))}}),k='p-'+c.fingerprint;${w ? `d.writeCacheJson(c,k,{ok:true});process.stdout.write('W')` : `process.stdout.write(d.readCacheJson(c,k,(v)=>typeof v==='object'&&v!==null)?'H':'M')`}`;
    const r = spawnSync(process.execPath, ['-r', reg, '-e', code], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout : `ERR:${r.status}:${r.stderr.trim().slice(0, 120)}`;
  };
  assert.deepEqual([probe(coA, true), probe(coA), probe(coB)], ['W', 'H', 'H']);
  const wasm = 'packages/library/sdk/voxel-core/generated/ashfox-voxel.wasm';
  for (const [rel, op, want] of [
    [wasm, 'edit', 'M'],
    ['packages/internal-contracts/src/crc32.js', 'edit', 'M'],
    ['packages/library/sdk/spec/regionalVectors.json', 'edit', 'M'],
    ['docs/public.json', 'edit', 'M'],
    ['packages/internal-contracts/src/_added.js', 'add', 'M'],
    [wasm, 'unlink', 'ERR:'],
    ['docs/public.json', 'unlink', 'ERR:'],
  ] as const) {
    const t = path.join(coA, rel),
      orig = op === 'add' ? null : fs.readFileSync(t);
    if (op === 'unlink') fs.unlinkSync(t);
    else fs.writeFileSync(t, orig ? Buffer.concat([orig, Buffer.from('\n')]) : 'module.exports=1;');
    const got = probe(coA);
    assert.ok(want === 'ERR:' ? got.startsWith(want) : got === want, `${op} ${rel}: got ${got}`);
    orig ? fs.writeFileSync(t, orig) : fs.unlinkSync(t);
  }
  console.log('read budgets: bounded reader, diskCache, and stdlib boundary checks ok');
});
