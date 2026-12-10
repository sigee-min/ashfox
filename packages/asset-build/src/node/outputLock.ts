import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BuildFailure } from '../bundle/contract';
import { json } from '../shared/digest';
import { noLinks } from './paths';

const WRITER_ENTRY = '.writer';
const TRANSITION_ENTRY = '.writer-transition';
const STAGE_PREFIX = '.writer-stage-';
const OWNER_FILE = 'owner.json';

/** A lock without a readable owner record is only reclaimed after this grace period. */
const ORPHAN_LOCK_GRACE_MS = 60_000;

interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
}

export const isWriterLockEntry = (name: string): boolean =>
  name === WRITER_ENTRY ||
  name === TRANSITION_ENTRY ||
  (name.startsWith(STAGE_PREFIX) &&
    /^(?:[a-zA-Z0-9]{6}|[0-9a-f]{32})$/u.test(name.slice(STAGE_PREFIX.length)));

const newOwner = (): LockOwner => ({
  pid: process.pid,
  host: os.hostname(),
  token: crypto.randomBytes(16).toString('hex'),
});

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

const readOwner = (file: string): LockOwner | undefined => {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (typeof value !== 'object' || value === null) return undefined;
    const { pid, host, token } = value as Record<string, unknown>;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1) return undefined;
    if (typeof host !== 'string' || typeof token !== 'string' || !host || !token) return undefined;
    return { pid, host, token };
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
};

const isDeadOwner = (owner: LockOwner): boolean =>
  owner.host === os.hostname() && !isProcessAlive(owner.pid);

const isStale = (lock: string, owner: LockOwner | undefined): boolean =>
  owner ? isDeadOwner(owner) : Date.now() - fs.statSync(lock).mtimeMs > ORPHAN_LOCK_GRACE_MS;

const lockedFailure = (lock: string, owner: LockOwner | undefined): BuildFailure =>
  new BuildFailure(
    'output.locked',
    owner
      ? `Writer lock ${lock} is held by pid ${owner.pid} on ${owner.host}`
      : `Writer lock ${lock} is being created by another writer`,
    4,
    undefined,
    owner && owner.host !== os.hostname()
      ? `The owner runs on another host and cannot be checked; delete ${lock} only after that build has stopped.`
      : `Wait for that build to finish; a lock left by a process that is no longer running is reclaimed automatically.`,
  );

/**
 * A transition mutex serializes changes to the fixed .writer/owner.json record.
 * Its own record is installed in an already-populated directory and named by
 * its unique token: stale reclaimers can unlink only that generation, and rmdir
 * cannot remove a newly installed nonempty mutex.
 */
const transitionName = (token: string): string => `owner-${token}.json`;
const readTransition = (mutex: string): LockOwner | undefined => {
  let entries: string[];
  try {
    if (!fs.lstatSync(mutex).isDirectory()) throw lockedFailure(mutex, undefined);
    entries = fs.readdirSync(mutex);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  if (entries.length === 0) return undefined;
  const name = entries[0]!;
  if (entries.length !== 1 || !/^owner-[0-9a-f]{32}\.json$/u.test(name))
    throw lockedFailure(mutex, undefined);
  const owner = readOwner(path.join(mutex, name));
  if (owner && transitionName(owner.token) !== name) throw lockedFailure(mutex, undefined);
  return owner;
};

const removeEmpty = (directory: string): void => {
  try {
    fs.rmdirSync(directory);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) throw error;
  }
};

const removeTransition = (mutex: string, owner: LockOwner): void => {
  const file = path.join(mutex, transitionName(owner.token));
  if (readOwner(file)?.token !== owner.token) return;
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  removeEmpty(mutex);
};

const prepare = (directory: string, name: string, owner: LockOwner): string => {
  const staged = fs.mkdtempSync(path.join(directory, STAGE_PREFIX));
  try {
    fs.writeFileSync(path.join(staged, name), json(owner), { flag: 'wx' });
    return staged;
  } catch (error) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw error;
  }
};

const tryInstall = (staged: string, mutex: string): boolean => {
  try {
    fs.renameSync(staged, mutex);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
    if (
      process.platform === 'win32' &&
      (code === 'EPERM' || code === 'EACCES') &&
      fs.existsSync(mutex)
    )
      return false;
    throw error;
  }
};

const installTransition = (staged: string, mutex: string, wait: boolean): void => {
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < (wait ? 100 : 2); attempt++) {
    if (tryInstall(staged, mutex)) return;
    const owner = readTransition(mutex);
    if (!owner) removeEmpty(mutex);
    else if (isDeadOwner(owner)) removeTransition(mutex, owner);
    else if (!wait) throw lockedFailure(mutex, owner);
    if (wait) Atomics.wait(delay, 0, 0, 10);
  }
  throw lockedFailure(mutex, readTransition(mutex));
};

const withTransition = <T>(directory: string, wait: boolean, action: () => T): T => {
  const mutex = path.join(directory, TRANSITION_ENTRY);
  const owner = newOwner();
  const staged = prepare(directory, transitionName(owner.token), owner);
  try {
    installTransition(staged, mutex, wait);
  } catch (error) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  try {
    return action();
  } finally {
    removeTransition(mutex, owner);
  }
};

const replaceStaleOwner = (directory: string, lock: string, owner: LockOwner): void => {
  const pending = path.join(directory, STAGE_PREFIX + owner.token);
  try {
    fs.writeFileSync(pending, json(owner), { flag: 'wx' });
    fs.renameSync(pending, path.join(lock, OWNER_FILE));
  } catch (error) {
    fs.rmSync(pending, { force: true });
    throw error;
  }
};

const installWriter = (directory: string, lock: string, owner: LockOwner): void => {
  noLinks(lock);
  if (fs.existsSync(lock)) {
    const current = readOwner(path.join(lock, OWNER_FILE));
    if (!isStale(lock, current)) throw lockedFailure(lock, current);
    // Recovery replaces only the verified stale record, not the lock directory.
    return replaceStaleOwner(directory, lock, owner);
  }
  const staged = prepare(directory, OWNER_FILE, owner);
  try {
    fs.renameSync(staged, lock);
  } catch (error) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw error;
  }
};

/** Claims the writer lock and returns its token-verified, idempotent release. */
export const acquireWriterLock = (directory: string): (() => void) => {
  noLinks(directory);
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, WRITER_ENTRY);
  const owner = newOwner();
  withTransition(directory, false, () => installWriter(directory, lock, owner));
  return () =>
    withTransition(directory, true, () => {
      if (readOwner(path.join(lock, OWNER_FILE))?.token === owner.token)
        fs.rmSync(lock, { recursive: true });
    });
};
