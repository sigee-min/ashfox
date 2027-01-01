/**
 * Turns the sections of a regional tile into what a world draws and asks.
 *
 * Owner: three/core. Every tile draws with the materials of the first one; their textures are the
 * arrays of the header. Nothing the pack holds is computed again.
 */
import * as THREE from 'three';

import {
  type RegionalSpot,
  type RegionalPlacement,
  type RegionalTileRecord,
  regionalTileKey,
} from '../../spec/regionalIndex';
import { requireSimulationModule } from '../../spec/simulation';
import { loadPoseModule } from './actorPose';
import { voxelInput } from '../../spec/voxelRecords';
import type { VoxelRuntime } from './voxel/runtime';
import { matNonTexKey } from './worldFlora';
import { regionalGeometry } from './regionalGeometry';
import { regionalPlacements, type RegionalSource } from './regionalSource';
import { decodeAshfoxSubSpans, type AshfoxSubChunkData } from './worldSubQuery';

/** Sections a tile needs to be drawn and asked; light bricks follow for the near ones. */
const TILE_SECTIONS = ['mesh', 'height', 'nav', 'sub', 'placements', 'decoration'] as const;

const regionalTileSections = (tile: RegionalTileRecord): string[] =>
  TILE_SECTIONS.filter((name) => tile.sections[name]);

export const regionalTileBytes = (tile: RegionalTileRecord): number =>
  regionalTileSections(tile).reduce((sum, name) => sum + tile.sections[name]!.length, 0);

export interface RegionalTileData {
  readonly tile: RegionalTileRecord;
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
  readonly plants: readonly RegionalSpot[];
  /**
   * Where the plants of each finest child stand while this tile shows their ground, by
   * `z * 2 + x`. A child with nothing to move has none.
   */
  readonly feet?: readonly (Uint32Array | undefined)[];
  /** Bytes of the vertex and index buffers, and of the grids kept for queries. */
  readonly bytes: number;
}

const geometryBytes = (geometry: THREE.BufferGeometry): number => {
  const arrays = new Set<ArrayBufferView>();
  for (const attribute of Object.values(geometry.attributes)) {
    arrays.add('data' in attribute ? attribute.data.array : attribute.array);
  }
  if (geometry.index) arrays.add(geometry.index.array);
  return [...arrays].reduce((sum, array) => sum + array.byteLength, 0);
};

