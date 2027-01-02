/**
 * The hard limits of a finished world (#3720): what a tile may draw, weigh and hold. A generation
 * that passes one of them by is refused with `quality.gate` and never named.
 */
import { openSync, closeSync, readSync } from 'node:fs';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import { parseGlbContainer } from '@ashfox/engine-core/exports/atlas';
import {
  checkRegionalGround,
  regionalModelDraws,
  structureLayers,
  waitForMeshoptEncoder,
} from '@ashfox/engine-core/exports/regional';
import {
  checkRegionalGeometry,
  checkRegionalSupport,
  validSurfaceBindings,
} from '../../../../library/sdk/spec/regionalIndex';
import type {
  RegionalDecoration,
  RegionalHeader,
  RegionalMaterialExtras,
  RegionalPlacement,
  RegionalTileRecord,
} from '../../../../library/sdk/spec/regionalIndex';
import {
  readSpatial,
  spatialFeatures,
  spatialPlacement,
} from '../../../../library/sdk/spec/spatial';
import { voxelGate, type voxelInputOf } from './voxels';
import { BuildFailure } from '../contract';

/** Draws of a finest tile without its buildings and residents. */
const MAX_TILE_DRAWS = 16;
const MAX_TERRAIN_VERTICES = 262144;
/** A GLB of this size or more is meshopt-compressed. */
const MESHOPT_BYTES = 2048;
const FLOAT32 = 5126;
/**
 * Streams that hold no float32: in every GLB, and in a tile mesh and a model that samples the
 * shared arrays, as buildings do, their texture coordinates too.
 */
const MODEL_STREAMS = ['POSITION', 'NORMAL', 'TANGENT'];
const TILE_STREAMS = [...MODEL_STREAMS, 'TEXCOORD_0'];
/** A column this far from the mean of its neighbours is a spike: 45 m, or 12 columns. */
const SPIKE_METERS = 45;
const SPIKE_COLUMNS = 12;

interface Glb {
  readonly accessors?: readonly { readonly componentType: number; readonly count: number }[];
  readonly extensionsUsed?: readonly string[];
  readonly materials?: readonly {
    readonly alphaMode?: string;
    readonly extras?: RegionalMaterialExtras;
  }[];
  readonly meshes?: readonly {
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly material?: number;
    }[];
  }[];
}

/** World rectangles of structure surfaces carrying feet at grade, in blocks and half-block ticks. */
export type Built = readonly [x: number, z: number, u: number, w: number, top: number];

function buildingFloors(header: RegionalHeader, read: (path: string) => Uint8Array) {
  const bodies = header.archetypes.map(({ files }) =>
    readSpatial(
      read(
        files.find((f) => f.role === 'spatial.json')?.path ?? refuseWorld('missing spatial file'),
      ),
    ),
  );
  const { blockMeters } = header;
  return (p: RegionalPlacement): Built[] => {
    const instance =
      spatialPlacement(p, header.archetypes, (i) => bodies[i], blockMeters)?.[0] ??
      refuseWorld(p.id + ' lacks its collision body');
    const floors: Built[] = [];
    for (const { layer, points } of spatialFeatures(instance, blockMeters)) {
      if (layer !== 'structure') continue;
      const top = Math.round((2 * Math.max(...points.map((q) => q[1]))) / blockMeters);
      if (top < p.y || top > p.y + 2) continue;
      const xs = points.map((q) => q[0] / blockMeters),
        zs = points.map((q) => q[2] / blockMeters);
      floors.push([Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs), top]);
    }
    return floors;
  };
}

const refuseWorld = (message: string): never => {
  throw new BuildFailure('quality.gate', `World gate: ${message}`, 3);
};

