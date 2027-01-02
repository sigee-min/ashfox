import type { BuildStage } from './regionalFiles';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';
import { AUDIO_POLICY } from '@ashfox/audio-core';
import {
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  SPRITE_POLICY,
  hasSettingsOverride,
  type AshfoxSettingsOverride,
  type SdkTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import { digest, json } from '../shared/digest';
import { readRegularFileBounded, readExactOrShort, withBoundedFile } from './boundedRead';
import './nodeHash';
import { noLinks } from './paths';

import { BuildFailure, type Artifact, type DiskCacheContext } from '../bundle/contract';
import { VOXEL_MODULE_PATH } from '../bundle/voxelModule';
import { CACHE_SCHEMA_VERSION, type BlobLayout, type BinaryGuard } from './cacheSchema';
import type { Guard } from './cacheShape';
const BINARY_MAGIC = Buffer.from('ASHFCAC1', 'ascii');
const CACHE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

// Entry and temporary names are the cache's own, so that pruning a directory that a user names
// never removes anything else in it.
const ENTRY_RE = /\.ashfox-(json|bin)$/u;
const TEMP_RE = /^\.ashfox-tmp-.*\.part$/u;
/** A writer holds its temporary file for seconds; one this old was left by a killed process. */
const ABANDONED_TEMP_MS = 3_600_000;

/**
 * Default size budget for one cache directory; least recently used entries go first.
 * The single budget source (#516): 1.5x the measured clean showcase live set (740 MiB,
 * 776,055,064 B in 1,960 entries, #5257), rounded up to 256 MiB.
 */
const DEFAULT_CACHE_BUDGET_MB = 1280;
/** Default per-file admission limit for one JSON cache entry. */
const DEFAULT_MAX_CACHE_JSON_BYTES = 16 * 1024 * 1024;
/** Default per-file admission limit for one binary cache entry. */
const DEFAULT_MAX_CACHE_BINARY_BYTES = 128 * 1024 * 1024;

let memoizedCompilerDigest: string | null = null;
let tempSequence = 0;
/** The build already told that its entries exceed the budget. */
let toldSince = 0;

export interface NodeBuildOptions {
  readonly stage?: BuildStage;
  readonly noCache?: boolean;
  readonly cacheDir?: string;
  readonly compilerInvalidator?: string;
  readonly sdk?: readonly SdkTarget[];
  readonly settings?: AshfoxSettingsOverride;
  readonly offloadSingleTask?: boolean;
}

const COMPILER_SOURCE_EXT_RE = /\.(ts|js|json|wasm)$/u;

const collectCompilerFiles = (directory: string, out: string[]): void => {
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => compareText(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) collectCompilerFiles(full, out);
    else if (COMPILER_SOURCE_EXT_RE.test(entry.name) && !entry.name.endsWith('.d.ts'))
      out.push(full);
  }
};

const hashCompilerSources = (assetBuildNodeDir: string): string => {
  const packagesRoot = path.resolve(assetBuildNodeDir, '../../..');
  const repoRoot = path.resolve(packagesRoot, '..');
  const roots = [
    path.join(packagesRoot, 'asset-build/src'),
    path.join(packagesRoot, 'audio-core/src'),
    path.join(packagesRoot, 'engine-core/src'),
    path.join(packagesRoot, 'internal-contracts/src'),
    // The contract, language and content modules beside the SDKs are compiled in as well.
    ...['spec', 'language', 'content'].map((part) => path.join(packagesRoot, 'library/sdk', part)),
  ];
  const files: string[] = [];
  for (const root of roots) collectCompilerFiles(root, files);
  files.push(VOXEL_MODULE_PATH, path.join(repoRoot, 'docs/public.json'));
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const content = fs.readFileSync(file);
    hash.update(path.relative(repoRoot, file).replaceAll(path.sep, '/'));
    hash.update('\0');
    hash.update(String(content.byteLength));
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
};

const computeCompilerDigest = (): string => {
  if (memoizedCompilerDigest !== null) return memoizedCompilerDigest;
  const selfFile = __filename;
  if (selfFile.endsWith('.ts')) {
    memoizedCompilerDigest = hashCompilerSources(path.dirname(selfFile));
  } else {
    memoizedCompilerDigest = crypto
      .createHash('sha256')
      .update(fs.readFileSync(selfFile))
      .digest('hex');
  }
  return memoizedCompilerDigest;
};

