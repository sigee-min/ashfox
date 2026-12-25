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
import { threeAdapter } from './adapter';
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
const closingWalls = (ground: THREE.BufferGeometry, closing: RegionalTileRecord['closing']) => {
  if (REGIONAL_SIDES.every((side) => closing[side].count === 0)) return undefined;
  const index = ground.getIndex()!;
  const list = index.array as Uint16Array;
  const runs = REGIONAL_SIDES.map((side) =>
    list.slice(closing[side].first, closing[side].first + closing[side].count),
  );
  const from = closing.east.first;
  let drawn = 15;
  return (open: number): void => {
    if (open === drawn) return;
    drawn = open;
    let end = from;
    runs.forEach((run, side) => {
      if (!(open & (1 << side))) return;
      list.set(run, end);
      end += run.length;
    });
    if (end > from) index.addUpdateRange(from, end - from);
    index.needsUpdate = true;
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

/**
 * GLTFLoader wraps a view that holds several component types once for each type, and three uploads
 * every wrapper whole. Each attribute gets its own array instead, on a stride of whole words.
 */
export const separateAttributes = (geometry: THREE.BufferGeometry): void => {
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    if (!(attribute instanceof THREE.InterleavedBufferAttribute)) continue;
    const { data, itemSize, offset, normalized, count } = attribute;
    const size = data.array.BYTES_PER_ELEMENT;
    const stride = (Math.ceil((itemSize * size) / 4) * 4) / size;
    const Packed = data.array.constructor as new (length: number) => typeof data.array;
    const own = new Packed(count * stride);
    for (let at = 0; at < count; at += 1) {
      for (let c = 0; c < itemSize; c += 1) {
        own[at * stride + c] = data.array[at * data.stride + offset + c]!;
      }
    }
    const buffer = new THREE.InterleavedBuffer(own, stride);
    geometry.setAttribute(
      name,
      new THREE.InterleavedBufferAttribute(buffer, itemSize, 0, normalized),
    );
  }
};

const geometryBytes = (geometry: THREE.BufferGeometry): number => {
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

export const createRegionalTileReader = (source: RegionalSource, waterBodies: number) => {
  const materials = new Map<string, THREE.Material>();
  const bridge = threeAdapter().loader;
  const loader = bridge.createGltfLoader();
  bridge.attachMeshopt(loader);

  const parse = async (bytes: Uint8Array<ArrayBuffer>): Promise<THREE.Mesh[]> => {
    const gltf = await loader.parseAsync!(bytes.slice().buffer, '');
    gltf.scene.updateMatrixWorld(true);
    const meshes: THREE.Mesh[] = [];
    gltf.scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh) meshes.push(mesh);
    });
    return meshes;
  };

  const read = async (tile: RegionalTileRecord, signal: AbortSignal): Promise<RegionalTileData> => {
    const sections = await source.sections(tile, regionalTileSections(tile), signal);
    const meshes = await parse(sections.get('mesh')!);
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
      separateAttributes(part.geometry);
      checkWaterBodies(part, waterBodies, root.name);
      bytes += geometryBytes(part.geometry);
      root.add(part);
    }
    const height = sections.get('height')?.slice();
    const nav = sections.get('nav')?.slice();
    const sub = sections.get('sub');
    const heights = height && new Int16Array(height.buffer);
    const decoration = decoded<RegionalDecoration>(sections.get('decoration'));
    const closeSides = closingWalls(meshes[0]!.geometry, tile.closing);
    return {
      tile,
      root,
      meshes,
      ...(closeSides ? { closeSides } : {}),
      ...(heights ? { height: heights } : {}),
      ...(nav ? { nav } : {}),
      ...(sub ? { sub: decodeAshfoxSubSpans(sub) } : {}),
      placements: decoded<RegionalPlacement>(sections.get('placements')),
      plants: heights ? plantsOf(source.index.header, tile, decoration, heights) : [],
      bytes: bytes + (height?.length ?? 0) + (nav?.length ?? 0) + (sub?.length ?? 0),
    };
  };

  return { read, materials };
};
