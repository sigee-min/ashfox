import { sha256ByteDigest } from './provenance/digest';

declare const bufferKind: unique symbol;

interface ReadonlyView<K extends string> extends Iterable<number> {
  readonly [bufferKind]: K;
  readonly [index: number]: number;
  readonly length: number;
  readonly byteLength: number;
  readonly byteOffset: number;
  at(index: number): number | undefined;
  some(predicate: (value: number, index: number) => unknown): boolean;
  filter(predicate: (value: number, index: number) => unknown): ReadonlyView<K>;
  subarray(begin?: number, end?: number): ReadonlyView<K>;
}

export type ReadonlyUint8Array = ReadonlyView<'uint8'>;
export type ReadonlyInt32Array = ReadonlyView<'int32'>;
export type ReadonlyFloat32Array = ReadonlyView<'float32'>;

type PublishedView = ReadonlyUint8Array | ReadonlyInt32Array | ReadonlyFloat32Array;
type WritableView = Uint8Array | Int32Array | Float32Array;
type CacheView = PublishedView | WritableView;

/** Transfers ownership without allocating a new view or backing buffer. */
export function publishReadonly(view: Uint8Array | ReadonlyUint8Array): ReadonlyUint8Array;
export function publishReadonly(view: Int32Array | ReadonlyInt32Array): ReadonlyInt32Array;
export function publishReadonly(view: Float32Array | ReadonlyFloat32Array): ReadonlyFloat32Array;
export function publishReadonly(view: CacheView): PublishedView;
export function publishReadonly(view: CacheView): PublishedView {
  return view as PublishedView;
}

/** A writable allocation for a sink that needs to change published bytes. */
export function ownedCopy(view: ReadonlyUint8Array): Uint8Array;
export function ownedCopy(view: ReadonlyInt32Array): Int32Array;
export function ownedCopy(view: ReadonlyFloat32Array): Float32Array;
export function ownedCopy(view: PublishedView): WritableView {
  if (view instanceof Uint8Array) return new Uint8Array(view);
  if (view instanceof Int32Array) return new Int32Array(view);
  if (view instanceof Float32Array) return new Float32Array(view);
  throw new TypeError('Invalid published typed array');
}

// The standalone CLI already defines ASHFOX_VERSION at bundle time. Source runs
// default to complete development checks; the released bundle skips diagnostics.
declare const ASHFOX_VERSION: string | undefined;
const checkCache = (): boolean => {
  if (typeof process === 'undefined') return false;
  const mode = process.env.NODE_ENV;
  if (mode === 'production') return false;
  return mode === 'test' || mode === 'development' || typeof ASHFOX_VERSION === 'undefined';
};

const digestView = (view: PublishedView): string => {
  if (!ArrayBuffer.isView(view)) throw new TypeError('Invalid published typed array');
  return sha256ByteDigest(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
};

// Capture the digest of each published view to detect any byte mutation on a hit.
type ViewCheck = {
  readonly view: PublishedView;
  readonly byteLength: number;
  readonly digest: string;
};
const cacheChecks = new WeakMap<object, Map<string, readonly ViewCheck[]>>();

const captureView = (view: PublishedView): ViewCheck => ({
  view,
  byteLength: view.byteLength,
  digest: digestView(view),
});

const recordChecks = (cache: object, key: string, views: readonly PublishedView[]): void => {
  const entries = cacheChecks.get(cache) ?? new Map<string, readonly ViewCheck[]>();
  entries.set(key, views.map(captureView));
  cacheChecks.set(cache, entries);
};

const matchesView = (entry: ViewCheck, view: PublishedView): boolean =>
  entry.view === view && entry.byteLength === view.byteLength && entry.digest === digestView(view);

const verifyChecks = (cache: object, key: string, views: readonly PublishedView[]): void => {
  const entries = cacheChecks.get(cache)?.get(key);
  if (!entries) throw new Error(`Missing published cache check for ${key}`);
  if (entries.length !== views.length) throw new Error(`Published cache buffer mutated: ${key}`);
  for (let index = 0; index < entries.length; index += 1) {
    if (!matchesView(entries[index]!, views[index]!))
      throw new Error(`Published cache buffer mutated: ${key}`);
  }
};

/** The shared insertion/hit boundary for caches owning native typed-array views. */
export const readonlyCache = <T>(
  cache: Map<string, T> | undefined,
  viewsOf: (value: T) => readonly PublishedView[],
) => ({
  get(key: string): T | undefined {
    if (!cache) return undefined;
    const value = cache.get(key);
    if (!checkCache()) return value;
    if (value !== undefined) verifyChecks(cache, key, viewsOf(value));
    else if (cache.has(key)) verifyChecks(cache, key, []);
    return value;
  },
  set(key: string, value: T): void {
    if (!cache) return;
    const views = viewsOf(value);
    for (const view of views) publishReadonly(view);
    if (checkCache()) recordChecks(cache, key, views);
    cache.set(key, value);
  },
  clear(): void {
    if (!cache) return;
    cacheChecks.delete(cache);
    cache.clear();
  },
});