const computeCompilerFingerprint = (
  toolchain: string,
  invalidator?: string,
  settings?: AshfoxSettingsOverride,
): string => {
  const envInvalidator = process.env.ASHFOX_CACHE_INVALIDATOR ?? '';
  return digest(
    json({
      schema: CACHE_SCHEMA_VERSION,
      compiler: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
      audio: AUDIO_POLICY,
      sprite: SPRITE_POLICY,
      code: computeCompilerDigest(),
      node: process.version,
      toolchain,
      invalidator: invalidator ?? envInvalidator,
      ...(hasSettingsOverride(settings) ? { settings } : {}),
    }),
  );
};

const isDiskCacheDisabled = (options?: NodeBuildOptions): boolean =>
  Boolean(options?.noCache) || process.env.ASHFOX_NO_CACHE === '1';

/** The one place that names the cache directory: option, environment, then the workspace. */
const cacheDirectory = (root: string, option: string | undefined): string => {
  const chosen = option ?? (process.env.ASHFOX_CACHE_DIR || undefined);
  if (chosen === undefined) return path.join(root, '.ashfox-cache');
  if (path.isAbsolute(chosen)) return chosen;
  const message = `The cache directory must be an absolute path: "${chosen}"`;
  throw new BuildFailure('cache.directory', message, 2);
};

export const createDiskCache = (
  root: string,
  toolchain: string,
  options?: NodeBuildOptions,
): DiskCacheContext => {
  const enabled = !isDiskCacheDisabled(options);
  // A disabled cache neither reads the directory's name nor touches it.
  const directory = enabled
    ? cacheDirectory(root, options?.cacheDir)
    : path.join(root, '.ashfox-cache');
  if (enabled) noLinks(directory);
  return {
    enabled,
    directory,
    // File times can trail the clock by a timer tick.
    since: Date.now() - 100,
    fingerprint: computeCompilerFingerprint(
      toolchain,
      options?.compilerInvalidator,
      options?.settings,
    ),
  };
};

const cacheFilePath = (cache: DiskCacheContext, key: string, ext: string): string => {
  const safeKey = CACHE_KEY_RE.test(key) ? key : digest(key);
  return path.join(cache.directory, `${safeKey}.ashfox-${ext}`);
};

/**
 * Names a directory that records every cache entry this process reads or writes (#516).
 * Each thread appends absolute entry paths to its own log file, so concurrent worker threads
 * never interleave lines; workers inherit the variable from the process environment.
 */
export const DISK_CACHE_TOUCH_LOG_ENV = 'ASHFOX_CACHE_TOUCH_LOG';

const recordTouch = (target: string): void => {
  const logDir = process.env[DISK_CACHE_TOUCH_LOG_ENV];
  if (!logDir) return;
  try {
    const log = path.join(logDir, `touch-${process.pid}-${threadId}.log`);
    fs.appendFileSync(log, `${path.resolve(target)}\n`);
  } catch {
    // A missing log only weakens cache seeding; compilation output remains valid.
  }
};

const writeFileAtomic = (
  directory: string,
  target: string,
  chunks: readonly (string | Uint8Array | Artifact)[],
): void => {
  try {
    fs.mkdirSync(directory, { recursive: true });
    const tmp = path.join(
      directory,
      `.ashfox-tmp-${process.pid}-${threadId}-${tempSequence++}-${crypto.randomUUID()}.part`,
    );
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        for (const chunk of chunks)
          fs.writeFileSync(
            fd,
            typeof chunk === 'string' || chunk instanceof Uint8Array ? chunk : chunk.bytes,
          );
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, target);
      recordTouch(target);
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
  } catch {
    // Ignore cache write errors on read-only workspaces; compilation output remains valid.
  }
};

/** A hit marks its entry as this build's, so pruning keeps it and evicts others oldest first. */
const markUsed = (cache: DiskCacheContext, target: string, mtimeMs: number): void => {
  if (mtimeMs >= cache.since) return;
  try {
    const now = new Date();
    fs.utimesSync(target, now, now);
  } catch {
    // A read-only cache still serves hits; it only loses recency information.
  }
};

