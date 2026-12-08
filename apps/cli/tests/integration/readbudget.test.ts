'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuildFailure } from '@ashfox/asset-build';
import { readRegularFileBounded } from '../../../../packages/asset-build/src/node/boundedRead';
import {
  createDiskCache,
  readCacheBinary,
  readCacheJson,
  writeCacheBinary,
  writeCacheJson,
} from '../../../../packages/asset-build/src/node/diskCache';
import { resolveEffectiveStdLibraries } from '../../../../packages/asset-build/src/node/stdlib';

const MAX_STD_FILES = 1024;
const MAX_STD_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_CACHE_JSON_BYTES = 16 * 1024 * 1024;
const MIB = 1024 * 1024;

const withEnv = <T>(key: string, value: string | undefined, fn: () => T): T => {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
};

const withReportedFstatSize = <T>(reportedSize: number, fn: () => T): T => {
  const original = fs.fstatSync;
  Reflect.set(fs, 'fstatSync', (fd: number) => {
    const real = original(fd);
    return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      size: reportedSize,
    });
  });
  try {
    return fn();
  } finally {
    Reflect.set(fs, 'fstatSync', original);
  }
};

const assertBudgetFailure = (fn: () => unknown, expectedFragment: string): void => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof BuildFailure, `expected BuildFailure, got ${String(error)}`);
    assert.equal(error.code, 'source.budget');
    assert.ok(
      error.message.includes(expectedFragment),
      `expected ${expectedFragment} in ${error.message}`,
    );
    return true;
  });
};

const makeStdSource = (byteLength: number): string => {
  const header = 'ashfox 1\n// ';
  assert.ok(byteLength >= header.length);
  return header + 'x'.repeat(byteLength - header.length);
};

