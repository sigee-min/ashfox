/**
 * Builds one tile. A finest tile is built from its leaf input alone: structures and props stand as
 * placements beside its mesh, and only ground, water and bridges are meshed. A parent is built
 * from what its four children return, without the plan and without noise: the walk hands it every
 * placement under it, so its mesh too holds only ground, water and bridges.
 */
import { blockReach } from '../../../../../lighting/voxelLight';
import { bakeTile, type Bake } from './bake';
import {
  columnAt,
  copyRun,
  coreOf,
  createColumns,
  packColumns,
  expandColumns,
  fillProfiles,
} from './columns';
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
import { COLUMN_FLAG } from './types';
import type { BuiltTile, Columns, LeafInput, Light, RegionalContext, RegionalJob } from './types';
import { buildVolume, windowAt, type LocalVolume } from './volume';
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

const buildLeaf = (
  input: LeafInput,
  context: RegionalContext,
  scratch?: Parameters<typeof bakeTile>[2],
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
    layers: context.layers,
    contact: true,
    waterKinds: context.waterKinds,
  };
  const volume = buildVolume(input, context);
  const view = finestView(input, context);
  stamped.ground.forEach((y, i) => {
    const w = windowAt(volume, y);
    stamped.sky[i] = w ? w.sky[i * w.height + y - w.y0]! : 0;
  });
  const mesh = tileGlb(
    `tile_0_${input.tx}_${input.tz}`,
    meshColumns(spec, view, bakeTile(volume, context, scratch), volume),
    context,
  );
  return {
    ...mesh,
    columns: packColumns(coreOf(stamped), context.floorTick),
    lights,
    errorTicks: 0,
    voxels: input.bare ? undefined : voxelTerrain(view, input, context, volume),
    sidecars: input.bare ? [] : [...buildSidecars(volume, input, context), spatialTerrain(view)],
  };
};

/** What stands on a parent is its placements; only the decks of its columns are drawn. */
const decksOf = ({ cover, flags, ...columns }: Columns): Columns => ({
  ...columns,
  flags,
  cover: cover.map((share, at) => (flags[at]! & COLUMN_FLAG.bridge ? share : 0)),
});

const buildParent = (
  job: Extract<RegionalJob, { readonly kind: 'parent' }>,
  context: RegionalContext,
): BuiltTile => {
  const { level, x, z, children } = job;
  const cell = 2 ** level;
  const { columns, drift } = reduceColumns(children.map((child) => expandColumns(child.columns)));
  fillProfiles(columns, context.floorTick);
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
    layers: context.layers,
    contact: false,
    rim: job.rim,
    waterKinds: context.waterKinds,
  };
  const mesh = tileGlb(
    `tile_${level}_${x}_${z}`,
    meshColumns(spec, decksOf(columns), reducedBake(spec, columns, lights)),
    context,
  );
  const below = Math.max(...children.map((child) => child.errorTicks));
  return {
    columns: packColumns(columns, context.floorTick),
    lights,
    sidecars: [],
    errorTicks: Math.max(below + drift, 2 * cell),
    ...mesh,
  };
};

export const runRegionalJob = (job: RegionalJob, context: RegionalContext): BuiltTile =>
  job.kind === 'leaf'
    ? buildLeaf(
        {
          ...job.input,
          columns: fillProfiles(expandColumns(job.input.columns), context.floorTick),
        },
        context,
      )
    : buildParent(job, context);
