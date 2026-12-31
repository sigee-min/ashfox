/** One input that many tasks of a pool read: encoded once, opened once by each worker. */
import { randomUUID } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { isMainThread } from 'node:worker_threads';

export interface SharedInput {
  readonly key: string;
  readonly bytes: SharedArrayBuffer;
}

export const shareInput = (value: unknown): SharedInput => {
  const encoded = serialize(value);
  const bytes = new SharedArrayBuffer(encoded.length);
  new Uint8Array(bytes).set(encoded);
  return { key: randomUUID(), bytes };
};

/**
 * Interleaved worlds can lend one worker to different inputs, so a worker keeps the last pair.
 * Only a pool worker keeps any: it ends with its build, the main thread does not.
 */
export const sharedReader = <T, R>(open: (value: T) => R) => {
  const held = new Map<string, R>();
  return ({ key, bytes }: SharedInput): R => {
    const hit = held.get(key);
    if (hit) return hit;
    const opened = open(deserialize(new Uint8Array(bytes)) as T);
    if (isMainThread) return opened;
    if (held.size === 2) held.delete(held.keys().next().value!);
    held.set(key, opened);
    return opened;
  };
};