const withMaxAllocAssert = <T>(maxAllowedBytes: number, fn: () => T): T => {
  const original = Buffer.allocUnsafe;
  Reflect.set(Buffer, 'allocUnsafe', (size: number) => {
    assert.ok(
      size <= maxAllowedBytes,
      `Buffer.allocUnsafe(${size}) exceeded read budget ${maxAllowedBytes}`,
    );
    return original(size);
  });
  try {
    return fn();
  } finally {
    Reflect.set(Buffer, 'allocUnsafe', original);
  }
};

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-read-budget-'));
try {
  // 1. Bounded reader: exact limit, over-budget, zero-budget, and concurrent growth after fstat.
  const exactFile = path.join(temp, 'exact.bin');
  const exactData = Buffer.alloc(64, 0x41);
  fs.writeFileSync(exactFile, exactData);

  const okExact = readRegularFileBounded(exactFile, 64);
  assert.equal(okExact.status, 'ok');
  assert.equal(Buffer.compare(okExact.bytes, exactData), 0);

  const overOne = withMaxAllocAssert(63, () => readRegularFileBounded(exactFile, 63));
  assert.equal(overOne.status, 'over-budget');

  const emptyFile = path.join(temp, 'empty.bin');
  fs.writeFileSync(emptyFile, Buffer.alloc(0));
  assert.equal(readRegularFileBounded(emptyFile, 0).status, 'ok');
  assert.equal(readRegularFileBounded(exactFile, 0).status, 'over-budget');

  // Simulate concurrent growth after fstat: file is 64 bytes on disk, fstat reports 32.
  const grownWithin = withMaxAllocAssert(64, () =>
    withReportedFstatSize(32, () => readRegularFileBounded(exactFile, 64)),
  );
  assert.equal(grownWithin.status, 'ok');
  assert.equal(Buffer.compare(grownWithin.bytes, exactData), 0);

  const grownOver = withMaxAllocAssert(63, () =>
    withReportedFstatSize(32, () => readRegularFileBounded(exactFile, 63)),
  );
  assert.equal(grownOver.status, 'over-budget');

  const grownPastExact = withMaxAllocAssert(63, () =>
    withReportedFstatSize(63, () => readRegularFileBounded(exactFile, 63)),
  );
  assert.equal(grownPastExact.status, 'over-budget');

  // 2. Disk cache: exact boundary hit and 1-byte over-budget miss for JSON and binary entries.
  const cacheDir = path.join(temp, 'cache');
  const cache = createDiskCache(temp, 'ashfox-readbudget-test:1', { cacheDir });

  const jsonPayload = { kind: 'budget-check', items: ['alpha', 'beta', 'gamma'] };
  writeCacheJson(cache, 'json-boundary', jsonPayload);
  const jsonSize = fs.statSync(path.join(cacheDir, 'json-boundary.json')).size;

  const jsonHit = withEnv('ASHFOX_CACHE_BUDGET_MB', String(jsonSize / MIB), () =>
    readCacheJson<typeof jsonPayload>(cache, 'json-boundary'),
  );
  assert.deepEqual(jsonHit, jsonPayload, 'largest accepted JSON cache file hits');

  const jsonMiss = withEnv('ASHFOX_CACHE_BUDGET_MB', String((jsonSize - 1) / MIB), () =>
    readCacheJson<typeof jsonPayload>(cache, 'json-boundary'),
  );
  assert.equal(jsonMiss, null, '1-byte over-budget JSON cache file is treated as a miss');

  const binMeta = { id: 'mesh', parts: 2 };
  const binBlobs = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([9, 8, 7])];
  writeCacheBinary(cache, 'bin-boundary', binMeta, binBlobs);
  const binSize = fs.statSync(path.join(cacheDir, 'bin-boundary.bin')).size;

  const binHit = withEnv('ASHFOX_CACHE_BUDGET_MB', String(binSize / MIB), () =>
    readCacheBinary<typeof binMeta>(cache, 'bin-boundary'),
  );
  assert.ok(binHit !== null, 'largest accepted binary cache file hits');
  assert.deepEqual(binHit.meta, binMeta);
  assert.equal(binHit.blobs.length, 2);
  assert.deepEqual(Array.from(binHit.blobs[0]!), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(binHit.blobs[1]!), [9, 8, 7]);

  const binMiss = withEnv('ASHFOX_CACHE_BUDGET_MB', String((binSize - 1) / MIB), () =>
    readCacheBinary<typeof binMeta>(cache, 'bin-boundary'),
  );
  assert.equal(binMiss, null, '1-byte over-budget binary cache file is treated as a miss');

  // Default per-file JSON cap (16 MiB) rejects an oversized file even under default 1024 MiB budget.
  const hugeJsonPath = path.join(cacheDir, 'huge-json.json');
  const hugeFd = fs.openSync(hugeJsonPath, 'w');
  try {
    fs.ftruncateSync(hugeFd, DEFAULT_MAX_CACHE_JSON_BYTES + 1);
  } finally {
    fs.closeSync(hugeFd);
  }
  const hugeMiss = withEnv('ASHFOX_CACHE_BUDGET_MB', undefined, () =>
    withMaxAllocAssert(DEFAULT_MAX_CACHE_JSON_BYTES, () => readCacheJson(cache, 'huge-json')),
  );
  assert.equal(hugeMiss, null, 'oversized JSON cache file above per-file limit is a miss');

  // 3. Stdlib: exact single-file byte limit, 1-byte over-budget, aggregate K>=2 limit, file-count limit.
  const stdExactWs = path.join(temp, 'std-exact');
  fs.mkdirSync(path.join(stdExactWs, 'library/std/test'), { recursive: true });
  const exactStdText = makeStdSource(MAX_STD_BYTES);
  fs.writeFileSync(path.join(stdExactWs, 'library/std/test/max.ashfox'), exactStdText, 'utf8');
  const exactStdMap = resolveEffectiveStdLibraries(new Map(), [stdExactWs]);
  assert.equal(exactStdMap.get('std/test/max'), exactStdText);

  const stdOverWs = path.join(temp, 'std-over');
  fs.mkdirSync(path.join(stdOverWs, 'library/std/test'), { recursive: true });
  fs.writeFileSync(
    path.join(stdOverWs, 'library/std/test/over.ashfox'),
    makeStdSource(MAX_STD_BYTES + 1),
    'utf8',
  );
  assertBudgetFailure(
    () =>
      withMaxAllocAssert(MAX_STD_BYTES, () => resolveEffectiveStdLibraries(new Map(), [stdOverWs])),
    'library/std/test/over.ashfox',
  );

  // Aggregate remaining budget across K = 2 files.
  const stdAggWs = path.join(temp, 'std-agg');
  fs.mkdirSync(path.join(stdAggWs, 'library/std/test'), { recursive: true });
  const halfA = makeStdSource(MAX_STD_BYTES / 2);
  const halfB = makeStdSource(MAX_STD_BYTES / 2);
  fs.writeFileSync(path.join(stdAggWs, 'library/std/test/a.ashfox'), halfA, 'utf8');
  fs.writeFileSync(path.join(stdAggWs, 'library/std/test/b.ashfox'), halfB, 'utf8');
  const aggExact = resolveEffectiveStdLibraries(new Map(), [stdAggWs]);
  assert.equal(aggExact.size, 2);
  assert.equal(aggExact.get('std/test/a'), halfA);
  assert.equal(aggExact.get('std/test/b'), halfB);

  fs.writeFileSync(
    path.join(stdAggWs, 'library/std/test/b.ashfox'),
    makeStdSource(MAX_STD_BYTES / 2 + 1),
    'utf8',
  );
  assertBudgetFailure(
    () => resolveEffectiveStdLibraries(new Map(), [stdAggWs]),
    'library/std/test/b.ashfox',
  );

  // Concurrent growth past remaining budget in stdlib.
  fs.writeFileSync(
    path.join(stdAggWs, 'library/std/test/b.ashfox'),
    makeStdSource(MAX_STD_BYTES / 2 + 1),
    'utf8',
  );
  assertBudgetFailure(
    () => withReportedFstatSize(64, () => resolveEffectiveStdLibraries(new Map(), [stdAggWs])),
    'library/std/test/b.ashfox',
  );

  // File-count boundary: 1024 accepted, 1025 rejected before reading the 1025th file.
  const stdCountWs = path.join(temp, 'std-count');
  const stdCountDir = path.join(stdCountWs, 'library/std/many');
  fs.mkdirSync(stdCountDir, { recursive: true });
  for (let i = 0; i < MAX_STD_FILES; i++) {
    const name = `f${String(i).padStart(4, '0')}.ashfox`;
    fs.writeFileSync(path.join(stdCountDir, name), 'ashfox 1\n', 'utf8');
  }
  const exactCount = resolveEffectiveStdLibraries(new Map(), [stdCountWs]);
  assert.equal(exactCount.size, MAX_STD_FILES);

  const extraFile = path.join(stdCountDir, `f${String(MAX_STD_FILES).padStart(4, '0')}.ashfox`);
  fs.writeFileSync(extraFile, 'ashfox 1\n', 'utf8');
  assertBudgetFailure(
    () => resolveEffectiveStdLibraries(new Map(), [stdCountWs]),
    `library/std/many/f${String(MAX_STD_FILES).padStart(4, '0')}.ashfox`,
  );

  console.log('read budgets: bounded reader, diskCache, and stdlib boundary checks ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