const readRegularCacheFile = (
  target: string,
  maxBytes: number,
): { readonly bytes: Buffer; readonly mtimeMs: number } | null => {
  const result = readRegularFileBounded(target, maxBytes);
  return result.status === 'ok'
    ? { bytes: result.bytes, mtimeMs: result.initialStat.mtimeMs }
    : null;
};

export const diskCacheBudgetBytes = (): number => {
  const raw = process.env.ASHFOX_CACHE_BUDGET_MB;
  const configured = raw !== undefined && raw.trim() !== '' ? Number(raw) : Number.NaN;
  const megabytes =
    Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_CACHE_BUDGET_MB;
  return Math.floor(megabytes * 1024 * 1024);
};

export const cacheEntryLimitBytes = (kind: 'json' | 'bin'): number =>
  Math.min(
    kind === 'json' ? DEFAULT_MAX_CACHE_JSON_BYTES : DEFAULT_MAX_CACHE_BINARY_BYTES,
    diskCacheBudgetBytes(),
  );

/** The file's facts, or null once another process has removed it. */
const statEntry = (file: string): fs.Stats | null => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

/**
 * Bounds the cache directory: removes abandoned temporary files, then evicts least recently used
 * entries until the rest fit the budget. An entry used since this build began stays: a build that
 * evicted its own entries would be built twice, so it says that the budget is too small. Other
 * processes may write, read and prune meanwhile; a reader keeps the file it has open, and the next
 * one misses.
 */
export const pruneDiskCache = (cache: DiskCacheContext): void => {
  if (!cache.enabled) return;
  try {
    const entries: { file: string; size: number; used: number }[] = [];
    for (const entry of fs.readdirSync(cache.directory, { withFileTypes: true })) {
      const temporary = TEMP_RE.test(entry.name);
      if (!entry.isFile() || !(temporary || ENTRY_RE.test(entry.name))) continue;
      const file = path.join(cache.directory, entry.name);
      const stat = statEntry(file);
      if (!stat) continue;
      if (!temporary) entries.push({ file, size: stat.size, used: stat.mtimeMs });
      else if (Date.now() - stat.mtimeMs > ABANDONED_TEMP_MS) fs.rmSync(file, { force: true });
    }
    entries.sort((a, b) => a.used - b.used || compareText(a.file, b.file));
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    const budget = diskCacheBudgetBytes();
    for (const entry of entries) {
      if (total <= budget || entry.used >= cache.since) break;
      fs.rmSync(entry.file, { force: true });
      total -= entry.size;
    }
    // A worker prunes too; the build that started it says this, once.
    if (total <= budget || !isMainThread || toldSince === cache.since) return;
    toldSince = cache.since;
    const megabytes = (bytes: number) => Math.ceil(bytes / (1024 * 1024));
    process.stderr.write(
      `ashfox: the cache entries in use take ${megabytes(total)} MB, over the budget of ` +
        `${megabytes(budget)} MB; raise ASHFOX_CACHE_BUDGET_MB or later builds lose them.\n`,
    );
  } catch {
    // A read-only or unreadable cache stays valid; eviction resumes on the next run.
  }
};

export const readCacheJson = <T>(
  cache: DiskCacheContext,
  key: string,
  validate: Guard<T>,
): T | null => {
  if (!cache.enabled) return null;
  const target = cacheFilePath(cache, key, 'json');
  try {
    const file = readRegularCacheFile(target, cacheEntryLimitBytes('json'));
    if (!file) return null;
    const value: unknown = JSON.parse(file.bytes.toString('utf8'));
    if (!validate(value)) return null;
    markUsed(cache, target, file.mtimeMs);
    recordTouch(target);
    return value;
  } catch {
    return null;
  }
};

// Stringify once to preserve the exact JSON wire representation, but only encode
// it to UTF-8 on disk after its byte length fits the remaining entry budget.
const admitCacheJson = (
  value: unknown,
  maxBytes: number,
): { readonly text: string; readonly byteLength: number } | null => {
  if (maxBytes < 1) return null;
  const text = JSON.stringify(value);
  if (text === undefined) return null;
  const byteLength = Buffer.byteLength(text, 'utf8');
  return byteLength <= maxBytes ? { text, byteLength } : null;
};

export const writeCacheJson = (cache: DiskCacheContext, key: string, value: unknown): void => {
  if (!cache.enabled) return;
  const payload = admitCacheJson(value, cacheEntryLimitBytes('json'));
  if (!payload) return;
  writeFileAtomic(cache.directory, cacheFilePath(cache, key, 'json'), [payload.text]);
};

