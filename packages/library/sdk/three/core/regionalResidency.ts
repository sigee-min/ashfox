/** Shared decoded payloads in one committed world. A pin is the lifetime of a
 * consumer, not the lifetime of the request that happened to run first. */
import { RegionalDecoder } from './regionalDecode';

export const REGIONAL_REQUEST_BYTES = 8 << 20;

/** One consumer can stop waiting without cancelling another consumer’s read. */
export function regionalWait<T>(request: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}

interface RegionalEntry {
  readonly controller: AbortController;
  readonly pins: Set<AbortSignal>;
  readonly bytes: number;
  readonly result: Promise<unknown>;
  ready: boolean;
}

export class RegionalResidency {
  readonly decoder = new RegionalDecoder();
  private readonly entries = new Map<string, RegionalEntry>();
  private used = 0;
  private staging = 0;
  private readonly waiting = new Set<() => boolean>();
  private closed = false;
  constructor(private capacity: number) {}

  private peers?: Set<RegionalResidency>;
  share(peers: Set<RegionalResidency>) {
    this.peers = peers;
    peers.add(this);
  }
  get limit() {
    let limit = this.capacity;
    if (this.peers) for (const peer of this.peers) if (peer !== this) limit -= peer.bytes;
    return Math.max(0, limit);
  }

  resize(limit: number) {
    this.capacity = limit;
    this.trim(0);
  }

  get bytes() {
    return this.used;
  }

  /** Keep the decoded layer charged until the last consumer has copied its
   * last block. Wait for staging space before fetching or posting to a worker. */
  stage(bytes: number, signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<void>((done, fail) => {
      const admit = () => {
        let staged = 0;
        for (const peer of this.peers ?? [this]) staged += peer.staging;
        if (staged && staged + bytes > REGIONAL_REQUEST_BYTES) return false;
        this.waiting.delete(admit);
        signal.removeEventListener('abort', cancel);
        try {
          this.reserve(bytes);
          this.staging += bytes;
          signal.addEventListener(
            'abort',
            () => {
              this.staging -= bytes;
              this.used -= bytes;
              this.drain();
            },
            { once: true },
          );
          done();
        } catch (error) {
          fail(error);
        }
        return true;
      };
      const cancel = () => {
        this.waiting.delete(admit);
        fail(signal.reason);
        this.drain();
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.add(admit);
      this.drain();
    });
  }

  private drain() {
    for (const peer of this.peers ?? [this]) for (const admit of peer.waiting) if (!admit()) break;
  }

  private remove(key: string, entry: RegionalEntry) {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    this.used -= entry.bytes;
    entry.controller.abort();
  }

  private trim(bytes: number) {
    for (const [key, entry] of this.entries) {
      if (this.used + bytes <= this.limit) break;
      if (!entry.pins.size) this.remove(key, entry);
    }
  }

  private reserve(bytes: number) {
    if (this.closed) throw new Error('Disposed regional residency');
    this.trim(bytes);
    if (this.used + bytes > this.limit)
      throw new Error('Regional dependency exceeds resident budget');
    this.used += bytes;
  }

  private begin<T>(key: string, bytes: number, load: (signal: AbortSignal) => Promise<T>) {
    this.reserve(bytes);
    const controller = new AbortController();
    const result = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    });
    const entry: RegionalEntry = { controller, pins: new Set(), bytes, result, ready: false };
    result.then(
      () => {
        entry.ready = true;
      },
      () => this.remove(key, entry),
    );
    return entry;
  }

  async acquire<T>(
    key: string,
    bytes: number,
    signal: AbortSignal,
    load: (signal: AbortSignal) => Promise<T>,
    transient = false,
  ): Promise<T> {
    signal.throwIfAborted();
    const entry = this.entries.get(key) ?? this.begin(key, bytes, load);
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (!entry.pins.has(signal)) {
      entry.pins.add(signal);
      const release = () => {
        entry.pins.delete(signal);
        if ((transient || !entry.ready || this.used > this.limit) && !entry.pins.size)
          this.remove(key, entry);
      };
      signal.addEventListener('abort', release, { once: true, signal: entry.controller.signal });
    }
    const value = await (entry.ready ? entry.result : regionalWait(entry.result, signal));
    signal.throwIfAborted();
    entry.controller.signal.throwIfAborted();
    return value as T;
  }

  dispose() {
    this.closed = true;
    this.peers?.delete(this);
    this.drain();
    this.decoder.dispose();
    for (const [key, entry] of this.entries) this.remove(key, entry);
  }
}
