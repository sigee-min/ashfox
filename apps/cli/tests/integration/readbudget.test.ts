'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BuildFailure } from '@ashfox/asset-build';
import { readRegularFileBounded } from '../../../../packages/asset-build/src/node/boundedRead';
import { cacheShape } from '../../../../packages/asset-build/src/node/cacheSchema';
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

const makeCrlfStdSource = (rawByteLength: number, crlfCount: number): string => {
  const prefix = `ashfox 1\r\n${'//\r\n'.repeat(crlfCount - 1)}// `;
  assert.ok(crlfCount >= 1 && rawByteLength >= prefix.length);
  return prefix + 'x'.repeat(rawByteLength - prefix.length);
};

interface PeakAllocMeasurement<T> {
  readonly result: T;
  readonly peakLiveBytes: number;
}

const measurePeakLiveBufferAlloc = <T>(fn: () => T): PeakAllocMeasurement<T> => {
  const origAllocUnsafe = Buffer.allocUnsafe;
  const origAlloc = Buffer.alloc;
  const origConcat = Buffer.concat;
  const origArrayBuffer = globalThis.ArrayBuffer;
  const origResize = Reflect.get(origArrayBuffer.prototype, 'resize') as
    ((this: ArrayBuffer, newLen: number) => void) | undefined;
  const tracked = new Map<ArrayBuffer, number>();
  let liveBytes = 0;
  let peakLiveBytes = 0;
  const recordDelta = (delta: number): void => {
    liveBytes += delta;
    if (liveBytes > peakLiveBytes) peakLiveBytes = liveBytes;
  };
  Reflect.set(Buffer, 'allocUnsafe', (size: number) => {
    recordDelta(size);
    return origAllocUnsafe(size);
  });
  Reflect.set(
    Buffer,
    'alloc',
    (size: number, fill?: string | Uint8Array | number, enc?: BufferEncoding) => {
      recordDelta(size);
      return origAlloc(size, fill, enc);
    },
  );
  Reflect.set(Buffer, 'concat', (list: readonly Uint8Array[], totalLength?: number) => {
    const length = totalLength ?? list.reduce((sum, item) => sum + item.byteLength, 0);
    recordDelta(length);
    return origConcat(list, totalLength);
  });
  Reflect.set(
    globalThis,
    'ArrayBuffer',
    new Proxy(origArrayBuffer, {
      construct(target, args, newTarget) {
        const ab = Reflect.construct(
          target,
          args,
          newTarget === globalThis.ArrayBuffer ? target : newTarget,
        ) as ArrayBuffer;
        tracked.set(ab, ab.byteLength);
        recordDelta(ab.byteLength);
        return ab;
      },
    }),
  );
  if (origResize) {
    Reflect.set(
      origArrayBuffer.prototype,
      'resize',
      function resizeTracked(this: ArrayBuffer, newLen: number) {
        origResize.call(this, newLen);
        const prev = tracked.get(this);
        if (prev !== undefined) {
          tracked.set(this, newLen);
          recordDelta(newLen - prev);
        }
      },
    );
  }
  try {
    return { result: fn(), peakLiveBytes };
  } finally {
    Reflect.set(Buffer, 'allocUnsafe', origAllocUnsafe);
    Reflect.set(Buffer, 'alloc', origAlloc);
    Reflect.set(Buffer, 'concat', origConcat);
    Reflect.set(globalThis, 'ArrayBuffer', origArrayBuffer);
    if (origResize) Reflect.set(origArrayBuffer.prototype, 'resize', origResize);
  }
};

const withMaxAllocAssert = <T>(maxAllowedBytes: number, fn: () => T): T => {
  const { result, peakLiveBytes } = measurePeakLiveBufferAlloc(fn);
  assert.ok(
    peakLiveBytes <= maxAllowedBytes,
    `peak live buffer allocation ${peakLiveBytes} exceeded read budget ${maxAllowedBytes}`,
  );
  return result;
};

