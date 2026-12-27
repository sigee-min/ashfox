/**
 * Builds one tile. A finest tile is built from its leaf input alone: structures and props stand as
 * placements beside its mesh, and only ground, water and bridges are meshed. A parent is built
 * from what its four children return, without the plan and without noise: the walk hands it every
 * placement under it, so its mesh too holds only ground, water and bridges.
 */
import { blockReach } from '../../../../../lighting/voxelLight';
import { GrowableFloat64 } from '../../../../../math/typedBuffer';
import { bakeTile, createBake, type Bake } from './bake';
import { columnAt, copyRun, coreOf, createColumns, sameCover } from './columns';
import { digBasement, lightsOf, stampCover } from './columns';
import { createTileMesh } from './faces';
import type { MeshSpec, TileMesh } from './faces';
import { meshFlats } from './flats';
import { tileGlb } from './glb';
import { mergeLights, reduceColumns } from './reduce';
import { reducedBake } from './reducedLight';
import { voxelTerrain } from './voxelTerrain';
import { spatialTerrain } from './spatial';
import { buildSidecars } from './sidecars';
import { CELL_FLAG, COLUMN_FLAG, NO_WATER } from './types';
import type { BuiltTile, Columns, LeafInput, Light, RegionalContext, RegionalJob } from './types';
import { buildVolume, flagsAt, SKY_STEP, type LocalVolume } from './volume';
import { meshWalls } from './walls';

const meshColumns = (
  spec: MeshSpec,
  columns: Columns,
  bake: Bake,
  volume?: LocalVolume,
): TileMesh => {
  const mesh = createTileMesh(spec, columns.side, bake);
  meshFlats(mesh, columns, volume);
  meshWalls(mesh, columns);
  return mesh;
};

/** What the finest mesh shows: bridges but no instanced cover, and basements dug out. */
const finestView = (input: LeafInput, context: RegionalContext): Columns => {
  const { columns } = input;
  const view = createColumns(columns.side, columns.pad);
  copyRun(columns, 0, view, 0, columns.ground.length);
  const end = view.side + view.pad;
  for (let z = -view.pad; z < end; z += 1) {
    for (let x = -view.pad; x < end; x += 1) {
      const at = columnAt(view, x, z);
      if (!(view.flags[at]! & COLUMN_FLAG.bridge)) view.cover[at] = 0;
    }
  }
  for (const placement of input.placements) {
    const solid = context.solids.get(placement.packId)!;
    digBasement(view, input.tx * view.side, input.tz * view.side, placement, solid);
  }
  return view;
};

export interface LeafProducts {
  readonly volume: LocalVolume;
  readonly view: Columns;
  readonly probes: Float64Array;
  readonly built: BuiltTile;
}

interface LeafEdit {
  readonly changed: readonly number[];
  readonly previous?: LeafProducts;
  readonly retain: (products: LeafProducts) => void;
}

// A changed solid can move the contact band without changing terrain lighting.
function sameWaterline(old: LeafProducts, edit: LeafEdit, volume: LocalVolume) {
  const levels = new Set(old.view.water);
  levels.delete(NO_WATER);
  const { size, pad } = volume;
  for (const at of edit.changed) {
    const x = (at % size) - pad,
      z = Math.floor(at / size) - pad;
    for (const y of levels) {
      if ((flagsAt(volume, x, y, z) ^ flagsAt(old.volume, x, y, z)) & CELL_FLAG.solid) return false;
    }
  }
  return true;
}

// The corner sampler touches the facing cells and their neighbours.
// Block and sky light decay before reaching more distant columns.
function sameTerrainSamples(old: LeafProducts, edit: LeafEdit, bake: Bake, meters: number) {
  const size = old.volume.size;
  const radius = Math.max(blockReach(SKY_STEP), blockReach(meters)) + 2;
  const xs = edit.changed.map((at) => (at % size) - size / 2);
  const zs = edit.changed.map((at) => Math.floor(at / size) - size / 2);
  const left = (Math.min(...xs) - radius) * meters,
    right = (Math.max(...xs) + radius + 1) * meters;
  const front = (Math.min(...zs) - radius) * meters,
    back = (Math.max(...zs) + radius + 1) * meters;
  return sameProbes(old.probes, bake, left, right, front, back);
}

