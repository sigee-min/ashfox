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
  RegionalEdits,
  readRegionalLine,
  checkRegionalSections,
  readRegionalCatalog,
  regionalDependencyFiles,
  readRegionalHeader,
  regionalTileKey,
  type RegionalIndexPage,
  type RegionalHeader,
  REGIONAL_INDEX_FILE,
  regionalPartPaths,
  type RegionalFileRef,
  type RegionalIndex,
  type RegionalPointer,
  type RegionalPlacement,
  type RegionalRange,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { spawnRing } from '../../spec/streaming/index';
import { RegionalResidency, regionalWait } from './regionalResidency';
import { resolveRelUrl } from './helpers';

type Bytes = Uint8Array<ArrayBuffer>;

export const activeDesigns = new WeakMap<RegionalHeader, ReadonlyMap<string, number>>();

export interface RegionalSource {
  readonly residency: RegionalResidency;
  readonly edits: (
    world: string,
    epoch: number,
    limit: number,
    signal: AbortSignal,
  ) => Promise<RegionalEdits>;
  readonly publish: (tile: RegionalTileRecord) => void;
  readonly publishCatalog: (next: ReadonlyMap<string, Bytes>, staged: RegionalHeader) => void;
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

/** What every reader of a generation has, also one that opened only its directory. */
type PublishedFiles = Omit<
  RegionalSource,
  'index' | 'edits' | 'publishCatalog' | 'publish' | 'residency'
>;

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

const requestFrom =
  (fetchFn: typeof fetch) =>
  async (
    from: string,
    signal?: AbortSignal,
    range?: Pick<Run, 'offset' | 'length'>,
    cache?: RequestCache,
  ): Promise<Bytes> => {
    const headers = range && {
      Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
    };
    signal?.throwIfAborted();
    const request = fetchFn(from, { signal, headers, cache }).then(async (response) => {
      const body = await readBody(response, from, signal);
      // A server that ignores Range answers 200 with the whole file.
      if (!range || response.status === 206) return body;
      return body.subarray(range.offset, range.offset + range.length);
    });
    return signal ? regionalWait(request, signal) : request;
  };

/** `url` is the `current.json` of the published world, `sha256` what a manifest records of it. */
const openRegionalPages = async (
  url: string,
  options: {
    readonly fetchFn: typeof fetch;
    readonly residentBytes?: number;
    readonly signal?: AbortSignal;
    readonly sha256?: string;
  },
) => {
  const { fetchFn } = options;
  const get = requestFrom(fetchFn);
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
  const listed = { path: REGIONAL_INDEX_FILE, sha256: `sha256:${generation}`, parts: indexParts };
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
        const body = await get(at(tile.pack.path), scope, run);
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
    all: async () =>
      editable(files, await all(), (signal) => whole(listed, signal), options.residentBytes),
    ring: ringReader(pages, readPage, files, options.signal),
  };
};

/** Adds the resident edits. A replaced tile answers from memory, every other from its pack. */
const editable = (
  files: PublishedFiles,
  { header, tiles: published }: RegionalIndex,
  read: (signal: AbortSignal) => Promise<Bytes>,
  limit = 128 << 20,
): RegionalSource => {
  const tiles = new Map(published);
  let edits: RegionalEdits | undefined;
  let catalog: ReadonlyMap<string, Bytes> = new Map();
  return {
    ...files,
    residency: new RegionalResidency(limit),
    index: { header, tiles },
    publishCatalog(next, staged) {
      catalog = next;
      activeDesigns.set(header, activeDesigns.get(staged)!);
      Object.assign(header, { archetypes: staged.archetypes });
    },
    file: async (ref, scope) => catalog.get(ref.path) ?? files.file(ref, scope),
    edits: async (world, epoch, limit, signal) =>
      (edits ??= await RegionalEdits.open(
        world,
        epoch,
        new TextDecoder().decode(await read(signal)),
        tiles.size,
        limit,
      )),
    publish: (tile) => {
      tiles.set(regionalTileKey(tile.level, tile.x, tile.z), tile);
    },
    sections: async (tile, names, signal) => {
      signal?.throwIfAborted();
      const changed = edits?.payload(regionalChunkKey(edits.revision.world, tile));
      return changed ? regionalSections(tile, changed, names) : files.sections(tile, names, signal);
    },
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
  for (const bytes of lines)
    for (const line of decode(bytes).trimEnd().split('\n')) {
      const record = readRegionalLine(line);
      if ('tile' in record) {
        const { level, x, z } = record.tile;
        const key = regionalTileKey(level, x, z);
        if (keys.has(key)) tiles.set(key, record.tile);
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
        (ids ? [...ids].some((i) => i >= p.first! && i < p.end!) : intersects(p)),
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
    const furnishings = new Set<number>();
    for (const owner of inside) {
      const room = archetypes.get(owner)?.interior ?? failSource('missing spawn interior');
      for (const prop of room.props) furnishings.add(prop.archetype);
    }
    const furniture = await catalog('archetypes', furnishings);
    const surfaces = [...archetypes.values()].flatMap((a) => a.batch?.surfaces ?? []);
    const props = await catalog('propPages', new Set(surfaces.map((s) => s.page)));
    const refs = regionalDependencyFiles(
      metadata.arrays,
      tiles.values(),
      archetypes,
      props,
      inside,
      furniture.values(),
    );
    return { metadata, scene, tiles, sections, archetypes, furniture, flights, props, refs };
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
      return (await source.residency.decoder.list({ bytes: bytes.slice() }, scope)).rows;
    },
  );
  if (rows.length !== tile.placements) throw new Error('Incomplete placement range');
  const active = activeDesigns.get(source.index.header);
  return active?.size
    ? rows.map((p) => (active.has(p.id) ? { ...p, archetype: active.get(p.id)! } : p))
    : rows;
}
