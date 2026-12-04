import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BuildFailure } from '../bundle/contract';
import { json } from '../shared/digest';
import { noLinks } from './paths';

/** A lock without a readable owner record is only reclaimed after this grace period. */
const ORPHAN_LOCK_GRACE_MS = 60_000;

interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
}

const readOwner = (lock: string): LockOwner | undefined => {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')) as unknown;
    if (typeof value !== 'object' || value === null) return undefined;
    const { pid, host, token } = value as Record<string, unknown>;
    if (!Number.isInteger(pid) || typeof host !== 'string' || typeof token !== 'string')
      return undefined;
    return { pid: pid as number, host, token };
  } catch {
    return undefined;
  }
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/** Returns the reason a lock may be reclaimed, or undefined when its writer may still be live. */
const staleReason = (lock: string, owner: LockOwner | undefined): string | undefined => {
  if (!owner) {
    const age = Date.now() - fs.statSync(lock).mtimeMs;
    return age > ORPHAN_LOCK_GRACE_MS ? 'lock has no owner record' : undefined;
  }
  if (owner.host !== os.hostname()) return undefined;
  return isProcessAlive(owner.pid) ? undefined : `owner pid ${owner.pid} is not running`;
};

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

/** Moves a stale lock aside atomically so concurrent reclaimers cannot remove a fresh lock. */
const reclaim = (lock: string, judged: LockOwner | undefined): void => {
  const aside = `${lock}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lock, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (readOwner(aside)?.token !== judged?.token) {
    try {
      fs.renameSync(aside, lock);
    } catch {
      fs.rmSync(aside, { recursive: true, force: true });
    }
    throw lockedFailure(lock, readOwner(lock));
  }
  fs.rmSync(aside, { recursive: true, force: true });
};

/** Creates `<directory>/.writer`, reclaiming a lock whose recorded writer is provably gone. */
export const acquireWriterLock = (directory: string): string => {
  noLinks(directory);
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, '.writer');
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = readOwner(lock);
      if (attempt > 0 || staleReason(lock, owner) === undefined) throw lockedFailure(lock, owner);
      reclaim(lock, owner);
    }
  }
  const owner: LockOwner = {
    pid: process.pid,
    host: os.hostname(),
    token: crypto.randomBytes(8).toString('hex'),
  };
  fs.writeFileSync(path.join(lock, 'owner.json'), json(owner));
  return lock;
};
