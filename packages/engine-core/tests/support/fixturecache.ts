import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Same-job fixture compile sharing. `scripts/quality/ciTestJob.mjs` points
 * `ASHFOX_FIXTURE_CACHE_DIR` at a directory under the job's own temp dir, which it empties
 * when the job starts, so a fixture is compiled once per CI job and never reused by another
 * job or run. Without that variable every process compiles its fixtures itself.
 *
 * Single flight: the first unit to ask takes `<key>.lock`, compiles, and publishes the
 * result by renaming a finished temp file to `<key>.bin`; a failed compile publishes
 * `<key>.failed` the same way. Every other unit waits for one of the two, so it never
 * repeats the compile, never reads a partial file, and sees the producer's failure.
 */
export const FIXTURE_CACHE_DIR_ENV = 'ASHFOX_FIXTURE_CACHE_DIR';

export const FIXTURE_COMPILER_HASH_ENV = 'ASHFOX_FIXTURE_COMPILER_HASH';

export const fixtureCompilerHash = (): string => {
  // A process-local cache cannot outlive its loaded compiler.
  if (!process.env[FIXTURE_CACHE_DIR_ENV]) return 'process-local';
  const hash = process.env[FIXTURE_COMPILER_HASH_ENV];
  if (!hash) throw new Error('Shared fixtures require the test runner compiler hash');
  return hash;
};

const FIXTURE_CACHE_SCHEMA = 'fixture-cache-v1';
const WAIT_POLL_MS = 25;
const EMPTY_LOCK_GRACE_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export type FixtureKeyParts = {
  /** Hash of everything the compile reads: sources, configuration, libraries. */
  readonly content: string;
  /** Hash of the compiler sources that turn the content into the fixture. */
  readonly compiler: string;
  /** Every compile option, in a JSON-stable form. */
  readonly flags: Readonly<Record<string, unknown>>;
};

export type FixtureCodec<T> = {
  readonly encode: (value: T) => Uint8Array;
  readonly decode: (bytes: Buffer) => T;
};

/** Per-unit fixture cost. */
export type FixtureStats = {
  compileMs: number;
  compileCpuMs: number;
  waitMs: number;
  loadMs: number;
};

const unitStats = (): FixtureStats | undefined =>
  (globalThis as { __ashfoxFixtureStats?: FixtureStats }).__ashfoxFixtureStats;

const sortedJson = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
      : entry,
  );

/** Content, toolchain (compiler sources, Node and V8 serializer) and flags, nothing else. */
export const fixtureKey = (parts: FixtureKeyParts): string =>
  crypto
    .createHash('sha256')
    .update(FIXTURE_CACHE_SCHEMA)
    .update('\0content\0')
    .update(parts.content)
    .update('\0toolchain\0')
    .update(parts.compiler)
    .update(`\0node ${process.versions.node}\0v8 ${process.versions.v8}\0flags\0`)
    .update(sortedJson(parts.flags) ?? 'null')
    .digest('hex');

const sleepMs = (ms: number): void => {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
};

const writeAtomic = (file: string, bytes: Uint8Array | string): void => {
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/** A holder that died before publishing leaves no result, so the next waiter produces. */
const reapDeadLock = (lockFile: string): void => {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    const stale =
      raw.length === 0
        ? Date.now() - fs.statSync(lockFile).mtimeMs > EMPTY_LOCK_GRACE_MS
        : !Number.isInteger(Number(raw)) || !isPidAlive(Number(raw));
    if (stale) fs.rmSync(lockFile, { force: true });
  } catch {
    // The holder released the lock while it was being checked.
  }
};

type Published<T> = { readonly value: T } | null;

interface PublishFiles {
  readonly done: string;
  readonly failed: string;
}

const readPublished = <T>(files: PublishFiles, codec: FixtureCodec<T>): Published<T> => {
  if (fs.existsSync(files.failed)) {
    throw new Error(
      `Fixture compile failed in another unit: ${fs.readFileSync(files.failed, 'utf8')}`,
    );
  }
  if (!fs.existsSync(files.done)) return null;
  const started = performance.now();
  const value = codec.decode(fs.readFileSync(files.done));
  const stats = unitStats();
  if (stats) stats.loadMs += performance.now() - started;
  return { value };
};