function sameProbes(
  p: Float64Array,
  bake: Bake,
  left = -Infinity,
  right = Infinity,
  front = -Infinity,
  back = Infinity,
) {
  // Three triples per probe: position, normal, and packed light/sky/rain.
  for (let i = 0; i < p.length; i += 9) {
    if (p[i]! < left || p[i]! > right || p[i + 2]! < front || p[i + 2]! > back) continue;
    const next = bake.corner(p, i, [p[i + 3]!, p[i + 4]!, p[i + 5]!]);
    if (next.light !== p[i + 6] || next.sky !== p[i + 7] || next.rain !== p[i + 8]) return false;
  }
  return true;
}

function trackBake(bake: Bake, track: boolean, size?: number) {
  const probes = new GrowableFloat64(size);
  const tracked = track
    ? createBake((corners, at, normal) => {
        const sample = bake.corner(corners, at, normal);
        probes.push3(corners[at]!, corners[at + 1]!, corners[at + 2]!);
        probes.push3(...normal);
        probes.push3(sample.light, sample.sky, sample.rain);
        return sample;
      })
    : bake;
  return { tracked, probes };
}

// Record both merge decisions and emitted vertices. An unchanged set of
// samples yields the same greedy spans, including across the tile seam.
function terrainProduct(
  input: LeafInput,
  context: RegionalContext,
  spec: MeshSpec,
  view: Columns,
  volume: LocalVolume,
  bake: Bake,
  edit?: LeafEdit,
) {
  const old = edit?.previous;
  const same = old && sameCover(old.view, view);
  if (
    same &&
    sameWaterline(old, edit, volume) &&
    sameTerrainSamples(old, edit, bake, context.blockMeters)
  )
    return { mesh: old.built, probes: old.probes, same };
  const { tracked, probes } = trackBake(bake, !!edit, old?.probes.length);
  const mesh = meshColumns(spec, view, tracked, volume);
  return {
    mesh: tileGlb(`tile_0_${input.tx}_${input.tz}`, mesh, context),
    probes: probes.subarray(),
    same,
  };
}

export const buildLeaf = (
  input: LeafInput,
  context: RegionalContext,
  scratch?: Parameters<typeof bakeTile>[2],
  edit?: LeafEdit,
): BuiltTile => {
  const { columns, placements } = input;
  const originX = input.tx * columns.side;
  const originZ = input.tz * columns.side;
  // Every lamp that reaches into the tile, so that a parent lights across its border.
  const lights: Light[] = [];
  const stamped = createColumns(columns.side, columns.pad);
  copyRun(columns, 0, stamped, 0, columns.ground.length);
  for (const placement of placements) {
    const solid = context.solids.get(placement.packId)!;
    stampCover(stamped, originX, originZ, placement, solid);
    lights.push(...lightsOf(placement, solid));
  }
  const spec: MeshSpec = {
    cell: 1,
    blockMeters: context.blockMeters,
    originX,
    originZ,
    floorTick: context.floorTick,
    soilDepthTicks: context.ground.soilDepthTicks,
    layers: context.layers,
    contact: true,
    waterKinds: context.waterKinds,
  };
  const old = edit?.previous;
  const volume = buildVolume(input, context, old?.volume, edit?.changed);
  const view = finestView(input, context);
  const { mesh, probes, same } = terrainProduct(
    input,
    context,
    spec,
    view,
    volume,
    bakeTile(volume, context, scratch),
    edit,
  );
  const spatial = same && old?.built.sidecars.find((item) => item.role === 'spatial');
  const built = {
    ...mesh,
    columns: coreOf(stamped),
    lights,
    errorTicks: 0,
    sidecars: input.bare
      ? []
      : [
          ...buildSidecars(volume, input, context, old),
          spatial || spatialTerrain(view, context.floorTick),
          voxelTerrain(view, input, context, volume),
        ],
  };
  edit?.retain({ volume, view, probes, built });
  return built;
};