/** A GLB whose vertex streams hold the rules, and its primitives. */
const readGlb = (name: string, bytes: Uint8Array, tileMesh = false) => {
  const { gltf } = parseGlbContainer<Glb>(bytes) ?? refuseWorld(`${name} is no GLB`);
  for (const { extras, alphaMode } of gltf.materials ?? []) {
    if (extras && !validSurfaceBindings(extras, alphaMode)) {
      refuseWorld(`${name} has conflicting material capabilities`);
    }
  }
  const primitives = (gltf.meshes ?? []).flatMap((mesh) => mesh.primitives);
  if (primitives.length > 0) {
    const used = gltf.extensionsUsed ?? [];
    if (!used.includes('KHR_mesh_quantization')) refuseWorld(`${name} is not quantized`);
    if (bytes.length >= MESHOPT_BYTES && !used.includes('EXT_meshopt_compression')) {
      refuseWorld(`${name} is not meshopt-compressed`);
    }
    const sampled = gltf.materials?.some(({ extras }) => extras?.ashfoxArray !== undefined);
    const streams = tileMesh || sampled ? TILE_STREAMS : MODEL_STREAMS;
    const float = primitives.some(({ attributes }) =>
      streams.some(
        (key) =>
          attributes[key] !== undefined &&
          gltf.accessors![attributes[key]!]!.componentType === FLOAT32,
      ),
    );
    if (float) refuseWorld(`${name} has a float32 vertex stream`);
  }
  return { gltf, primitives };
};

/** At most one ground and one water draw; returns how many there are. */
const terrainDraws = (name: string, bytes: Uint8Array): number => {
  const { gltf, primitives } = readGlb(name, bytes, true);
  const water = primitives.filter((p) => gltf.materials?.[p.material!]?.extras?.ashfoxWater);
  if (water.length > 1 || primitives.length - water.length > 1) {
    refuseWorld(`${name} draws more than one ground and one water`);
  }
  const large = primitives.some(
    (p) => gltf.accessors![p.attributes.POSITION!]!.count > MAX_TERRAIN_VERTICES,
  );
  if (large) refuseWorld(`${name} holds over ${MAX_TERRAIN_VERTICES} vertices in one primitive`);
  return primitives.length;
};

const checkHeights = (name: string, section: Uint8Array, header: RegionalHeader): void => {
  const { tileBlocks: side, blockMeters } = header;
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength);
  const at = (x: number, z: number) => view.getInt16((z * side + x) * 2, true);
  // Heights are ticks of half a block.
  const limit = Math.max(SPIKE_METERS, SPIKE_COLUMNS * blockMeters) / (blockMeters / 2);
  for (let z = 0; z < side; z += 1) {
    for (let x = 0; x < side; x += 1) {
      const near = [
        ...(x > 0 ? [at(x - 1, z)] : []),
        ...(x < side - 1 ? [at(x + 1, z)] : []),
        ...(z > 0 ? [at(x, z - 1)] : []),
        ...(z < side - 1 ? [at(x, z + 1)] : []),
      ];
      const mean = near.reduce((sum, height) => sum + height, 0) / near.length;
      if (Math.abs(at(x, z) - mean) > limit) refuseWorld(`${name} has a spike at ${x},${z}`);
    }
  }
};

