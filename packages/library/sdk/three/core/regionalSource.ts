/**
 * Reads a published regional world (#3720) over HTTP.
 *
 * Owner: three/core.
 * Guarantees: every byte handed out matched its digest, from the index, whose digest names the
 * generation, down to one section of a tile pack. A missing, short or changed file is an error.
 * A file that lies in parts is joined here; one that is not the file named is asked for again.
 */
import {
  joinRegionalFile,
  readRegionalIndex,
  regionalChunkKey,
  regionalTileKey,
  RegionalEdits,
  REGIONAL_INDEX_FILE,
  regionalPartPaths,
  type RegionalFileRef,
  type RegionalIndex,
  type RegionalPointer,
  type RegionalRange,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { resolveRelUrl } from './helpers';

type Bytes = Uint8Array<ArrayBuffer>;

export interface RegionalSource {
  readonly edits: (
    world: string,
    epoch: number,
    limit: number,
    signal: AbortSignal,
  ) => Promise<RegionalEdits>;
  readonly publish: (tile: RegionalTileRecord) => void;
  readonly index: RegionalIndex;
  /** The bytes of `current.json`, the generation it names and the parts of its index. */
  readonly pointer: Bytes;
  readonly generation: string;
  readonly indexParts?: readonly string[];
  /** One file as it lies on disk, by its path in the generation. */
  readonly stored: (path: string, sha256: string, signal?: AbortSignal) => Promise<Bytes>;
  /** A whole file of the generation: a texture or a file of an archetype. */
  readonly file: (ref: RegionalFileRef, signal?: AbortSignal) => Promise<Bytes>;
  /**
   * Those of the named sections that the tile holds, adjoining ones in one range request. Each is
   * a view on the bytes of its request.
   */
  readonly sections: (
    tile: RegionalTileRecord,
    names: readonly string[],
    signal?: AbortSignal,
  ) => Promise<ReadonlyMap<string, Bytes>>;
}

const failSource = (message: string): never => {
  throw new Error(`Regional world: ${message}`);
};

const hexDigest = async (bytes: Bytes): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const matches = async (bytes: Bytes, sha256: string): Promise<boolean> =>
  `sha256:${await hexDigest(bytes)}` === sha256;

const verified = async (bytes: Bytes, sha256: string, label: string): Promise<Bytes> =>
  (await matches(bytes, sha256))
    ? bytes
    : failSource(`${label} is not the bytes that its index names`);

interface Run {
  readonly offset: number;
  length: number;
  readonly parts: (readonly [string, RegionalRange])[];
}

/** Sections that follow each other in their pack. */
const runsOf = (tile: RegionalTileRecord, names: readonly string[]): Run[] => {
  const held = names
    .flatMap((name) => (tile.sections[name] ? [[name, tile.sections[name]] as const] : []))
    .sort((a, b) => a[1].offset - b[1].offset);
  const runs: Run[] = [];
  for (const part of held) {
    const { offset, length } = part[1];
    const last = runs.at(-1);
    if (last && last.offset + last.length === offset) {
      last.length += length;
      last.parts.push(part);
    } else runs.push({ offset, length, parts: [part] });
  }
  return runs;
};

/** A failed part or range ends only the reads that belong to the same request. */
const readTogether = async <T, R>(
  items: readonly T[],
  caller: AbortSignal | undefined,
  read: (item: T, signal: AbortSignal, index: number) => Promise<R>,
): Promise<R[]> => {
  caller?.throwIfAborted();
  const scope = new AbortController();
  const abort = () => scope.abort(caller?.reason);
  caller?.addEventListener('abort', abort, { once: true });
  try {
    const results = await Promise.all(items.map((item, index) => read(item, scope.signal, index)));
    scope.signal.throwIfAborted();
    return results;
  } catch (error) {
    scope.signal.throwIfAborted();
    scope.abort(error);
    throw error;
  } finally {
    caller?.removeEventListener('abort', abort);
  }
};

/** A custom fetch may leave the body running after the request signal fires. */
const readBody = async (response: Response, from: string, signal?: AbortSignal): Promise<Bytes> => {
  if (!response.ok || signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    signal?.throwIfAborted();
    failSource(`HTTP ${response.status} for ${from}`);
  }
  if (!signal || !response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      chunks.push(value);
      length += value.length;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

/** The stage A pack and each of its ranges have already passed digest checks. */
export function regionalSections(
  tile: RegionalTileRecord,
  bytes: Bytes,
  names = Object.keys(tile.sections) as readonly string[],
) {
  const result = new Map<string, Bytes>();
  for (const name of names) {
    const range = tile.sections[name];
    if (range) result.set(name, bytes.subarray(range.offset, range.offset + range.length));
  }
  return result;
}

/** `url` is the `current.json` of the published world, `sha256` what a manifest records of it. */
export const openRegionalSource = async (
  url: string,
  options: {
    readonly fetchFn: typeof fetch;
    readonly signal?: AbortSignal;
    readonly sha256?: string;
  },
): Promise<RegionalSource> => {
  const { fetchFn } = options;
  const get = async (
    from: string,
    signal?: AbortSignal,
    range?: Run,
    cache?: RequestCache,
  ): Promise<Bytes> => {
    const headers = range && {
      Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
    };
    signal?.throwIfAborted();
    const response = await fetchFn(from, { signal, headers, cache });
    const body = await readBody(response, from, signal);
    // A server that ignores `Range` answers 200 with the whole file.
    if (!range || response.status === 206) return body;
    return body.subarray(range.offset, range.offset + range.length);
  };
  const pointer = await get(url, options.signal);
  if (options.sha256 && (await hexDigest(pointer)) !== options.sha256) {
    failSource(`${url} is not the world that the manifest names`);
  }
  const { generation, indexParts } = JSON.parse(
    new TextDecoder().decode(pointer),
  ) as RegionalPointer;
  if (typeof generation !== 'string' || !/^[0-9a-f]{64}$/.test(generation)) {
    failSource(`${url} names no generation`);
  }
  const at = (path: string): string => resolveRelUrl(`generations/${generation}/${path}`, url);
  // A file that is not the one named is asked for once more, past what a cache holds.
  const stored = async (path: string, sha256: string, signal?: AbortSignal): Promise<Bytes> => {
    const bytes = await get(at(path), signal);
    if (await matches(bytes, sha256)) return bytes;
    return verified(await get(at(path), signal, undefined, 'reload'), sha256, path);
  };
  const whole = async (
    file: Pick<RegionalFileRef, 'path' | 'sha256' | 'parts'>,
    signal?: AbortSignal,
  ): Promise<Bytes> => {
    const pieces = await readTogether(regionalPartPaths(file), signal, (path, scope, part) =>
      stored(path, file.parts?.[part] ?? file.sha256, scope),
    );
    if (!file.parts) return pieces[0]!;
    const joined = joinRegionalFile(file, (_, part) => pieces[part]!) as Bytes;
    return verified(joined, file.sha256, file.path);
  };
  const listed = { path: REGIONAL_INDEX_FILE, sha256: `sha256:${generation}`, parts: indexParts };
  const text = async (signal?: AbortSignal) =>
    new TextDecoder().decode(await whole(listed, signal));
  const index = readRegionalIndex(await text(options.signal));
  const tiles = new Map(index.tiles);
  let edits: RegionalEdits | undefined;
  return {
    index: { header: index.header, tiles },
    edits: async (world, epoch, limit, signal) =>
      (edits ??= await RegionalEdits.open(world, epoch, await text(signal), tiles.size, limit)),
    publish: (tile) => {
      tiles.set(regionalTileKey(tile.level, tile.x, tile.z), tile);
    },
    pointer,
    generation: generation as string,
    indexParts,
    stored,
    file: whole,
    sections: async (tile, names, signal) => {
      signal?.throwIfAborted();
      const changed = edits?.payload(regionalChunkKey(edits.revision.world, tile));
      if (changed) return regionalSections(tile, changed, names);
      const found = new Map<string, Bytes>();
      await readTogether(runsOf(tile, names), signal, async (run, scope) => {
        const body = await get(at(tile.pack.path), scope, run);
        for (const [name, { offset, length, sha256 }] of run.parts) {
          const part = body.subarray(offset - run.offset, offset - run.offset + length);
          found.set(name, await verified(part, sha256, `${tile.pack.path} ${name}`));
        }
      });
      return found;
    },
  };
};
