/**
 * What a published generation holds, read from its files: its extent for a camera, and the counts
 * and sizes that `inspect`, the development viewer and an SDK export show.
 */
import {
  REGIONAL_INDEX_FILE,
  joinRegionalFile,
  readRegionalIndex,
  regionalTileKey,
  type RegionalPlacement,
  type RegionalPointer,
} from '../../../library/sdk/spec/regionalIndex';

export interface RegionalFacts {
  readonly generation: string;
  /** Metres. */
  readonly extent: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  /** Finest level first. */
  readonly levels: readonly {
    readonly level: number;
    readonly tiles: number;
    readonly bytes: number;
    readonly largestTileBytes: number;
    readonly triangles: number;
  }[];
  /** Bytes of each section of the tile packs, over all tiles. */
  readonly sectionBytes: Readonly<Record<string, number>>;
  readonly archetypes: number;
  readonly placements: number;
  /** Lamps of the placed designs. */
  readonly lamps: number;
  readonly arrays: Readonly<
    Record<string, { readonly layers: number; readonly tilePx: number; readonly bytes: number }>
  >;
}

/** `read` takes a path below the directory that holds `current.json`. */
export const regionalFacts = (read: (path: string) => Uint8Array): RegionalFacts => {
  const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const { generation, indexParts } = JSON.parse(text(read('current.json'))) as RegionalPointer;
  const under = `generations/${generation}/`;
  const index = { path: REGIONAL_INDEX_FILE, parts: indexParts };
  const lines = text(joinRegionalFile(index, (path) => read(under + path)));
  const { header, tiles } = readRegionalIndex(lines);
  const levels = Array.from({ length: header.rootLevel + 1 }, (_, level) => ({
    level,
    tiles: 0,
    bytes: 0,
    largestTileBytes: 0,
    triangles: 0,
  }));
  const sectionBytes: Record<string, number> = {};
  let placements = 0;
  let lamps = 0;
  for (const tile of tiles.values()) {
    const at = levels[tile.level]!;
    at.tiles += 1;
    at.bytes += tile.pack.bytes;
    at.largestTileBytes = Math.max(at.largestTileBytes, tile.pack.bytes);
    at.triangles += tile.triangles;
    for (const [name, { length }] of Object.entries(tile.sections)) {
      sectionBytes[name] = (sectionBytes[name] ?? 0) + length;
    }
    const placed = tile.sections.placements;
    if (!placed) continue;
    const pack = read(under + tile.pack.path);
    const section = pack.subarray(placed.offset, placed.offset + placed.length);
    const records = JSON.parse(new TextDecoder().decode(section)) as readonly RegionalPlacement[];
    placements += records.length;
    for (const { archetype } of records) lamps += header.archetypes[archetype]!.lights?.length ?? 0;
  }
  const side = header.tileBlocks * header.blockMeters;
  const half = 0.5 * header.blockMeters;
  const { bounds, floorTick, rootLevel, roots } = header;
  const top = Math.max(
    floorTick + 1,
    ...roots.map(([x, z]) => tiles.get(regionalTileKey(rootLevel, x, z))!.maxTick),
  );
  return {
    generation,
    extent: {
      min: [bounds.minTx * side, floorTick * half, bounds.minTz * side],
      max: [bounds.maxTx * side, top * half, bounds.maxTz * side],
    },
    levels,
    sectionBytes,
    archetypes: header.archetypes.length,
    placements,
    lamps,
    arrays: Object.fromEntries(
      Object.entries(header.arrays).map(([name, { layers, tilePx, base, mr, normal }]) => [
        name,
        { layers: layers.length, tilePx, bytes: base.bytes + mr.bytes + normal.bytes },
      ]),
    ),
  };
};
