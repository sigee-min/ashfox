import {
  brickField,
  fillBox,
  cellIndices,
  readCell,
  writeCell,
} from '../../../../../compiler/structure/bricks';

/**
 * What every tile of one world is built with: the floor, the shared surfaces and each placed file
 * as a voxel solid.
 */
import type { StructureGrid } from '../../../../../compiler/structure/contract';
import { closedHalves } from '../../../../../compiler/structure/mesh/occluder';
import { lightAnchorPoint, modelFrame } from '../../../../../compiler/assets/modelFrame';
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import type { ObjectSource, RegionalInput } from '../../../../../compiler/world/regional';
import type { StructureShapeGrid } from '../../../../../compiler/world/regional';
import { contentOf } from '../../../../../compiler/world/regional/lookup';
import { measureObject } from '../../../../../compiler/world/regional/measure';
import type { CompiledModel } from '../../../../../model/compiled';
import type { WorldAtmosphereWire } from '../../../../../../../library/sdk/spec/lookWire';
import { blockKind, createCellTable, LAMP_EXTENT_M } from './cells';
import type { ArrayPixels } from './arrays';
import { turned } from './columns';
import { gridStacks } from './spans';
import { shareSurfaces } from './surfaces';
import { CELL_FLAG } from './types';
import { ROWS } from './volume';
import type { RegionalContext, RegionalSun, RegionalSurfaces, Solid } from './types';

type Descriptor = StructureGrid['states'][number]['descriptor'];

const usedStates = (grid: StructureShapeGrid): Map<number, Descriptor> => {
  const used = new Map<number, Descriptor>();
  for (const i of cellIndices(grid.voxels, 1)) {
    const value = readCell(grid.voxels, i);
    if (value > 0 && !used.has(value)) used.set(value, grid.states[value]!.descriptor);
  }
  return used;
};

