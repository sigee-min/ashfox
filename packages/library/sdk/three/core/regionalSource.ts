/**
 * Reads a published regional world (#3720) over HTTP.
 *
 * Owner: three/core.
 * Guarantees: every byte handed out matched its digest, from the index, whose digest names the
 * generation, down to one section of a tile pack. A missing, short or changed file is an error.
 */
import {
  REGIONAL_INDEX_FILE,
  readRegionalIndex,
  type RegionalFileRef,
  type RegionalIndex,
  type RegionalRange,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { resolveRelUrl } from './helpers';

type Bytes = Uint8Array<ArrayBuffer>;

export interface RegionalSource {
  readonly index: RegionalIndex;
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

const verified = async (bytes: Bytes, sha256: string, label: string): Promise<Bytes> =>
  `sha256:${await hexDigest(bytes)}` === sha256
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
  const get = async (from: string, signal?: AbortSignal, range?: Run): Promise<Bytes> => {
    const headers = range && {
      Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
    };
    const response = await fetchFn(from, { signal, headers });
    if (!response.ok) failSource(`HTTP ${response.status} for ${from}`);
    const body = new Uint8Array(await response.arrayBuffer());
    signal?.throwIfAborted();
    // A server that ignores `Range` answers 200 with the whole file.
    if (!range || response.status === 206) return body;
    return body.subarray(range.offset, range.offset + range.length);
  };
  const pointer = await get(url, options.signal);
  if (options.sha256 && (await hexDigest(pointer)) !== options.sha256) {
    failSource(`${url} is not the world that the manifest names`);
  }
  const { generation } = JSON.parse(new TextDecoder().decode(pointer)) as {
    generation: unknown;
  };
  if (typeof generation !== 'string' || !/^[0-9a-f]{64}$/.test(generation)) {
    failSource(`${url} names no generation`);
  }
  const at = (path: string): string => resolveRelUrl(`generations/${generation}/${path}`, url);
  const bytes = await get(at(REGIONAL_INDEX_FILE), options.signal);
  await verified(bytes, `sha256:${generation}`, REGIONAL_INDEX_FILE);
  return {
    index: readRegionalIndex(new TextDecoder().decode(bytes)),
    file: async (ref, signal) => verified(await get(at(ref.path), signal), ref.sha256, ref.path),
    sections: async (tile, names, signal) => {
      const found = new Map<string, Bytes>();
      await Promise.all(
        runsOf(tile, names).map(async (run) => {
          const body = await get(at(tile.pack.path), signal, run);
          for (const [name, { offset, length, sha256 }] of run.parts) {
            const part = body.subarray(offset - run.offset, offset - run.offset + length);
            found.set(name, await verified(part, sha256, `${tile.pack.path} ${name}`));
          }
        }),
      );
      return found;
    },
  };
};
