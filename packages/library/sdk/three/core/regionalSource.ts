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
  regionalContainerCursor,
  readRegionalLine,
  checkRegionalSections,
  checkRegionalSupport,
  readRegionalCatalog,
  regionalDependencyFiles,
  readRegionalHeader,
  regionalTileKey,
  type RegionalIndexPage,
  type RegionalHeader,
  REGIONAL_INDEX_FILE,
  regionalIndexFile,
  regionalPartPaths,
  type RegionalFileRef,
  type RegionalIndex,
  type RegionalPointer,
  type RegionalPlacement,
  type RegionalFragment,
  type RegionalArchetype,
  REGIONAL_INTERIOR_LOAD_METERS,
  type RegionalRange,
  type RegionalVoxelDirectory,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { WORLD_DELIVERY_MAX_FILE_BYTES } from '../../spec/worldDelivery';
import { STOCK_QUALITY } from '../../spec/quality';
import { spawnRing } from '../../spec/streaming/index';
import { REGIONAL_REQUEST_BYTES, RegionalResidency, regionalWait } from './regionalResidency';
import { resolveRelUrl } from './assetUrl';
import {
  validSwitchBinding,
  readGameAssetsManifest,
  type GameAssetWire,
  type GameAssetsWire,
} from '../../spec/gameManifest';
import type { ModelBlock, ModelStates } from '../../spec/gameNested';

type Bytes = Uint8Array<ArrayBuffer>;

export interface RegionalSource {
  readonly residency: RegionalResidency;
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
  readonly voxelRanges: (
    directory: RegionalVoxelDirectory,
    ids: ReadonlySet<number>,
    signal: AbortSignal,
  ) => Promise<(DataView | undefined)[]>;
  readonly sections: (
    tile: RegionalTileRecord,
    names: readonly string[],
    signal?: AbortSignal,
  ) => Promise<ReadonlyMap<string, Bytes>>;
}

/** What every reader of a generation has, also one that opened only its directory. */
type PublishedFiles = Omit<RegionalSource, 'index' | 'residency' | 'voxelRanges'>;

const failSource = (message: string): never => {
  throw new Error(`Regional world: ${message}`);
};

const hexDigest = async (bytes: Bytes): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const matches = async (bytes: Bytes, sha256: string): Promise<boolean> =>
  `sha256:${await hexDigest(bytes)}` === sha256;

export const verifiedRegionalFile = async (
  bytes: Bytes,
  sha256: string,
  label: string,
): Promise<Bytes> =>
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

/** Keep verified bytes charged through consumption. Only the front of the window
 * can publish or fail, even when later reads settle first. */
export async function readRegionalInputs<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  size: (item: T) => number,
  read: (item: T, scope: AbortSignal) => Promise<R>,
  consume: (item: T, result: R) => void | Promise<void>,
) {
  const owner = new AbortController();
  const scope = AbortSignal.any([signal, owner.signal]);
  const pending: { item: T; bytes: number; result: Promise<R> }[] = [];
  let used = 0,
    next = 0;
  try {
    while (next < items.length || pending.length) {
      scope.throwIfAborted();
      while (next < items.length && pending.length < 4) {
        const item = items[next]!;
        const bytes = size(item);
        if (pending.length && used + bytes > REGIONAL_REQUEST_BYTES) break;
        const result = read(item, scope);
        // Observe speculative failures immediately, rethrow in request order below.
        void result.catch(() => {});
        pending.push({ item, bytes, result });
        used += bytes;
        next++;
      }
      const { item, bytes, result } = pending.shift()!;
      const data = await result;
      scope.throwIfAborted();
      await consume(item, data);
      used -= bytes;
    }
  } finally {
    owner.abort();
  }
}