const addCompile = (started: number, cpu: NodeJS.CpuUsage): void => {
  const stats = unitStats();
  if (!stats) return;
  const used = process.cpuUsage(cpu);
  stats.compileMs += performance.now() - started;
  stats.compileCpuMs += (used.user + used.system) / 1000;
};

const measuredCompile = <T>(produce: () => T): T => {
  const [started, cpu] = [performance.now(), process.cpuUsage()];
  try {
    return produce();
  } finally {
    addCompile(started, cpu);
  }
};

const publishFailure = (files: PublishFiles, error: unknown): void => {
  const detail = error instanceof Error ? error.message : String(error);
  writeAtomic(files.failed, `pid ${process.pid}: ${detail}`);
};

/** Compile and publish count as this unit's compile; a failure is published instead. */
const produceAndPublish = <T>(files: PublishFiles, produce: () => T, codec: FixtureCodec<T>): T => {
  try {
    return measuredCompile(() => {
      const value = produce();
      writeAtomic(files.done, codec.encode(value));
      return value;
    });
  } catch (error) {
    publishFailure(files, error);
    throw error;
  }
};

const acquireLock = (lockFile: string): number | null => {
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(fd, String(process.pid));
    return fd;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return null;
  }
};

/** The published fixture, or the lock under which this unit has to publish it. */
const claim = <T>(
  dir: string,
  key: string,
  codec: FixtureCodec<T>,
): { readonly value: T } | { readonly files: PublishFiles; readonly release: () => void } => {
  fs.mkdirSync(dir, { recursive: true });
  const files = { done: path.join(dir, `${key}.bin`), failed: path.join(dir, `${key}.failed`) };
  const lockFile = path.join(dir, `${key}.lock`);
  while (true) {
    const published = readPublished(files, codec);
    if (published) return published;
    const fd = acquireLock(lockFile);
    if (fd === null) {
      reapDeadLock(lockFile);
      sleepMs(WAIT_POLL_MS);
      continue;
    }
    const release = () => {
      fs.closeSync(fd);
      fs.rmSync(lockFile, { force: true });
    };
    // Another unit may have published between the look and the lock.
    if (!fs.existsSync(files.done) && !fs.existsSync(files.failed)) return { files, release };
    release();
  }
};

/** Books the time in `run` that is neither this unit's compile nor its load as waiting. */
const waiting = <T>(run: () => T): T => {
  const stats = unitStats();
  const own = () => (stats ? stats.compileMs + stats.loadMs : 0);
  const [before, started] = [own(), performance.now()];
  try {
    return run();
  } finally {
    if (stats) stats.waitMs += Math.max(0, performance.now() - started - (own() - before));
  }
};

/**
 * The fixture for `key`: this job's published copy, or compiled here exactly once. Time in
 * here that is neither this unit's compile nor its load is waiting on another unit.
 */
export const sharedFixture = <T>(key: string, produce: () => T, codec: FixtureCodec<T>): T => {
  const dir = process.env[FIXTURE_CACHE_DIR_ENV];
  if (!dir) return measuredCompile(produce);
  const claimed = waiting(() => claim(dir, key, codec));
  if ('value' in claimed) return claimed.value;
  try {
    return produceAndPublish(claimed.files, produce, codec);
  } finally {
    claimed.release();
  }
};

/** `sharedFixture` for a fixture that takes awaiting to make; who waits for it blocks. */
export const sharedFixtureAsync = async <T>(
  key: string,
  produce: () => Promise<T>,
  codec: FixtureCodec<T>,
): Promise<T> => {
  const dir = process.env[FIXTURE_CACHE_DIR_ENV];
  const claimed = dir ? waiting(() => claim(dir, key, codec)) : undefined;
  if (claimed && 'value' in claimed) return claimed.value;
  const [started, cpu] = [performance.now(), process.cpuUsage()];
  try {
    const value = await produce();
    if (claimed) writeAtomic(claimed.files.done, codec.encode(value));
    return value;
  } catch (error) {
    if (claimed) publishFailure(claimed.files, error);
    throw error;
  } finally {
    addCompile(started, cpu);
    claimed?.release();
  }
};