const modelDraws = (
  model: RegionalHeader['archetypes'][number],
  read: (path: string) => Uint8Array,
) => {
  const { files, fragments, batch, behaviour, interior } = model;
  if (batch && (behaviour || interior?.rooms.length || interior?.shell || model.voxels))
    return refuseWorld(model.id + ' cannot be batched');
  if (fragments) return fragmentDraws(model, fragments, read);
  const { path } = files.find(({ role }) => role === 'exterior.glb')!;
  const bytes = read(path);
  readGlb(path, bytes);
  try {
    const draws = regionalModelDraws(bytes, batch);
    if (draws) return draws;
  } catch {
    return refuseWorld(`${path} has invalid model geometry`);
  }
  return refuseWorld(`${path} has inconsistent prop runs`);
};
function fragmentDraws(
  model: RegionalHeader['archetypes'][number],
  fragments: NonNullable<typeof model.fragments>,
  read: (path: string) => Uint8Array,
) {
  const { batch } = model;
  const totals = { groups: new Set<string>(), relief: new Set<string>(), instances: 0, flat: 0 };
  for (const role of ['exterior', 'interior', 'distant'] as const) {
    for (const { id, file, layers } of fragments[role]) {
      const bytes = read(file.path);
      const { gltf } = readGlb(file.path, bytes);
      checkRegionalGeometry(model, role === 'interior', gltf, id);
      const used = structureLayers(bytes);
      if (used.length !== layers.length || used.some((i) => !layers.includes(i)))
        refuseWorld(id + ' invalid layer references');
      if (batch && role === 'distant') {
        const runs =
          regionalModelDraws(bytes, batch) ?? refuseWorld(id + ' has inconsistent prop runs');
        return runs;
      }
      if (role !== 'exterior') continue;
      const draws = regionalModelDraws(bytes) ?? refuseWorld(id + ' invalid geometry');
      totals.instances += draws.instances;
      totals.flat += draws.flat;
    }
  }
  return totals;
}

const propDraws = (
  parts: readonly ReturnType<typeof modelDraws>[],
  entries: readonly (RegionalPlacement | RegionalDecoration)[],
) => {
  const groups = new Set<string>();
  const split = new Set<string>();
  const seen = new Set<number>();
  let native = 0;
  let web = 0;
  for (const entry of entries) {
    const { archetype } = entry;
    const count = 'cells' in entry ? entry.cells.length : 1;
    if (!count) continue;
    const { instances, flat, groups: keys, relief } = parts[archetype]!;
    for (const key of keys) {
      if (relief.has(key) && (count > 1 || groups.has(key))) split.add(key);
      groups.add(key);
    }
    // Native gathers the cells of each decoration. WebGL gathers all placements
    // of a model across the tile but can split the relief parts by distance.
    native += instances;
    web += instances * Math.min(count, 2) - (seen.has(archetype) ? flat : 0);
    seen.add(archetype);
  }
  return groups.size + Math.max(native, web + split.size);
};

function checkTilePlacements(
  tile: RegionalTileRecord,
  placements: readonly RegionalPlacement[],
  owners: Map<string, RegionalPlacement>,
) {
  const name = tile.pack.path;
  if (!Array.isArray(placements) || placements.length !== tile.placements) {
    refuseWorld(name + ' has invalid placement count');
  }
  for (const p of placements) {
    try {
      checkRegionalSupport(p.support);
    } catch {
      refuseWorld(name + ' has invalid support for ' + p.id);
    }
    if (!tile.level) {
      if (owners.has(p.id)) refuseWorld('duplicate placement ' + p.id);
      owners.set(p.id, p);
    } else if (JSON.stringify(owners.get(p.id)) !== JSON.stringify(p)) {
      refuseWorld('inconsistent placement ' + p.id);
    }
  }
}

/** Bound color submissions even without indirect or multi draw. Shared geometry
 * bins draw once. Independent scenes can split per placement and per joint. */
export const createWorldGate = (header: RegionalHeader, read: (path: string) => Uint8Array) => {
  const checkVoxels = voxelGate(header, read);
  const parts = header.archetypes.map((model) => modelDraws(model, read));
  const floors = buildingFloors(header, read);
  /** Collect supports at the placement owner before assigning them to all touched tiles. */
  return (
    tile: RegionalTileRecord,
    pack: Uint8Array,
    voxels: ReturnType<typeof voxelInputOf> | undefined,
    owners: Map<string, RegionalPlacement>,
  ): Built[] => {
    const name = tile.pack.path;
    const cut = (section: string): Uint8Array | undefined => {
      const range = tile.sections[section];
      return range && pack.subarray(range.offset, range.offset + range.length);
    };
    const terrain = terrainDraws(name, cut('mesh')!);
    const list = <T>(section: string): readonly T[] => {
      const bytes = cut(section);
      return bytes ? (JSON.parse(decodeUtf8(bytes)) as T[]) : [];
    };
    const placements = list<RegionalPlacement>('placements');
    checkTilePlacements(tile, placements, owners);
    if (!voxels) return [];
    checkHeights(name, cut('height')!, header);
    checkVoxels(tile, voxels, placements);
    const scatter = placements.filter(
      ({ id, archetype }) => !id.startsWith('lot:') && !header.archetypes[archetype]!.behaviour,
    );
    const closing = Number(Object.values(tile.closing).some((side) => side.count > 0));
    const draws =
      terrain + closing + propDraws(parts, [...scatter, ...list<RegionalDecoration>('decoration')]);

    if (draws > MAX_TILE_DRAWS) {
      refuseWorld(`${name} draws ${draws} times without buildings and residents`);
    }
    return placements
      .filter(
        ({ id, archetype }) =>
          id.startsWith('lot:') || Boolean(header.archetypes[archetype]!.fragments),
      )
      .flatMap(floors);
  };
};