const assertFifoCacheMiss = (cacheDir: string): void => {
  const fifoJsonPath = path.join(cacheDir, 'fifo.json');
  const fifoBinPath = path.join(cacheDir, 'fifo.bin');
  const fifo = spawnSync('mkfifo', [fifoJsonPath, fifoBinPath], { encoding: 'utf8' });
  if (fifo.error && 'code' in fifo.error && fifo.error.code === 'ENOENT') {
    console.log('FIFO cache regression skipped: mkfifo unavailable');
    return;
  }
  assert.ifError(fifo.error);
  assert.equal(fifo.status, 0, fifo.stderr);

  // Parent deadline guards against blocking opens, with headroom for cold tsRegister.
  const read = spawnSync(
    process.execPath,
    [
      '-r',
      './scripts/tests/tsRegister.js',
      '-e',
      `
        const assert = require('node:assert/strict');
        const { readCacheBinary, readCacheJson } = require('./packages/asset-build/src/node/diskCache');
        const { cacheShape } = require('./packages/asset-build/src/node/cacheSchema');
        const { readRegularFileBounded } = require('./packages/asset-build/src/node/boundedRead');
        const [directory, fifoJsonPath, fifoBinPath] = process.argv.slice(1);
        const cache = { enabled: true, directory, fingerprint: 'test' };
        const startedAt = Date.now();
        assert.equal(readCacheJson(cache, 'fifo', cacheShape.success), null);
        assert.equal(readCacheBinary(cache, 'fifo', (value, blobs) => cacheShape.success(value) && blobs.count === 0), null);
        assert.equal(readRegularFileBounded(fifoJsonPath, 1024).status, 'not-file');
        assert.equal(readRegularFileBounded(fifoBinPath, 1024).status, 'not-file');
        assert.ok(Date.now() - startedAt < 2_000, 'FIFO cache reads must not block');
      `,
      cacheDir,
      fifoJsonPath,
      fifoBinPath,
    ],
    {
      cwd: path.resolve(__dirname, '../../../..'),
      encoding: 'utf8',
      timeout: 45_000,
      killSignal: 'SIGKILL',
    },
  );
  assert.ifError(read.error);
  assert.equal(read.status, 0, read.stderr);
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

  // Growth-path peak live buffer allocation across multiple 64 KiB chunks and near-limit growth.
  const multiChunkLimit = 256 * 1024;
  const multiChunkData = Buffer.alloc(multiChunkLimit);
  for (let i = 0; i < multiChunkLimit; i++) multiChunkData[i] = (i * 31) & 0xff;
  const multiChunkFile = path.join(temp, 'grown-256k.bin');
  fs.writeFileSync(multiChunkFile, multiChunkData);

  const multiChunkRead = measurePeakLiveBufferAlloc(() =>
    withReportedFstatSize(32, () => readRegularFileBounded(multiChunkFile, multiChunkLimit)),
  );
  assert.equal(multiChunkRead.result.status, 'ok');
  assert.equal(Buffer.compare(multiChunkRead.result.bytes, multiChunkData), 0);
  assert.ok(multiChunkRead.peakLiveBytes > 0, 'growth tracker observed buffer allocation');
  assert.ok(
    multiChunkRead.peakLiveBytes <= multiChunkLimit,
    `growth peak live allocation ${multiChunkRead.peakLiveBytes} exceeded ${multiChunkLimit}`,
  );

  const nearLimitRead = measurePeakLiveBufferAlloc(() =>
    withReportedFstatSize(multiChunkLimit - 1, () =>
      readRegularFileBounded(multiChunkFile, multiChunkLimit),
    ),
  );
  assert.equal(nearLimitRead.result.status, 'ok');
  assert.equal(Buffer.compare(nearLimitRead.result.bytes, multiChunkData), 0);
  assert.ok(
    nearLimitRead.peakLiveBytes <= multiChunkLimit,
    `near-limit growth peak live allocation ${nearLimitRead.peakLiveBytes} exceeded ${multiChunkLimit}`,
  );

  const multiChunkOverFile = path.join(temp, 'grown-256k-plus1.bin');
  fs.writeFileSync(multiChunkOverFile, Buffer.concat([multiChunkData, Buffer.from([0x7f])]));
  const multiChunkOver = measurePeakLiveBufferAlloc(() =>
    withReportedFstatSize(32, () => readRegularFileBounded(multiChunkOverFile, multiChunkLimit)),
  );
  assert.equal(multiChunkOver.result.status, 'over-budget');
  assert.ok(
    multiChunkOver.peakLiveBytes <= multiChunkLimit,
    `over-budget growth peak live allocation ${multiChunkOver.peakLiveBytes} exceeded ${multiChunkLimit}`,
  );
  const cacheDir = path.join(temp, 'cache');
  const cache = createDiskCache(temp, 'ashfox-readbudget-test:1', { cacheDir });
  const jsonPayload = { kind: 'budget-check', items: ['한글', 'β', '🚀', '\n'] };
  const jsonShape = cacheShape.record({
    kind: cacheShape.text,
    items: cacheShape.array(cacheShape.text),
  });
  const jsonText = JSON.stringify(jsonPayload);
  const jsonSize = Buffer.byteLength(jsonText, 'utf8');
  withEnv('ASHFOX_CACHE_BUDGET_MB', String(jsonSize / MIB), () =>
    writeCacheJson(cache, 'json-boundary', jsonPayload),
  );
  assertFifoCacheMiss(cacheDir);
  assert.equal(fs.readFileSync(path.join(cacheDir, 'json-boundary.json'), 'utf8'), jsonText);

  const jsonHit = withEnv('ASHFOX_CACHE_BUDGET_MB', String(jsonSize / MIB), () =>
    readCacheJson(cache, 'json-boundary', jsonShape),
  );
  assert.deepEqual(jsonHit, jsonPayload, 'largest accepted JSON cache file hits');
  const jsonMiss = withEnv('ASHFOX_CACHE_BUDGET_MB', String((jsonSize - 1) / MIB), () =>
    readCacheJson(cache, 'json-boundary', jsonShape),
  );
  assert.equal(jsonMiss, null, '1-byte over-budget JSON cache file is treated as a miss');
  const binMeta = { id: '메시🚀', parts: 3 };
  const binBlobs = [
    new Uint8Array(1026).fill(0x57).subarray(1, 1025),
    new Uint8Array([9, 8, 7]),
    new Uint8Array(0),
  ];
  const binShape = cacheShape.record({ id: cacheShape.text, parts: cacheShape.count });
  const binValidator: Parameters<typeof readCacheBinary<typeof binMeta>>[2] = (
    value,
    blobs,
  ): value is typeof binMeta =>
    binShape(value) &&
    value.parts === blobs.count &&
    blobs.count === 3 &&
    [1024, 3, 0].every((length, index) => blobs.byteLength(index) === length);
  const metaText = JSON.stringify(binMeta);
  const metaSize = Buffer.byteLength(metaText, 'utf8');
  const headerSize = 28;
  const binSize = headerSize + metaSize + 1027;
  withEnv('ASHFOX_CACHE_BUDGET_MB', String(binSize / MIB), () =>
    withMaxAllocAssert(headerSize + metaSize, () =>
      writeCacheBinary(cache, 'bin-boundary', binMeta, binBlobs),
    ),
  );
  const expectedHeader = Buffer.alloc(headerSize);
  expectedHeader.write('ASHFCAC1', 'ascii');
  [metaSize, 3, 1024, 3, 0].forEach((value, i) => expectedHeader.writeUInt32LE(value, 8 + i * 4));
  const expectedEnvelope = Buffer.concat([expectedHeader, Buffer.from(metaText), ...binBlobs]);
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(cacheDir, 'bin-boundary.bin')), expectedEnvelope),
    0,
  );
  const binHit = withEnv('ASHFOX_CACHE_BUDGET_MB', String(binSize / MIB), () =>
    readCacheBinary(cache, 'bin-boundary', binValidator),
  );
  assert.ok(binHit !== null, 'largest accepted binary cache file hits');
  assert.deepEqual(binHit.meta, binMeta);
  assert.equal(binHit.blobs.length, binBlobs.length);
  binBlobs.forEach((blob, i) => assert.equal(Buffer.compare(binHit.blobs[i]!, blob), 0));
  const binMiss = withEnv('ASHFOX_CACHE_BUDGET_MB', String((binSize - 1) / MIB), () =>
    readCacheBinary(cache, 'bin-boundary', binValidator),
  );
  assert.equal(binMiss, null, '1-byte over-budget binary cache file is treated as a miss');
  const rejected = { ...cache, directory: path.join(temp, 'rejected-cache') };
  withEnv('ASHFOX_CACHE_BUDGET_MB', String((jsonSize - 1) / MIB), () =>
    withMaxAllocAssert(0, () => writeCacheJson(rejected, 'json-over', jsonPayload)),
  );
  withEnv('ASHFOX_CACHE_BUDGET_MB', String((binSize - 1) / MIB), () =>
    withMaxAllocAssert(0, () => writeCacheBinary(rejected, 'bin-over', binMeta, binBlobs)),
  );
  let serializations = 0;
  const neverSerialize = { toJSON: () => ++serializations };
  withEnv('ASHFOX_CACHE_BUDGET_MB', String(1024 / MIB), () =>
    withMaxAllocAssert(0, () => writeCacheBinary(rejected, 'blobs-over', neverSerialize, binBlobs)),
  );
  withEnv('ASHFOX_CACHE_BUDGET_MB', '0', () =>
    withMaxAllocAssert(0, () => writeCacheJson(rejected, 'zero-budget', neverSerialize)),
  );
  assert.equal(serializations, 0, 'known oversized envelopes skip even metadata serialization');
  withEnv('ASHFOX_CACHE_BUDGET_MB', '768', () => {
    const largeBlob = new Uint8Array(64 * MIB);
    withMaxAllocAssert(0, () =>
      writeCacheBinary(rejected, 'hard-bin-cap', binMeta, [largeBlob, largeBlob]),
    );
    const largeJson = 'x'.repeat(DEFAULT_MAX_CACHE_JSON_BYTES - 1);
    withMaxAllocAssert(0, () => writeCacheJson(rejected, 'hard-json-cap', largeJson));
    assert.equal(fs.existsSync(rejected.directory), false, 'rejected writes leave no directory');
    const originalWrite = fs.writeFileSync;
    let writes = 0;
    Reflect.set(fs, 'writeFileSync', (fd: number, data: string | Uint8Array) => {
      if (++writes === 2) throw new Error('simulated metadata write failure');
      originalWrite(fd, data);
    });
    try {
      writeCacheBinary(rejected, 'partial', binMeta, binBlobs);
    } finally {
      Reflect.set(fs, 'writeFileSync', originalWrite);
    }
    assert.equal(writes, 2);
    assert.deepEqual(fs.readdirSync(rejected.directory), [], 'partial writes leave no cache entry');
  });
  const hugeJsonPath = path.join(cacheDir, 'huge-json.json');
  const hugeFd = fs.openSync(hugeJsonPath, 'w');
  try {
    fs.ftruncateSync(hugeFd, DEFAULT_MAX_CACHE_JSON_BYTES + 1);
  } finally {
    fs.closeSync(hugeFd);
  }
  const hugeMiss = withEnv('ASHFOX_CACHE_BUDGET_MB', undefined, () =>
    withMaxAllocAssert(DEFAULT_MAX_CACHE_JSON_BYTES, () =>
      readCacheJson(cache, 'huge-json', cacheShape.success),
    ),
  );
  assert.equal(hugeMiss, null, 'oversized JSON cache file above per-file limit is a miss');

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

  // Two-file CRLF boundary: raw total exceeds MAX_STD_BYTES while normalized LF total fits.
  const stdCrlfWs = path.join(temp, 'std-crlf');
  fs.mkdirSync(path.join(stdCrlfWs, 'library/std/test'), { recursive: true });
  const crlfA = makeCrlfStdSource(MAX_STD_BYTES / 2, 64);
  const crlfBExact = makeCrlfStdSource(MAX_STD_BYTES / 2, 64);
  fs.writeFileSync(path.join(stdCrlfWs, 'library/std/test/a.ashfox'), crlfA, 'utf8');
  fs.writeFileSync(path.join(stdCrlfWs, 'library/std/test/b.ashfox'), crlfBExact, 'utf8');
  const crlfExact = resolveEffectiveStdLibraries(new Map(), [stdCrlfWs]);
  assert.equal(crlfExact.size, 2);
  assert.equal(crlfExact.get('std/test/a'), crlfA.replaceAll('\r\n', '\n'));
  assert.equal(crlfExact.get('std/test/b'), crlfBExact.replaceAll('\r\n', '\n'));

  const crlfBOver = makeCrlfStdSource(MAX_STD_BYTES / 2 + 1, 64);
  assert.ok(
    Buffer.byteLength(crlfA.replaceAll('\r\n', '\n')) +
      Buffer.byteLength(crlfBOver.replaceAll('\r\n', '\n')) <
      MAX_STD_BYTES,
    'normalized LF total fits under MAX_STD_BYTES',
  );
  fs.writeFileSync(path.join(stdCrlfWs, 'library/std/test/b.ashfox'), crlfBOver, 'utf8');
  assertBudgetFailure(
    () => resolveEffectiveStdLibraries(new Map(), [stdCrlfWs]),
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