/** Voxels replace the ground and its closing walls. Only the deck remains a mesh. */
const regionalDeck = (geometry: THREE.BufferGeometry, tile: RegionalTileRecord) => {
  const end = tile.closing.east.first;
  const vertices = new Map<number, number>();
  const indices: number[] = [];
  const index = geometry.index;
  if (!index || end > index.count) throw new Error('Invalid regional deck range');
  for (let i = end - tile.deckIndices; i < end; i++) {
    const vertex = index.getX(i);
    if (vertex >= geometry.attributes.position!.count)
      throw new Error('Invalid regional deck vertex');
    if (!vertices.has(vertex)) vertices.set(vertex, vertices.size);
    indices.push(vertices.get(vertex)!);
  }
  const deck = new THREE.BufferGeometry().setIndex(indices);
  for (const [name, source] of Object.entries(geometry.attributes)) {
    const { array, itemSize, normalized } = source;
    const compact = new THREE.BufferAttribute(
      array.slice(0, vertices.size * itemSize),
      itemSize,
      normalized,
    );
    if ('data' in source) throw new Error('Expected packed regional deck attributes');
    compact.gpuType = source.gpuType;
    for (const [vertex, at] of vertices) compact.copyAt(at, source, vertex);
    deck.setAttribute(name, compact);
  }
  return deck;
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

async function contents(
  source: RegionalSource,
  signal: AbortSignal,
  tile: RegionalTileRecord,
  sections: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  { root, meshes, bytes }: Pick<RegionalTileData, 'root' | 'meshes' | 'bytes'>,
  owned: RegionalPlacement[],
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
  return {
    tile,
    root,
    meshes,
    ...(heights ? { height: heights } : {}),
    ...(nav ? { nav } : {}),
    ...(sub ? { sub: decodeAshfoxSubSpans(sub) } : {}),
    placements: owned,
    plants: layer.rows,
    bytes: bytes + (heights?.byteLength ?? 0) + (nav?.byteLength ?? 0) + (sub?.byteLength ?? 0),
  };
}

/** Corners of the triangles of `meshes`, as columns from the tile's corner and ticks. */
function shownTriangles(
  meshes: readonly THREE.Mesh[],
  corner: readonly [number, number],
  meters: number,
) {
  const out: number[] = [];
  const point = new THREE.Vector3();
  for (const mesh of meshes) {
    const { geometry } = mesh;
    const position = geometry.getAttribute('position');
    for (let i = 0; i < geometry.index!.count; i++) {
      point.fromBufferAttribute(position, geometry.index!.getX(i)).applyMatrix4(mesh.matrix);
      out.push(
        Math.round(point.x / meters) - corner[0],
        Math.round((2 * point.y) / meters),
        Math.round(point.z / meters) - corner[1],
      );
    }
  }
  return out;
}

/** The shared voxel core settles where plants stand on the ground of a level-one tile. */
async function shownFeet(
  source: RegionalSource,
  tile: RegionalTileRecord,
  meshes: readonly THREE.Mesh[],
  signal: AbortSignal,
) {
  const { tileBlocks: side, blockMeters } = source.index.header;
  // Plants are gone before a coarser level than the first shows their ground.
  const children = [0, 1, 2, 3].map((i) =>
    tile.level === 1
      ? source.index.tiles.get(regionalTileKey(0, 2 * tile.x + (i & 1), 2 * tile.z + (i >> 1)))
      : undefined,
  );
  if (!children.some((child) => child?.voxels)) return undefined;
  const heights = await Promise.all(
    children.map(async (child) =>
      child?.voxels ? (await source.sections(child, ['height'], signal)).get('height') : undefined,
    ),
  );
  await loadPoseModule();
  const abi = new WebAssembly.Instance(requireSimulationModule()).exports as WebAssembly.Exports &
    VoxelRuntime['abi'];
  const corner = [2 * tile.x * side, 2 * tile.z * side] as const;
  const water = (mesh: THREE.Mesh) =>
    (mesh.material as THREE.Material).userData.ashfoxArray !== 'terrain';
  const ground = shownTriangles(
    meshes.filter((m) => !water(m)),
    corner,
    blockMeters,
  );
  const words = new Int32Array([
    ...ground,
    ...shownTriangles(meshes.filter(water), corner, blockMeters),
  ]);
  return heights.map((height, i) => {
    if (!height) return undefined;
    const input = new Uint8Array(height.byteLength + words.byteLength);
    input.set(height);
    input.set(new Uint8Array(words.buffer), height.byteLength);
    const at = voxelInput(abi, input).feet(
      side,
      (i & 1) * side,
      (i >> 1) * side,
      ground.length / 9,
    );
    if (at < 0) throw new Error('Voxel feet refused (' + at + ')');
    return at ? new Uint32Array(abi.memory.buffer, at, side * side).slice() : undefined;
  });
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
    const built = await geometry(tile, sections, signal);
    const feet = await shownFeet(source, tile, built.meshes, signal);
    const data = await contents(source, signal, tile, sections, built, owned);
    if (!feet) return data;
    const held = feet.reduce((sum, table) => sum + (table?.byteLength ?? 0), 0);
    return { ...data, feet, bytes: data.bytes + held };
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
      // Share the first material with identical surface inputs across tile files.
      const key = matNonTexKey(material, false);
      if (!materials.has(key)) materials.set(key, material);
      part.material = materials.get(key)!;
      if (tile.voxels && material.userData.ashfoxArray === 'terrain')
        part.geometry = regionalDeck(part.geometry, tile);

      bytes += geometryBytes(part.geometry);
      root.add(part);
    }
    return { root, meshes, bytes };
  };
  return { loader, read, materials, dispose: loader.dispose };
};