/** The geometry check of one tile, small enough to hand to a worker. */
export interface GroundTask {
  readonly kind: 'check-regional-ground';
  readonly floor: number;
  /** The pack of the tile, never in parts. */
  readonly file: string;
  readonly tile: RegionalTileRecord;
  readonly side: number;
  /** Collision surfaces reaching this tile, including those placed outside it. */
  readonly built: readonly Built[];
}

export interface GroundReply {
  readonly kind: 'check-regional-ground';
  readonly result: ReturnType<typeof checkRegionalGround>;
}

export type CheckGround = (tasks: readonly GroundTask[]) => Promise<readonly GroundReply[]>;

export const runGroundTask = ({
  kind,
  file,
  tile,
  side,
  built,
  floor,
}: GroundTask): GroundReply => {
  const fd = openSync(file, 'r');
  const cut = (section: string): Uint8Array | undefined => {
    const range = tile.sections[section];
    if (!range) return;
    const bytes = new Uint8Array(range.length);
    if (readSync(fd, bytes, 0, bytes.length, range.offset) !== bytes.length)
      refuseWorld('short ground section');
    return bytes;
  };
  try {
    const [nav, height] = [cut('nav'), cut('height')];
    const under = (column: number, tick: number): boolean => {
      const x = tile.x * side + (column % side) + 0.5;
      const z = tile.z * side + Math.floor(column / side) + 0.5;
      return built.some(
        ([a, b, u, w, top]) => x >= a && x < u && z >= b && z < w && top >= tick && top <= tick + 2,
      );
    };
    const walk = nav && height ? { nav, height, built: under } : undefined;
    const cell = 2 ** tile.level;
    return {
      kind,
      result: checkRegionalGround({
        mesh: cut('mesh')!,
        spatial: cut('spatial'),
        owner: { x: tile.x, z: tile.z, level: tile.level, floor },
        side,
        cell,
        walk,
      }),
    };
  } finally {
    closeSync(fd);
  }
};

export const checkGroundHere: CheckGround = async (tasks) => {
  await waitForMeshoptEncoder();
  return tasks.map(runGroundTask);
};

/** Hold one window of inputs and replies, reporting the first fault in tile order. */
export const assertGrounds = async (
  tasks: AsyncIterable<GroundTask>,
  check: CheckGround,
  size: number,
): Promise<void> => {
  let first: { floor: number; path: string } | undefined;
  const window: GroundTask[] = [];
  const flush = async () => {
    const replies = await check(window);
    for (const [at, reply] of replies.entries()) {
      const { result } = reply;
      const { path } = window[at]!.tile.pack;
      if ('fault' in result) return refuseWorld(`${path} ${result.fault}`);
      first ??= { path, floor: result.floor };
      if (first.floor !== result.floor)
        refuseWorld(`${path} stands on another floor than ${first.path}`);
    }
    window.length = 0;
  };
  for await (const task of tasks) {
    window.push(task);
    if (window.length === size) await flush();
  }
  if (window.length) await flush();
};
