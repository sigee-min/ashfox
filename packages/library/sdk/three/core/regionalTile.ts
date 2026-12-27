/**
 * Turns the sections of a regional tile into what a world draws and asks.
 *
 * Owner: three/core. Every tile draws with the materials of the first one; their textures are the
 * arrays of the header. Nothing the pack holds is computed again.
 */
import * as THREE from 'three';

import {
  REGIONAL_SIDES,
  type RegionalPlacement,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { regionalGeometry } from './regionalGeometry';
import { regionalPlacements, type RegionalSource } from './regionalSource';
import { decodeAshfoxSubSpans, type AshfoxSubChunkData } from './worldSubQuery';

/** Sections a tile needs to be drawn and asked; light bricks follow for the near ones. */
const TILE_SECTIONS = ['mesh', 'height', 'nav', 'sub', 'placements', 'decoration'] as const;

const regionalTileSections = (tile: RegionalTileRecord): string[] =>
  TILE_SECTIONS.filter((name) => tile.sections[name]);

export const regionalTileBytes = (tile: RegionalTileRecord): number =>
  regionalTileSections(tile).reduce((sum, name) => sum + tile.sections[name]!.length, 0);

/**
 * The ground of a finest tile ends its index list with the walls of its four sides. Answers how to
 * draw those of the open ones only, a bit per side in the order of `REGIONAL_SIDES`; all are open
 * as loaded.
 */
const closingWalls = (mesh: THREE.Mesh, closing: RegionalTileRecord['closing']) => {
  if (REGIONAL_SIDES.every((side) => closing[side].count === 0)) return undefined;
  const runs = REGIONAL_SIDES.map((side, bit) => ({ count: closing[side].count, bit }));
  const from = closing.east.first;
  let drawn = 15;
  return (open: number): void => {
    if (open === drawn) return;
    drawn = open;
    const ground = mesh.geometry;
    const index = ground.getIndex()!;
    const list = index.array;
    let end = from;
    let next = 0;
    // Rotate visible runs into canonical order. The unused suffix holds the closed
    // sides, so reopening never needs a second copy of the original indices.
    for (let bit = 0; bit < runs.length; bit++) {
      if (!(open & (1 << bit))) continue;
      const at = runs.findIndex((run) => run.bit === bit);
      const run = runs[at]!;
      if (at !== next) {
        let start = end;
        for (let i = next; i < at; i++) start += runs[i]!.count;
        list.subarray(end, start).reverse();
        list.subarray(start, start + run.count).reverse();
        list.subarray(end, start + run.count).reverse();
        runs.splice(next, 0, ...runs.splice(at, 1));
      }
      next++;
      end += run.count;
    }
    if (end > from) {
      index.addUpdateRange(from, end - from);
      index.needsUpdate = true;
    }
    ground.setDrawRange(0, end);
  };
};

export interface RegionalTileData {
  readonly tile: RegionalTileRecord;
  /** Draws the closing walls of the open sides, if the ground has any. */
  readonly closeSides?: (open: number) => void;
  /** The meshes of the tile, placed in blocks. */
  readonly root: THREE.Group;
  readonly meshes: readonly THREE.Mesh[];
  /** Half-block ticks, `z * tileBlocks + x`. */
  readonly height?: Int16Array;
  /** A bit per column, low bit first. */
  readonly nav?: Uint8Array;
  readonly sub?: AshfoxSubChunkData;
  readonly placements: readonly RegionalPlacement[];
  /** The small plants of the tile, placed like the rest; they shelter nothing. */
  readonly plants: readonly RegionalPlacement[];
  /** Bytes of the vertex and index buffers, and of the grids kept for queries. */
  readonly bytes: number;
}

export const geometryBytes = (geometry: THREE.BufferGeometry): number => {
  const arrays = new Set<ArrayBufferView>();
  for (const attribute of Object.values(geometry.attributes)) {
    arrays.add('data' in attribute ? attribute.data.array : attribute.array);
  }
  if (geometry.index) arrays.add(geometry.index.array);
  return [...arrays].reduce((sum, array) => sum + array.byteLength, 0);
};

/** Refuses water that names a body the scene does not have. */
const checkWaterBodies = (mesh: THREE.Mesh, bodies: number, tile: string): void => {
  const extras = (mesh.material as THREE.Material).userData;
  if (extras.ashfoxArray === 'terrain') return;
  const geometry = mesh.geometry;
  const count = geometry.getAttribute('position')?.count;
  const fail = () => new Error('Regional ' + tile + ': incomplete water attributes');
  if (
    !extras.ashfoxWater ||
    !count ||
    geometry.getAttribute('normal')?.count !== count ||
    geometry.getAttribute('uv')?.count !== count ||
    !geometry.index ||
    !geometry.index.count ||
    geometry.index.count % 3
  )
    throw fail();
  const read = (name: string, size: number) => {
    const attr = geometry.getAttribute(name);
    if (
      !attr ||
      attr.count !== count ||
      attr.itemSize !== size ||
      !(attr.array instanceof Float32Array) ||
      attr.normalized
    )
      throw fail();
    return attr;
  };
  const index = read('uv1', 2),
    depth = read('_water_depth', 1),
    cascade = read('_water_cascade', 3);
  for (let i = 0; i < count; i++) {
    const raw = index.getY(i) * 255,
      body = Math.round(raw);
    if (!Number.isFinite(raw) || raw < 0 || Math.abs(body - raw) > 0.0001 || body >= bodies)
      throw new Error(`Regional ${tile}: water body ${body}, the scene has ${bodies}.`);
    const packed = depth.getX(i);
    if (
      !Number.isFinite(packed) ||
      packed < 0 ||
      ![index.getX(i), cascade.getX(i), cascade.getY(i), cascade.getZ(i)].every(
        (v) => v >= 0 && v <= 1,
      )
    )
      throw fail();
  }
  let first = 0;
  for (let i = 0; i < geometry.index.count; i++) {
    const vertex = geometry.index.getX(i);
    if (!Number.isInteger(vertex) || vertex < 0 || vertex >= count) throw fail();
    const slot = index.getY(vertex);
    if (i % 3 === 0) first = slot;
    else if (slot !== first) throw fail();
  }
};

function placements(old: readonly RegionalPlacement[] | undefined, values: RegionalPlacement[]) {
  if (!old) return values;
  const known = new Map(old.map((p) => [p.id, p]));
  const next = values.map((p) => {
    const before = known.get(p.id);
    return before && JSON.stringify(before) === JSON.stringify(p) ? before : p;
  });
  return old.length === next.length && next.every((p, i) => p === old[i]) ? old : next;
}

async function contents(
  source: RegionalSource,
  signal: AbortSignal,
  tile: RegionalTileRecord,
  sections: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  {
    root,
    meshes,
    closeSides,
    bytes,
  }: Pick<RegionalTileData, 'root' | 'meshes' | 'closeSides' | 'bytes'>,
  old: RegionalTileData | undefined,
  owned?: RegionalPlacement[],
): Promise<RegionalTileData> {
  const height = sections.get('height')?.slice();
  const nav = sections.get('nav')?.slice();
  const sub = sections.get('sub');
  const grid = height && {
    x: tile.x,
    z: tile.z,
    side: source.index.header.tileBlocks,
    height: new Int16Array(height.buffer),
  };
  const decoration = sections.get('decoration');
  const layer =
    grid && decoration
      ? await source.residency.decoder.list({ bytes: decoration.slice(), grid }, signal)
      : { rows: [], height: grid?.height };
  const heights = layer.height;
  const list = sections.get('placements');
  const values =
    owned ??
    (list ? (await source.residency.decoder.list({ bytes: list.slice() }, signal)).rows : []);
  return {
    tile,
    root,
    meshes,
    ...(closeSides ? { closeSides } : {}),
    ...(heights ? { height: heights } : {}),
    ...(nav ? { nav } : {}),
    ...(sub ? { sub: decodeAshfoxSubSpans(sub) } : {}),
    placements: placements(old?.placements, values),
    plants: placements(old?.plants, layer.rows),
    bytes: bytes + (heights?.length ?? 0) + (nav?.length ?? 0) + (sub?.length ?? 0),
  };
}

export const createRegionalTileReader = (source: RegionalSource, waterBodies: number) => {
  const materials = new Map<string, THREE.Material>();
  const loader = regionalGeometry(source.index.header.arrays);

  const read = async (tile: RegionalTileRecord, signal: AbortSignal): Promise<RegionalTileData> => {
    const [sections, owned] = await Promise.all([
      source.sections(
        tile,
        regionalTileSections(tile).filter((name) => name !== 'placements'),
        signal,
      ),
      regionalPlacements(source, tile, signal),
    ]);
    return decode(tile, sections, signal, undefined, owned);
  };

  const geometry = async (
    tile: RegionalTileRecord,
    sections: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
    signal: AbortSignal,
  ) => {
    const { meshes } = await loader.read(sections.get('mesh')!, signal);
    signal.throwIfAborted();
    const root = new THREE.Group();
    root.name = `tile_${tile.level}_${tile.x}_${tile.z}`;
    let bytes = 0;
    for (const part of meshes) checkWaterBodies(part, waterBodies, root.name);
    for (const part of meshes) {
      part.matrix.copy(part.matrixWorld);
      part.matrixAutoUpdate = false;
      const material = part.material as THREE.Material;
      // The loader hands out per-file copies of a material; every tile draws with the first one.
      if (!materials.has(material.name)) materials.set(material.name, material);
      part.material = materials.get(material.name)!;

      bytes += geometryBytes(part.geometry);
      root.add(part);
    }
    return {
      root,
      meshes,
      closeSides: closingWalls(meshes[0]!, tile.closing),
      bytes,
    };
  };
  const decode = async (
    tile: RegionalTileRecord,
    sections: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
    signal: AbortSignal,
    old?: RegionalTileData,
    owned?: RegionalPlacement[],
  ): Promise<RegionalTileData> => {
    if (old && !sections.size && owned)
      return { ...old, tile, placements: placements(old.placements, owned) };
    const same = (name: string) => old?.tile.sections[name]?.sha256 === tile.sections[name]?.sha256;
    const shared =
      old && same('mesh') && JSON.stringify(old.tile.closing) === JSON.stringify(tile.closing);
    const { root, meshes, closeSides, bytes } = shared
      ? { ...old, bytes: old.meshes.reduce((sum, m) => sum + geometryBytes(m.geometry), 0) }
      : await geometry(tile, sections, signal);
    return contents(
      source,
      signal,
      tile,
      sections,
      { root, meshes, closeSides, bytes },
      old,
      owned,
    );
  };

  return { read, decode, materials, dispose: loader.dispose };
};