/** Centre of the cells that stand on the ground, which the plan centres in the footprint. */
const pivotOf = (grid: StructureShapeGrid): readonly [number, number] => {
  const [width, , depth] = grid.size;
  let minX = width,
    maxX = -1,
    minZ = depth,
    maxZ = -1,
    limit = Infinity;
  for (const i of cellIndices(grid.voxels, 1)) {
    if (i >= limit) break;
    const x = i % width,
      z = Math.floor(i / width) % depth;
    limit = (Math.floor(i / (width * depth)) + 1) * width * depth;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  return maxX < 0 ? [width / 2, depth / 2] : [(minX + maxX + 1) / 2, (minZ + maxZ + 1) / 2];
};

/** Quarter turns from south, as placements count them; a model without a word looks north. */
const FORWARD_TURNS = { south: 0, east: 1, north: 2, west: 3 } as const;

/** The GLB keeps file axes. Undo the fixture frame's turn to south before placement. */
export const regionalModelFrame = (model: Exclude<ObjectSource, StructureShapeGrid>) => {
  const forward = FORWARD_TURNS[model.forward];
  const filePoint = ([x, y, z]: readonly [number, number, number]) => {
    const [u, v] = turned(x, z, forward);
    return [u, y, v] as const;
  };
  const { bounds, lightSockets, lightParts } = modelFrame(model);
  const sockets =
    model.lightAnchors?.map(({ position }) => lightAnchorPoint(model, position)) ?? lightSockets;
  return {
    forward,
    center: filePoint(bounds.center),
    lightSockets: sockets.map(filePoint),
    lightParts,
  };
};

/** Centre of the bounds of every filled cell. */
const middleOf = (grid: StructureShapeGrid): readonly [number, number] => {
  const [width, , depth] = grid.size;
  const xs: number[] = [];
  const zs: number[] = [];
  for (const index of cellIndices(grid.voxels, 1)) {
    if (readCell(grid.voxels, index) <= 0) continue;
    xs.push(index % width);
    zs.push(Math.floor(index / width) % depth);
  }
  if (xs.length === 0) return [width / 2, depth / 2];
  const centre = (at: readonly number[]) =>
    (at.reduce((a, b) => Math.min(a, b)) + at.reduce((a, b) => Math.max(a, b)) + 1) / 2;
  return [centre(xs), centre(zs)];
};

/**
 * A model has no cells: its footprint and crown stand as one box, with the cells that hold its
 * lamp heads. Its pivot is the middle of its bounds.
 */
const boxSolid = (model: CompiledModel, shading: Shading): Solid => {
  const { blockMeters, lamp } = shading;
  const { sizeX, sizeZ, heightTicks, crown } = measureObject(model, blockMeters);
  const [width, height, depth] = [sizeX + 2 * crown, Math.ceil(heightTicks / 2), sizeZ + 2 * crown];
  const { center, lightSockets, forward } = regionalModelFrame(model);
  const middle = [center[0] / blockMeters, center[2] / blockMeters] as const;
  const pivot = [width / 2 + middle[0], depth / 2 + middle[1]] as const;
  const cell = (at: number, end: number) => Math.min(end - 1, Math.max(0, Math.floor(at)));
  const voxels = brickField([width, height, depth], -1);
  fillBox(voxels, [0, 0, 0], [width - 1, height - 1, depth - 1], 1);
  for (const [x, y, z] of lightSockets) {
    const sx = cell(x / blockMeters + width / 2 - middle[0], width);
    const sz = cell(z / blockMeters + depth / 2 - middle[1], depth);
    writeCell(voxels, (cell(y / blockMeters, height) * depth + sz) * width + sx, 2);
  }
  const size = [width, height, depth] as const;
  return {
    size,
    originY: 0,
    voxels,
    dig: new Int16Array(width * depth),
    stacks: gridStacks({ size, ground: 0, voxels }),
    light: Uint8Array.of(0, 0, 1),
    code: Uint16Array.of(0, 0, 0, 0, lamp, lamp),
    closed: new Uint8Array(3 * ROWS),
    pivot,
    middle: pivot,
    forward,
    crown,
  };
};

interface Shading {
  readonly blockMeters: number;
  readonly codeOf: (descriptor: Descriptor) => number;
  /** The code of a lamp head, which stands in for a model. */
  readonly lamp: number;
}

/** A voxel below zero leaves what was there; 0 carves it and above 0 fills it. */
const digOf = (grid: StructureShapeGrid): Int16Array => {
  const [width, , depth] = grid.size;
  const originY = grid.originY ?? 0;
  const dig = new Int16Array(width * depth);
  for (const i of cellIndices(grid.voxels)) {
    const y = Math.floor(i / dig.length) + originY;
    if (y >= 0) break;
    if (!dig[i % dig.length]) dig[i % dig.length] = y;
  }
  return dig;
};

const gridSolid = (grid: StructureShapeGrid, shading: Shading): Solid => {
  const { blockMeters } = shading;
  const code = new Uint16Array(grid.states.length * ROWS);
  const states = usedStates(grid);
  const light = new Uint8Array(grid.states.length);
  const closed = new Uint8Array(grid.states.length * ROWS);
  for (const [state, descriptor] of states) {
    const own = shading.codeOf(descriptor);
    closedHalves(grid.states[state]!).forEach((half, at) => {
      code[ROWS * state + at] = half.holds ? own : 0;
      closed[ROWS * state + at] = half.closed;
    });
    light[state] = Number(descriptor.light || descriptor.emissive !== null);
  }
  const originY = grid.originY ?? 0;
  const { voxels } = grid;
  return {
    size: grid.size,
    originY,
    voxels,
    dig: digOf(grid),
    stacks: gridStacks({ size: grid.size, ground: Math.max(0, -originY), voxels }),
    light,
    code,
    closed,
    pivot: pivotOf(grid),
    middle: middleOf(grid),
    forward: 0,
    crown: measureObject(grid, blockMeters).crown,
  };
};

/** A compiled file and where it is written. */
export interface PlacedSource {
  readonly object: ObjectSource;
  readonly file: string;
}

/** The compiled file of everything the plan places or decorates with, by its pack id. */
export const sourcesOf = (
  input: RegionalInput,
  plan: RegionalPlan,
): ReadonlyMap<string, PlacedSource> => {
  const { places, populates } = input.intent;
  const sources = new Map<string, PlacedSource>();
  const add = (id: string, file: string) => sources.set(id, { object: input.objectOf(file), file });
  for (const { use, span } of places) {
    for (const ref of use) {
      const { grid, sources: files } = contentOf(input.packs, ref, 'structure', span);
      sources.set(ref.id, { object: grid, file: files[0]! });
    }
  }
  for (const { use, span } of populates) {
    const kind = use.kind === 'actor' ? 'actor' : 'prop';
    add(use.id, contentOf(input.packs, use, kind, span).object);
  }
  for (const [file, id] of decorationsOf(input, plan)) add(id, file);
  for (const zone of plan.zones) for (const [id, file] of zone.kit) add(id, file);
  return sources;
};

/** The pack id of each decoration of the planned surfaces, by its model file. */
const decorationsOf = (input: RegionalInput, plan: RegionalPlan): ReadonlyMap<string, string> =>
  new Map(
    plan.surfaces.flatMap(({ decoration }) => {
      if (!decoration) return [];
      const { use, source } = decoration;
      const pack = input.packs.find((entry) => entry.module.path === use.path);
      const id = pack?.module.exports.find((entry) => entry.name === use.name)?.id;
      if (!id) throw new Error(`Decoration "${use.name}": pack "${use.path}" is not loaded`);
      return [[source, id] as const];
    }),
  );

/** The sun of the atmosphere, for the light baked into the tiles. */
const sunOf = ({ sunElevationDeg, sunAzimuthDeg, sunKeyRgb }: WorldAtmosphereWire): RegionalSun => {
  const elevation = (sunElevationDeg * Math.PI) / 180;
  const azimuth = (sunAzimuthDeg * Math.PI) / 180;
  const level = Math.cos(elevation);
  const x = Math.sin(azimuth) * level;
  const z = Math.cos(azimuth) * level;
  const [r, g, b] = sunKeyRgb;
  return {
    direction: [x, Math.sin(elevation), z],
    rgb: [Math.max(0, r), Math.max(0, g), Math.max(0, b)],
  };
};

export const buildContext = (
  input: RegionalInput,
  plan: RegionalPlan,
  surfaces: RegionalSurfaces,
  atmosphere: WorldAtmosphereWire,
  voxelModule: Uint8Array,
): {
  readonly context: RegionalContext;
  readonly terrain: ArrayPixels;
} => {
  const { blockMeters } = plan.terrain;
  const sources = [...sourcesOf(input, plan)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const id = input.intent.sourcePath;
  const shared = shareSurfaces(id, surfaces, plan, input.blocks);
  const { layers, ground, albedoOf, materials, kinds } = shared;
  const table = createCellTable(kinds);
  const lamp = kinds[layers.lamp]!;
  const shading: Shading = {
    blockMeters,
    codeOf: (descriptor) =>
      table.codeOf(blockKind(descriptor, albedoOf(descriptor.side), lamp.emissive)),
    lamp: table.codeOf({
      ...lamp,
      flags: CELL_FLAG.light,
      extent: LAMP_EXTENT_M,
    }),
  };
  const solids = new Map(
    sources.map(([id, { object }]) => [
      id,
      'voxels' in object ? gridSolid(object, shading) : boxSolid(object, shading),
    ]),
  );
  return {
    context: {
      voxelModule,
      blockMeters,
      floorTick: plan.field.floor,
      layers,
      ground,
      solids,
      decorations: decorationsOf(input, plan),
      cells: table.seal(),
      sun: sunOf(atmosphere),
      materials,
      waterKinds: plan.waterKinds,
    },
    terrain: shared.terrain,
  };
};
