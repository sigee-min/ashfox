/**
 * Turns the sections of a regional tile into what a world draws and asks.
 *
 * Owner: three/core. Every tile draws with the materials of the first one; their textures are the
 * arrays of the header. Nothing the pack holds is computed again.
 */
import * as THREE from 'three';

import {
  REGIONAL_SIDES,
  type RegionalDecoration,
  type RegionalHeader,
  type RegionalPlacement,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { regionalGeometry } from './regionalGeometry';
import type { RegionalSource } from './regionalSource';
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

/** Each cell of a decoration stands in the middle of its column, on the ground of it. */
const plantsOf = (
  { tileBlocks }: Pick<RegionalHeader, 'tileBlocks'>,
  { x, z }: RegionalTileRecord,
  kinds: readonly RegionalDecoration[],
  height: Int16Array,
): RegionalPlacement[] =>
  kinds.flatMap(({ archetype, cells, turns }) =>
    cells.map((cell, at) => ({
      id: `${x}/${z}/${cell}`,
      archetype,
      x: x * tileBlocks + (cell % tileBlocks) + 0.5,
      y: height[cell]!,
      z: z * tileBlocks + Math.floor(cell / tileBlocks) + 0.5,
      turn: turns[at] as RegionalPlacement['turn'],
    })),
  );

const decoded = <T>(bytes: Uint8Array | undefined): T[] =>
  bytes ? JSON.parse(new TextDecoder().decode(bytes)) : [];

/** Refuses water that names a body the scene does not have. */
const checkWaterBodies = (mesh: THREE.Mesh, bodies: number, tile: string): void => {
  if ((mesh.material as THREE.Material).name !== 'world_water') return;
  const index = mesh.geometry.getAttribute('uv1');
  for (let vertex = 0; vertex < index.count; vertex += 1) {
    const body = Math.floor(index.getY(vertex) * 255 + 0.5);
    if (body >= bodies) {
      throw new Error(`Regional ${tile}: water body ${body}, the scene has ${bodies}.`);
    }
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

function contents(
  header: RegionalHeader,
  tile: RegionalTileRecord,
  sections: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  {
    root,
    meshes,
    closeSides,
    bytes,
  }: Pick<RegionalTileData, 'root' | 'meshes' | 'closeSides' | 'bytes'>,
  old: RegionalTileData | undefined,
  same: (name: string) => boolean,
): RegionalTileData {
  const height = sections.get('height')?.slice();
  const nav = sections.get('nav')?.slice();
  const sub = sections.get('sub');
  const heights = height && new Int16Array(height.buffer);
  const decoration = decoded<RegionalDecoration>(sections.get('decoration'));

  return {
    tile,
    root,
    meshes,
    ...(closeSides ? { closeSides } : {}),
    ...(heights ? { height: heights } : {}),
    ...(nav ? { nav } : {}),
    ...(sub ? { sub: decodeAshfoxSubSpans(sub) } : {}),
    placements:
      old && same('placements')
        ? old.placements
        : placements(old?.placements, decoded<RegionalPlacement>(sections.get('placements'))),
    plants:
      old &&
      same('decoration') &&
      decoration.every(({ cells }) => cells.every((cell) => old.height?.[cell] === heights?.[cell]))
        ? old.plants
        : placements(old?.plants, heights ? plantsOf(header, tile, decoration, heights) : []),
    bytes: bytes + (height?.length ?? 0) + (nav?.length ?? 0) + (sub?.length ?? 0),
  };
}

export const createRegionalTileReader = (source: RegionalSource, waterBodies: number) => {
  const materials = new Map<string, THREE.Material>();
  const loader = regionalGeometry(source.index.header.arrays);

  const read = async (tile: RegionalTileRecord, signal: AbortSignal): Promise<RegionalTileData> => {
    const sections = await source.sections(tile, regionalTileSections(tile), signal);
    return decode(tile, sections, signal);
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
    for (const part of meshes) {
      part.matrix.copy(part.matrixWorld);
      part.matrixAutoUpdate = false;
      const material = part.material as THREE.Material;
      // The loader hands out per-file copies of a material; every tile draws with the first one.
      if (!materials.has(material.name)) materials.set(material.name, material);
      part.material = materials.get(material.name)!;
      checkWaterBodies(part, waterBodies, root.name);
      bytes += geometryBytes(part.geometry);
      root.add(part);
    }
    return { root, meshes, closeSides: closingWalls(meshes[0]!, tile.closing), bytes };
  };
  const decode = async (
    tile: RegionalTileRecord,
    sections: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
    signal: AbortSignal,
    old?: RegionalTileData,
  ): Promise<RegionalTileData> => {
    const same = (name: string) => old?.tile.sections[name]?.sha256 === tile.sections[name]?.sha256;
    const shared =
      old && same('mesh') && JSON.stringify(old.tile.closing) === JSON.stringify(tile.closing);
    const { root, meshes, closeSides, bytes } = shared
      ? { ...old, bytes: old.meshes.reduce((sum, m) => sum + geometryBytes(m.geometry), 0) }
      : await geometry(tile, sections, signal);
    return contents(
      source.index.header,
      tile,
      sections,
      { root, meshes, closeSides, bytes },
      old,
      same,
    );
  };

  return { read, decode, materials, dispose: loader.dispose };
};