export function regionalVoxelBytes(directory: RegionalVoxelDirectory, ids?: ReadonlySet<number>) {
  let index = 0,
    bytes = 0;
  for (const pack of directory.packs)
    for (const range of pack.ranges) if (!ids || ids.has(index++)) bytes += range.length;
  return bytes;
}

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
const readBody = async (
  response: Response,
  from: string,
  limit: number,
  signal?: AbortSignal,
): Promise<Bytes> => {
  if (!response.ok || signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    signal?.throwIfAborted();
    failSource(`HTTP ${response.status} for ${from}`);
  }
  if (Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {});
    failSource('oversized response for ' + from);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (value.length > limit - length) {
        cancel();
        failSource('oversized response for ' + from);
      }
      chunks.push(value);
      length += value.length;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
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

type RegionalRequestRange = Pick<Run, 'offset' | 'length'> & { bytes?: number };
function regionalResponse(
  from: string,
  response: Response,
  body: Bytes,
  range?: RegionalRequestRange,
) {
  // A server that ignores Range answers 200 with the whole file.
  if (!range) return body;
  if (response.status === 206) {
    const span = response.headers.get('Content-Range');
    const end = range.offset + range.length;
    const total = span?.split('/')[1];
    if (
      body.length !== range.length ||
      (span !== null &&
        (span !== `bytes ${range.offset}-${end - 1}/${total}` ||
          !Number.isSafeInteger(Number(total)) ||
          Number(total) < end ||
          (range.bytes !== undefined && Number(total) !== range.bytes)))
    )
      failSource('wrong range for ' + from);
    return body;
  }
  if (
    (range.bytes !== undefined && body.length !== range.bytes) ||
    range.length > body.length - range.offset
  )
    failSource('wrong file length for ' + from);
  return body.slice(range.offset, range.offset + range.length);
}

function requestFrom(fetchFn: typeof fetch, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 0xffffffff)
    throw new RangeError('Invalid concurrency');
  let active = 0;
  const waiting: (() => void)[] = [];
  // Opening the directory still needs a reader when no pin can be admitted.
  const read = async (from: string, init: RequestInit, range?: RegionalRequestRange) => {
    if (active >= Math.max(1, limit)) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      init.signal?.throwIfAborted();
      const response = await fetchFn(from, init);
      const size = response.status === 206 ? range?.length : range?.bytes;
      return {
        response,
        body: await readBody(
          response,
          from,
          size ?? WORLD_DELIVERY_MAX_FILE_BYTES,
          init.signal ?? undefined,
        ),
      };
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  return async (
    from: string,
    signal?: AbortSignal,
    range?: RegionalRequestRange,
    cache?: RequestCache,
  ): Promise<Bytes> => {
    const headers = range && {
      Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
    };
    signal?.throwIfAborted();
    const request = read(from, { signal, headers, cache }, range).then(({ response, body }) => {
      return regionalResponse(from, response, body, range);
    });
    return signal ? regionalWait(request, signal) : request;
  };
}

/** Brick ranges lie in the one residency by pack digest and range, pinned while `signal` lasts.
 * Adjoining absent ones come in one request. */
async function readBrickRanges(
  directory: RegionalVoxelDirectory,
  ids: ReadonlySet<number>,
  signal: AbortSignal,
  residency: RegionalResidency,
  get: ReturnType<typeof requestFrom>,
  at: (path: string) => string,
) {
  const slices: (DataView | undefined)[] = [];
  const reads: Promise<void>[] = [];
  for (const { file, ranges } of directory.packs) {
    const first = slices.length;
    slices.length += ranges.length;
    const key = (r: RegionalRange) => `${file.sha256}:${r.offset}:${r.length}`;
    const absent = (i: number) => ids.has(first + i) && !residency.has(key(ranges[i]!));
    const take = (i: number, load: (signal: AbortSignal) => Promise<DataView>) =>
      residency.acquire(key(ranges[i]!), ranges[i]!.length, signal, load).then((data) => {
        slices[first + i] = data;
      });
    for (let i = 0; i < ranges.length;) {
      const start = i;
      while (i < ranges.length && absent(i)) i++;
      if (i === start) {
        if (ids.has(first + i)) reads.push(take(i, () => failSource('absent brick range')));
        i++;
        continue;
      }
      const offset = ranges[start]!.offset;
      const length = ranges[i - 1]!.offset + ranges[i - 1]!.length - offset;
      // The request ends once no range of it is wanted any more.
      const request = new AbortController();
      let wanted = i - start;
      let body: Promise<Bytes> | undefined;
      for (let k = start; k < i; k++) {
        const r = ranges[k]!;
        const load = async (scope: AbortSignal) => {
          scope.addEventListener('abort', () => --wanted || request.abort(), { once: true });
          body ??= get(at(file.path), request.signal, { offset, length, bytes: file.bytes });
          const part = (await body).slice(r.offset - offset, r.offset - offset + r.length);
          if (part.length !== r.length) failSource('invalid brick range length');
          await verifiedRegionalFile(part, r.sha256, file.path);
          return new DataView(part.buffer);
        };
        reads.push(take(k, load));
      }
    }
  }
  await Promise.all(reads);
  return slices;
}

/** `url` is the `current.json` of the published world, `sha256` what a manifest records of it. */
const openRegionalPages = async (
  url: string,
  options: {
    readonly fetchFn: typeof fetch;
    readonly residentBytes?: number;
    readonly concurrency?: number;
    readonly signal?: AbortSignal;
    readonly sha256?: string;
  },
) => {
  const { fetchFn } = options;
  const get = requestFrom(fetchFn, options.concurrency ?? 4);
  const pointer = await get(url, options.signal);
  if (options.sha256 && (await hexDigest(pointer)) !== options.sha256) {
    failSource(`${url} is not the world that the manifest names`);
  }
  const { generation, indexParts, pages, partBytes } = JSON.parse(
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
    return verifiedRegionalFile(await get(at(path), signal, undefined, 'reload'), sha256, path);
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
    return verifiedRegionalFile(joined, file.sha256, file.path);
  };
  const listed = regionalIndexFile({ generation, indexParts });
  const paths = regionalPartPaths(listed);
  const length = checkDirectory(pages, paths.length, partBytes);
  const readPage = async (page: RegionalIndexPage, joined?: Bytes) => {
    if (joined)
      return verifiedRegionalFile(
        joined.subarray(page.offset, page.offset + page.length),
        page.sha256,
        REGIONAL_INDEX_FILE,
      );
    const size = partBytes ?? length;
    const start = Math.floor(page.offset / size);
    const last = Math.floor((page.offset + page.length - 1) / size);
    const pieces = await readTogether(
      paths.slice(start, last + 1),
      options.signal,
      (path, scope, i) => {
        const base = (start + i) * size;
        const offset = Math.max(0, page.offset - base);
        return get(at(path), scope, {
          offset,
          length: Math.min(size, page.offset + page.length - base) - offset,
        });
      },
    );
    const bytes = new Uint8Array(page.length);
    let offset = 0;
    for (const piece of pieces) {
      bytes.set(piece, offset);
      offset += piece.length;
    }
    if (offset !== bytes.length) failSource('short index page');
    return verifiedRegionalFile(bytes, page.sha256, REGIONAL_INDEX_FILE);
  };
  const all = async () => {
    // Coalesce adjacent ranges for a full open. Fetch physical parts concurrently.
    const bytes = await whole(listed, options.signal);
    if (bytes.length !== length) failSource('index length mismatch');
    const checked = Promise.all(pages.map((p) => readPage(p, bytes)));
    const [index] = await Promise.all([
      Promise.resolve().then(() => readRegionalIndex(new TextDecoder().decode(bytes))),
      checked,
    ]);
    return index;
  };
  const files: PublishedFiles = {
    pointer,
    generation: generation as string,
    indexParts,
    stored,
    file: whole,
    sections: async (tile, names, signal) => {
      signal?.throwIfAborted();
      const found = new Map<string, Bytes>();
      await readTogether(runsOf(tile, names), signal, async (run, scope) => {
        const body = await get(at(tile.pack.path), scope, { ...run, bytes: tile.pack.bytes });
        for (const [name, { offset, length, sha256 }] of run.parts) {
          const part = body.subarray(offset - run.offset, offset - run.offset + length);
          found.set(name, await verifiedRegionalFile(part, sha256, `${tile.pack.path} ${name}`));
        }
      });
      return found;
    },
  };
  return {
    ...files,
    pages,
    readPage: (at: number) => readPage(pages[at] ?? failSource('missing page')),
    all: async (): Promise<RegionalSource> => {
      const residency = new RegionalResidency(
        options.residentBytes ?? STOCK_QUALITY.balanced.residentMb << 20,
      );
      return {
        ...files,
        index: await all(),
        residency,
        voxelRanges: (directory, ids, signal) =>
          readBrickRanges(directory, ids, signal, residency, get, at),
      };
    },
    ring: ringReader(pages, readPage, files, options.signal),
  };
};

const checkDirectory = (pages: readonly RegionalIndexPage[], parts: number, size?: number) => {
  let offset = 0;
  for (const page of pages) {
    if (page.offset !== offset || !Number.isSafeInteger(page.length) || page.length < 1)
      failSource('invalid index range');
    offset += page.length;
  }
  const valid =
    parts === 1
      ? size === undefined
      : size !== undefined &&
        Number.isSafeInteger(size) &&
        size > 0 &&
        Math.ceil(offset / size) === parts;
  if (!valid || pages[0]?.kind !== 'metadata' || !Number.isSafeInteger(offset))
    failSource('invalid index pages');
  return offset;
};

type OpenOptions = Parameters<typeof openRegionalPages>[1];
type Directory = Awaited<ReturnType<typeof openRegionalPages>>;

/** Open just the directory for selective seeks, or install all pages for travel. */
export function openRegionalSource(
  url: string,
  options: OpenOptions,
  scope: 'directory',
): Promise<Directory>;
export function openRegionalSource(url: string, options: OpenOptions): Promise<RegionalSource>;
export async function openRegionalSource(url: string, options: OpenOptions, scope?: 'directory') {
  const root = await openRegionalPages(url, options);
  return scope === 'directory' ? root : root.all();
}

type PageRead = (page: RegionalIndexPage) => Promise<Bytes>;
type Intersects = (page: RegionalIndexPage) => boolean | undefined;
const decode = (bytes: Bytes) => new TextDecoder().decode(bytes);

const readLeaves = async (
  pages: readonly RegionalIndexPage[],
  read: PageRead,
  keys: Set<string>,
  intersects: Intersects,
) => {
  const tiles = new Map<string, RegionalTileRecord>();
  const lines = await Promise.all(
    pages.filter((p) => p.kind === 'tiles' && intersects(p)).map((p) => read(p)),
  );
  for (const bytes of lines) {
    // A page may start and end inside a container. Its internal ranges still abut.
    let cursor: ReturnType<typeof regionalContainerCursor> | undefined;
    for (const line of decode(bytes).trimEnd().split('\n')) {
      const record = readRegionalLine(line);
      if ('tile' in record) {
        cursor ??= regionalContainerCursor(record.tile.sections.mesh!.offset);
        cursor.tile(record.tile);
        const { level, x, z } = record.tile;
        const key = regionalTileKey(level, x, z);
        if (tiles.has(key)) failSource('duplicate spawn leaf');
        if (keys.has(key)) tiles.set(key, record.tile);
      }
    }
  }
  if (keys.size !== tiles.size) failSource('missing spawn leaf');
  return tiles;
};

const readRingSections = async (
  tiles: ReadonlyMap<string, RegionalTileRecord>,
  files: PublishedFiles,
  metadata: RegionalHeader,
  signal?: AbortSignal,
) => {
  const owners = new Set<number>();
  const sections = new Map<string, ReadonlyMap<string, Bytes>>();
  await Promise.all(
    [...tiles].map(async ([key, tile]) => {
      checkRegionalSections(tile, metadata.bounds);
      const parts = await files.sections(
        tile,
        Object.keys(tile.sections).filter((name) => name !== 'gi' && name !== 'ray'),
        signal,
      );
      sections.set(key, parts);
      for (const name of ['placements', 'decoration']) {
        const bytes = parts.get(name);
        if (bytes) for (const row of JSON.parse(decode(bytes))) owners.add(row.archetype);
      }
    }),
  );
  return { owners, sections };
};

const catalogReader = (
  pages: readonly RegionalIndexPage[],
  read: PageRead,
  intersects: Intersects,
) => {
  const catalogPages = new Map<RegionalIndexPage, Promise<Bytes>>();
  return async <K extends 'archetypes' | 'propPages' | 'flights'>(kind: K, ids?: Set<number>) => {
    const result = new Map<number, NonNullable<RegionalHeader[K]>[number]>();
    const wanted = pages.filter(
      (p) =>
        p.kind === kind &&
        (ids
          ? [...ids].some((i) => i >= p.first! && i < p.end!)
          : kind !== 'flights' || intersects(p)),
    );
    await Promise.all(
      wanted.map(async (p) => {
        const pending = catalogPages.get(p) ?? read(p);
        catalogPages.set(p, pending);
        const rows = readRegionalCatalog(kind, p, decode(await pending));
        for (const [at, row] of rows.entries()) {
          const i = p.first! + at;
          if (!ids || ids.has(i)) result.set(i, row);
        }
      }),
    );
    if (ids && result.size !== ids.size) failSource('missing ' + kind);
    return result;
  };
};

type FragmentPoint = readonly [number, number, number];
export type LightOwnerId = string;
export const lightOwnerId = (instance: string, local: string): LightOwnerId =>
  instance ? instance + '/' + local : local;
export type FixtureOwners = Map<number, { id: LightOwnerId; room?: string; off: boolean }>;

export function fixtureOwners(instance: string, lights: NonNullable<RegionalArchetype['lights']>) {
  const claimed: FixtureOwners = new Map();
  for (const light of lights) {
    const id = lightOwnerId(instance, light.id);
    for (const member of light.members)
      claimed.set(member.target, { id, room: light.room, off: false });
  }
  return claimed;
}

export function regionalGridOrigin(design: RegionalArchetype, p: RegionalPlacement): FragmentPoint {
  let [x, y, z] = design.interior!.origin;
  for (let i = 0; i < p.turn; i++) [x, z] = [z, -x];
  return [x + p.x, y + p.y / 2, z + p.z];
}
export function regionalFragmentView(
  design: RegionalArchetype,
  p: RegionalPlacement,
  eye: FragmentPoint,
  meters: number,
  sees: (min: FragmentPoint, max: FragmentPoint, part: RegionalFragment) => boolean,
  inside = true,
  ahead?: FragmentPoint,
) {
  if (design.batch) return [];
  const list = design.fragments!;
  const [ox, oy, oz] = regionalGridOrigin(design, p);
  const world = ([x, y, z]: FragmentPoint): FragmentPoint => {
    for (let i = 0; i < p.turn; i++) [x, z] = [z, -x];
    return [x + ox, y + oy, z + oz];
  };
  const extent = (f: RegionalFragment) => {
    const a = world(f.min),
      b = world(f.max);
    const min: FragmentPoint = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
    const max: FragmentPoint = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
    const distance = (at: FragmentPoint) =>
      Math.hypot(...at.map((v, i) => Math.max(0, min[i]! - v, v - max[i]!)));
    return {
      min,
      max,
      near:
        Math.min(distance(eye), ahead ? distance(ahead) : Infinity) * meters <=
        REGIONAL_INTERIOR_LOAD_METERS,
    };
  };
  if (!extent(list.distant[0]!).near) return [];
  const selected: RegionalFragment[] = [];
  for (const rows of inside ? [list.exterior, list.interior] : [list.exterior]) {
    for (const f of rows) {
      const { min, max, near } = extent(f);
      if (rows === list.interior && !near) continue;
      if (sees(min, max, f)) selected.push(f);
    }
  }
  return selected;
}

function regionalEntryFragments(
  sections: Iterable<ReadonlyMap<string, Bytes>>,
  archetypes: ReadonlyMap<number, RegionalArchetype>,
  inside: ReadonlySet<number>,
  eye: FragmentPoint,
  meters: number,
) {
  const selected = new Map<number, Set<RegionalFragment>>();

  for (const parts of sections) {
    const bytes = parts.get('placements');
    if (!bytes) continue;
    for (const p of JSON.parse(decode(bytes)) as RegionalPlacement[]) {
      checkRegionalSupport(p.support);
      const design = archetypes.get(p.archetype)!;
      if (!design.fragments) continue;
      const needed = selected.get(p.archetype) ?? new Set(design.fragments.distant);
      const nearby = regionalFragmentView(
        design,
        p,
        eye,
        meters,
        (min, max) => min.every((v, i) => v < eye[i]! + 16 && max[i]! > eye[i]! - 16),
        inside.has(p.archetype),
      );
      for (const f of nearby) needed.add(f);
      selected.set(p.archetype, needed);
    }
  }
  return selected;
}
const ringReader =
  (
    pages: readonly RegionalIndexPage[],
    read: (p: RegionalIndexPage) => Promise<Bytes>,
    files: PublishedFiles,
    signal?: AbortSignal,
  ) =>
  async (
    position?: Parameters<typeof spawnRing>[0]['position'],
    options: {
      readonly dependencies?: Parameters<typeof spawnRing>[0]['dependencies'];
      /** Placed structures whose interior must be available at spawn. */
      readonly inside?: ReadonlySet<number>;
    } = {},
  ) => {
    const metadata = readRegionalHeader(
      decode(await read(pages[0]!)) + ',"roots":[],"archetypes":[],"flights":[]}',
    );
    const scene = await files.file(metadata.scene, signal);
    const keys = new Set(
      spawnRing({
        ...metadata,
        dependencies: options.dependencies,
        position: position ?? JSON.parse(decode(scene)).start.position,
      }),
    );
    const intersects = ({ leaves }: RegionalIndexPage) =>
      leaves &&
      [...keys].some((key) => {
        const [, x, z] = key.split('/').map(Number);
        return x! >= leaves[0] && z! >= leaves[1] && x! <= leaves[2] && z! <= leaves[3];
      });
    const tiles = await readLeaves(pages, read, keys, intersects);
    const { owners, sections } = await readRingSections(tiles, files, metadata, signal);
    const catalog = catalogReader(pages, read, intersects);
    const flights = [...(await catalog('flights')).values()].filter(({ home, radius, reach }) =>
      [...tiles.values()].some(({ x, z }) => {
        const side = metadata.tileBlocks;
        const dx = Math.max(0, x * side - home.x, home.x - (x + 1) * side);
        const dz = Math.max(0, z * side - home.z, home.z - (z + 1) * side);
        return Math.hypot(dx, dz) <= radius + reach;
      }),
    );
    for (const flock of flights) owners.add(flock.archetype);
    const archetypes = await catalog('archetypes', owners);
    const inside = options.inside ?? new Set<number>();
    const furniture = await installedArchetypes(archetypes, inside, () => catalog('archetypes'));
    const surfaces = [...archetypes.values()].flatMap((a) => a.batch?.surfaces ?? []);
    const props = await catalog('propPages', new Set(surfaces.map((s) => s.page)));
    const selected = regionalEntryFragments(
      sections.values(),
      archetypes,
      inside,
      position ?? JSON.parse(decode(scene)).start.position,
      metadata.blockMeters,
    );
    const refs = regionalDependencyFiles(
      metadata.arrays,
      tiles.values(),
      archetypes,
      props,
      new Map([...selected].map(([key, rows]) => [key, [...rows]])),
      furniture.values(),
    );
    return {
      metadata,
      scene,
      tiles,
      sections,
      archetypes,
      furniture,
      flights,
      props,
      refs,
    };
  };

/** Terrain drawing and exact collision use the same checked placement range. */
export async function regionalPlacements(
  source: RegionalSource,
  tile: RegionalTileRecord,
  signal: AbortSignal,
): Promise<RegionalPlacement[]> {
  const section = tile.sections.placements;
  if (!section && !tile.placements) return [];
  if (!section) throw new Error('Missing placement range');
  const rows = await source.residency.acquire(
    'placements/' + section.sha256,
    section.length * 4,
    signal,
    async (scope) => {
      const bytes = (await source.sections(tile, ['placements'], scope)).get('placements');
      if (!bytes) throw new Error('Missing placement range');
      const { rows } = await source.residency.decoder.list({ bytes: bytes.slice() }, scope);
      for (const p of rows) checkRegionalSupport((p as RegionalPlacement).support);
      return rows as RegionalPlacement[];
    },
  );
  if (rows.length !== tile.placements) throw new Error('Incomplete placement range');
  return rows;
}

async function installedArchetypes(
  archetypes: ReadonlyMap<number, RegionalArchetype>,
  inside: ReadonlySet<number>,
  all: () => Promise<ReadonlyMap<number, RegionalArchetype>>,
) {
  const names = new Set<string>();
  for (const owner of inside) {
    const design = archetypes.get(owner);
    if (!design?.interior) failSource('missing spawn interior');
    for (const name of design?.voxels?.blocks ?? []) names.add(name);
  }
  const furniture = new Map<number, RegionalArchetype>();
  if (names.size) {
    for (const [i, kind] of await all()) if (names.has(kind.id)) furniture.set(i, kind);
    if (furniture.size !== names.size) failSource('missing block archetype');
  }
  return furniture;
}

interface RegionalPack extends GameAssetsWire {
  readonly baseUrl?: string;
  readonly assets: readonly (GameAssetWire & {
    readonly model?: string;
    readonly block?: ModelBlock;
    readonly states?: ModelStates;
  })[];
}
export async function regionalPack(
  source: RegionalSource,
  url: string,
  signal: AbortSignal,
): Promise<RegionalPack | undefined> {
  const files = source.index.header.archetypes.flatMap((a) => a.files);
  const manifests = files.filter((f) => f.role === 'game-assets/manifest.json');
  const ref = manifests[0];
  if (!ref) return;
  if (manifests.length !== 1 || ref.path !== ref.role)
    throw new Error('Ambiguous regional game manifest');
  const bytes = await source.file(ref, signal);
  const pack = readGameAssetsManifest(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
  const records = new Map(files.map((f) => [f.path, f]));
  for (const asset of pack.assets)
    for (const file of asset.files) {
      const local = records.get('game-assets/' + file.path);
      if (!local || local.bytes !== file.byteLength || local.sha256 !== 'sha256:' + file.sha256)
        throw new Error('Invalid regional game file ' + file.path);
    }
  return {
    ...pack,
    baseUrl: resolveRelUrl('generations/' + source.generation + '/' + ref.path, url),
  };
}

/** Validate the complete GLB envelope, decoding only its JSON metadata. */
function readRegionalGlbMetadata(bytes: Bytes, label: string) {
  const invalid = (reason: string) => failSource(`Invalid GLB ${label}: ${reason}`);
  if (bytes.length < 20 || bytes.length > 64 * 1024 * 1024) return invalid('input size');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const word = (at: number) => view.getUint32(at, true);
  if (word(0) !== 0x46546c67 || word(4) !== 2 || word(8) !== bytes.length) return invalid('header');
  const length = word(12);
  const end = 20 + length;
  if (word(16) !== 0x4e4f534a || length % 4 || length > 32 * 1024 * 1024 || end > bytes.length)
    return invalid('JSON chunk');
  if (end !== bytes.length) {
    if (end + 8 > bytes.length || word(end + 4) !== 0x004e4942) return invalid('BIN header');
    const size = word(end);
    if (size % 4 || end + 8 + size !== bytes.length) return invalid('BIN extent');
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const doc = JSON.parse(decoder.decode(bytes.subarray(20, end)));
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) return doc;
  } catch {
    return invalid('JSON encoding or syntax');
  }
  return invalid('JSON root');
}

/** The blocks of a world: those of its packs and the variants its index defines. */
export function installedBlocks<
  Block extends { name: string; states?: ModelStates; block: ModelBlock },
>(archetypes: readonly RegionalArchetype[], blocks: readonly Block[]): Block[] {
  const variants = archetypes.flatMap(({ id, proxy }) => {
    if (!proxy) return [];
    const base = blocks.find((b) => b.name === proxy.block) ?? failSource('variant of no block');
    const poses = base.states?.poses.length ?? 1;
    const boxes = Array.from({ length: poses }, () => proxy.boxes).flat();
    return [{ ...base, name: id, block: { ...base.block, boxes } }];
  });
  return [...blocks, ...variants];
}
export async function regionalBlocksFromPack(
  pack: RegionalPack | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal,
) {
  const blocks = [];
  for (const { id, model, states, block, files } of pack?.assets ?? []) {
    if (!block) continue;
    const url = resolveRelUrl(model!, pack?.baseUrl);
    if (states?.parts.length === 0) {
      const file = files.find((f) => f.path === model)!;
      const res = await fetchFn(url, { signal });
      if (!res.ok) throw new Error('Missing block model ' + id);
      const bytes = await verifiedRegionalFile(
        new Uint8Array(await res.arrayBuffer()),
        'sha256:' + file.sha256,
        url,
      );
      if (bytes.length !== file.byteLength) throw new Error('Invalid block model length ' + id);
      const doc = readRegionalGlbMetadata(bytes, id);
      if (!validSwitchBinding(states, doc.extras?.ashfox?.hooks?.anchors))
        throw new Error('Invalid switch binding ' + id);
    }
    blocks.push({ name: id, model: url, states, block });
  }
  return blocks;
}