/** What stands on a parent is its placements; only the decks of its columns are drawn. */
const decksOf = ({ cover, flags, ...columns }: Columns): Columns => ({
  ...columns,
  flags,
  cover: cover.map((share, at) => (flags[at]! & COLUMN_FLAG.bridge ? share : 0)),
});

export interface ParentProduct {
  readonly columns: Columns;
  readonly probes: Float64Array;
  readonly mesh: ReturnType<typeof tileGlb>;
}

interface ParentEdit {
  readonly previous: readonly ParentProduct[];
  retain: (product: ParentProduct) => void;
}

// Non-bridge cover influences only reduced lighting, never the visible decks.
function sameDecks(a: Columns, b: Columns) {
  for (const key of [
    'ground',
    'surface',
    'lip',
    'soil',
    'rock',
    'water',
    'waterKind',
    'flags',
  ] as const)
    if (a[key].some((v, i) => v !== b[key][i])) return false;
  for (const key of ['cover', 'base', 'top', 'roof', 'wall'] as const)
    if (a[key].some((v, i) => !!(a.flags[i]! & COLUMN_FLAG.bridge) && v !== b[key][i]))
      return false;
  return true;
}

function parentTerrain(
  name: string,
  spec: MeshSpec,
  columns: Columns,
  lights: readonly Light[],
  context: RegionalContext,
  edit?: ParentEdit,
) {
  const bake = reducedBake(spec, columns, lights);
  for (const old of edit?.previous ?? []) {
    if (
      sameCover(old.columns, columns) ||
      (sameDecks(old.columns, columns) && sameProbes(old.probes, bake))
    ) {
      edit!.retain(old);
      return old.mesh;
    }
  }
  const { tracked, probes } = trackBake(bake, !!edit);
  const mesh = tileGlb(name, meshColumns(spec, decksOf(columns), tracked), context);
  edit?.retain({ columns, mesh, probes: probes.subarray() });
  return mesh;
}

export const buildParent = (
  job: Extract<RegionalJob, { readonly kind: 'parent' }>,
  context: RegionalContext,
  edit?: ParentEdit,
): BuiltTile => {
  const { level, x, z, children } = job;
  const cell = 2 ** level;
  const { columns, drift } = reduceColumns(children.map((child) => child.columns));
  const side = columns.side;
  const [originX, originZ] = [x * side * cell, z * side * cell];
  const reach = blockReach(context.blockMeters);
  const near = (at: number, from: number) => at >= from - reach && at < from + side * cell + reach;
  const lights = mergeLights(
    children.flatMap((child) => child.lights),
    cell,
  ).filter((light) => near(light.x, originX) && near(light.z, originZ));
  const spec: MeshSpec = {
    cell,
    blockMeters: context.blockMeters,
    originX,
    originZ,
    floorTick: context.floorTick,
    soilDepthTicks: context.ground.soilDepthTicks,
    layers: context.layers,
    contact: false,
    rim: job.rim,
    waterKinds: context.waterKinds,
  };
  const mesh = parentTerrain(`tile_${level}_${x}_${z}`, spec, columns, lights, context, edit);
  const below = Math.max(...children.map((child) => child.errorTicks));
  return {
    columns,
    lights,
    sidecars: [],
    errorTicks: Math.max(below + drift, 2 * cell),
    ...mesh,
  };
};

export const runRegionalJob = (job: RegionalJob, context: RegionalContext): BuiltTile =>
  job.kind === 'leaf' ? buildLeaf(job.input, context) : buildParent(job, context);
