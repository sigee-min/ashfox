interface ChunkFailureRecord {
  readonly attempts: number;
  readonly lastFailedAtMs: number;
  readonly retryAtMs: number;
}

export interface ChunkRetryBackoff<Key> {
  canAttempt(key: Key, nowMs?: number): boolean;
  recordFailure(key: Key, nowMs?: number): ChunkFailureRecord;
  recordSuccess(key: Key): void;
  evictWhere(shouldEvict: (key: Key) => boolean): void;
  dispose(): void;
  size(): number;
  get(key: Key): ChunkFailureRecord | undefined;
}

interface ChunkRetryBackoffOptions {
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly now?: () => number;
}

const CHUNK_RETRY_BASE_MS = 1000;
const CHUNK_RETRY_MAX_MS = 30_000;

/**
 * Tracks per-chunk fetch/decode failures with bounded exponential backoff so
 * failing chunks do not hammer the loader on every LOD tick.
 */
export const createChunkRetryBackoff = <Key = string>(
  options: ChunkRetryBackoffOptions = {},
): ChunkRetryBackoff<Key> => {
  const baseMs = Math.max(1, options.baseMs ?? CHUNK_RETRY_BASE_MS);
  const maxMs = Math.max(baseMs, options.maxMs ?? CHUNK_RETRY_MAX_MS);
  const now = options.now ?? (() => Date.now());
  const failures = new Map<Key, ChunkFailureRecord>();

  return {
    canAttempt(key, nowMs = now()) {
      const record = failures.get(key);
      return record === undefined || nowMs >= record.retryAtMs;
    },
    recordFailure(key, nowMs = now()) {
      const previous = failures.get(key);
      const attempts = (previous?.attempts ?? 0) + 1;
      const delayMs = Math.min(maxMs, baseMs * 2 ** (attempts - 1));
      const record: ChunkFailureRecord = {
        attempts,
        lastFailedAtMs: nowMs,
        retryAtMs: nowMs + delayMs,
      };
      failures.set(key, record);
      return record;
    },
    recordSuccess(key) {
      failures.delete(key);
    },
    evictWhere(shouldEvict) {
      for (const key of failures.keys()) {
        if (shouldEvict(key)) failures.delete(key);
      }
    },
    dispose() {
      failures.clear();
    },
    size() {
      return failures.size;
    },
    get(key) {
      return failures.get(key);
    },
  };
};