const binaryHeaderSize = (blobCount: number): number => 16 + blobCount * 4;

const blobSize = (blob: Uint8Array | (Artifact & { readonly byteLength?: number })) =>
  blob instanceof Uint8Array ? blob.byteLength : (blob.byteLength ?? blob.bytes.byteLength);

const encodeBinaryHeader = (
  metaLength: number,
  blobs: readonly (Uint8Array | Artifact)[],
): Buffer => {
  const header = Buffer.allocUnsafe(binaryHeaderSize(blobs.length));
  BINARY_MAGIC.copy(header, 0);
  header.writeUInt32LE(metaLength, 8);
  header.writeUInt32LE(blobs.length, 12);
  let offset = 16;
  for (const blob of blobs) {
    header.writeUInt32LE(blobSize(blob), offset);
    offset += 4;
  }
  return header;
};

// Read the inventory first. Admitted blobs leave the descriptor one at a time,
// so pruning the cache cannot invalidate a reference held by a publisher.
const withEnvelope = <T>(
  target: string,
  consume: (meta: unknown, layout: BlobLayout, mtimeMs: number) => T,
  stage?: (file: Artifact) => Artifact,
): T | null => {
  try {
    const result = withBoundedFile(target, cacheEntryLimitBytes('bin'), (fd, stat) => {
      const read = (length: number) => {
        const bytes = Buffer.allocUnsafe(length);
        if (readExactOrShort(fd, bytes, length) !== length)
          throw new Error('Truncated cache entry');
        return bytes;
      };
      if (stat.size < 16) return null;
      const header = read(16);
      if (!header.subarray(0, 8).equals(BINARY_MAGIC)) return null;
      const metaLen = header.readUInt32LE(8);
      const count = header.readUInt32LE(12);
      let total = binaryHeaderSize(count) + metaLen;
      if (total > stat.size) return null;
      const lengths = read(count * 4);
      const byteLength = (i: number) => lengths.readUInt32LE(i * 4);
      for (let i = 0; i < count; i++) {
        total += byteLength(i);
        if (total > stat.size) return null;
      }
      if (total !== stat.size) return null;
      const meta: unknown = JSON.parse(read(metaLen).toString('utf8'));
      let blobs: Artifact[] | undefined;
      const readBlobs = () =>
        (blobs ??= Array.from({ length: count }, (_, i) => {
          const file = { path: String(i), bytes: read(byteLength(i)) };
          return stage?.(file) ?? file;
        }));
      const value = consume(meta, { count, byteLength, readBlobs }, stat.mtimeMs);
      if (fs.fstatSync(fd).size !== stat.size) return null;
      return { value };
    });
    return result && 'value' in result ? result.value : null;
  } catch {
    return null;
  }
};

export const readBinaryEnvelope = (target: string) => withEnvelope(target, (meta) => ({ meta }));

export const readCacheBinary = <M>(
  cache: DiskCacheContext,
  key: string,
  validate: BinaryGuard<M>,
  stage?: (file: Artifact) => Artifact,
): { readonly meta: M; readonly blobs: readonly Artifact[] } | null => {
  if (!cache.enabled) return null;
  const target = cacheFilePath(cache, key, 'bin');
  return withEnvelope(
    target,
    (meta, layout, mtimeMs) => {
      if (!validate(meta, layout)) return null;
      const blobs = layout.readBlobs();
      markUsed(cache, target, mtimeMs);
      recordTouch(target);
      return { meta, blobs };
    },
    stage,
  );
};

export const writeCacheBinary = (
  cache: DiskCacheContext,
  key: string,
  meta: unknown,
  blobs: readonly (Uint8Array | Artifact)[],
): void => {
  if (!cache.enabled) return;
  let remaining = cacheEntryLimitBytes('bin') - binaryHeaderSize(blobs.length);
  if (remaining < 1) return;
  for (const blob of blobs) {
    remaining -= blobSize(blob);
    if (remaining < 1) return;
  }
  const metadata = admitCacheJson(meta, remaining);
  if (!metadata) return;
  const header = encodeBinaryHeader(metadata.byteLength, blobs);
  writeFileAtomic(cache.directory, cacheFilePath(cache, key, 'bin'), [
    header,
    metadata.text,
    ...blobs,
  ]);
};
