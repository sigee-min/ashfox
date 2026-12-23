/**
 * Builds one tile. A finest tile is built from its leaf input alone: structures and props stand as
 * placements beside its mesh, and only ground, water and bridges are meshed. A parent is built
 * from what its four children return, without the plan and without noise, and draws what stands
 * on the ground as blocks.
 */
import { blockReach } from '../../../../../lighting/voxelLight';
import { bakeTile, type Bake } from './bake';
import { columnAt, copyRun, coreOf, createColumns } from './columns';
import { digBasement, lightsOf, stampCover } from './columns';
import { createTileMesh, solidFace } from './faces';
import type { Face, MeshSpec, TileMesh } from './faces';
import { meshFlats } from './flats';
import { tileGlb } from './glb';
import { mergeLights, reduceColumns, shownColumns } from './reduce';
import { reducedBake } from './reducedLight';
import { buildSidecars } from './sidecars';
import { COLUMN_FLAG } from './types';
import type { BuiltTile, Columns, LeafInput, Light, RegionalContext, RegionalJob } from './types';
import { buildVolume } from './volume';
import { meshWalls } from './walls';

const meshColumns = (spec: MeshSpec, columns: Columns, bake: Bake): TileMesh => {
  const mesh = createTileMesh(spec, columns.side, bake);
  meshFlats(mesh, columns);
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

const buildLeaf = (input: LeafInput, context: RegionalContext): BuiltTile => {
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
  };
  const volume = buildVolume(input, context);
  const mesh = meshColumns(spec, finestView(input, context), bakeTile(volume, context));
  return {
    columns: coreOf(stamped),
    lights,
    errorTicks: 0,
    sidecars: input.bare ? [] : buildSidecars(volume, input, context),
    ...tileGlb(`tile_0_${input.tx}_${input.tz}`, mesh, context),
  };
};

/** One lamp of a parent: a block of the lamp surface where the first merged lamp stands. */
const meshLight = (mesh: TileMesh, light: Light): void => {
  const { cell, originX, originZ, layers } = mesh.spec;
  const x0 = (light.x - originX) / cell;
  const z0 = (light.z - originZ) / cell;
  const x1 = x0 + 1 / cell;
  const z1 = z0 + 1 / cell;
  const y0 = light.y;
  const y1 = light.y + 2;
  const faces: readonly Face[] = [
    { facing: 'up', at: y1, a0: x0, a1: x1, b0: z0, b1: z1 },
    { facing: 'down', at: y0, a0: x0, a1: x1, b0: z0, b1: z1 },
    { facing: 'east', at: x1, a0: z0, a1: z1, b0: y0, b1: y1 },
    { facing: 'west', at: x0, a0: z0, a1: z1, b0: y0, b1: y1 },
    { facing: 'south', at: z1, a0: x0, a1: x1, b0: y0, b1: y1 },
    { facing: 'north', at: z0, a0: x0, a1: x1, b0: y0, b1: y1 },
  ];
  for (const face of faces) solidFace(mesh, face, layers.lamp);
};

const buildParent = (
  job: Extract<RegionalJob, { readonly kind: 'parent' }>,
  context: RegionalContext,
): BuiltTile => {
  const { level, x, z, children } = job;
  const cell = 2 ** level;
  const { columns, drift } = reduceColumns(
    children.map((child) => child?.columns ?? null),
    level,
  );
  const side = columns.side;
  const [originX, originZ] = [x * side * cell, z * side * cell];
  const reach = blockReach(context.blockMeters);
  const near = (at: number, from: number) => at >= from - reach && at < from + side * cell + reach;
  const lights = mergeLights(
    children.flatMap((child) => child?.lights ?? []),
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
  };
  const shown = shownColumns(columns);
  const mesh = meshColumns(spec, shown, reducedBake(spec, shown, lights));
  const span = side * cell;
  for (const light of lights) {
    const own = light.x >= originX && light.x < originX + span;
    if (own && light.z >= originZ && light.z < originZ + span) meshLight(mesh, light);
  }
  const below = Math.max(...children.map((child) => child?.errorTicks ?? 0));
  return {
    columns,
    lights,
    sidecars: [],
    errorTicks: Math.max(below + drift, 2 * cell),
    ...tileGlb(`tile_${level}_${x}_${z}`, mesh, context),
  };
};

export const runRegionalJob = (job: RegionalJob, context: RegionalContext): BuiltTile =>
  job.kind === 'leaf' ? buildLeaf(job.input, context) : buildParent(job, context);
