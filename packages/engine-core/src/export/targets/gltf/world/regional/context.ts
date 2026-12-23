/**
 * What every tile of one world is built with: the floor, the shared surfaces and each placed file
 * as a voxel solid.
 */
import type { GridState, StructureGrid } from '../../../../../compiler/structure/contract';
import { cacheBlockState } from '../../../../../compiler/structure/mesh/atlasTiles';
import { closedFaces } from '../../../../../compiler/structure/mesh/occluder';
import { shapeBoxSpecs } from '../../../../../compiler/structure/mesh/subvoxel';
import { modelFrame } from '../../../../../compiler/world/modelFrame';
import { normalizeTerrain, type RegionTerrainSpec } from '../../../../../compiler/world/regions';
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import type { ObjectSource, RegionalInput } from '../../../../../compiler/world/regional';
import type { StructureShapeGrid } from '../../../../../compiler/world/regional';
import { contentOf } from '../../../../../compiler/world/regional/lookup';
import { measureObject } from '../../../../../compiler/world/regional/measure';
import type { CompiledModel } from '../../../../../model/compiled';
import type { WorldAtmosphereWire } from '../../../../../../../library/sdk/spec/worldManifest';
import { blockKind, createCellTable, LAMP_EXTENT_M } from './cells';
import type { ArrayPixels } from './arrays';
import { shareSurfaces } from './surfaces';
import { CELL_FLAG } from './types';
import { ROWS } from './volume';
import type { RegionalContext, RegionalSun, RegionalSurfaces, Solid } from './types';
import { LIGHT_SOLID, lightFace } from '../../../../../lighting/voxelLight';

/** Room below the lowest natural ground for stream beds and cellars. */
const FLOOR_MARGIN_TICKS = 32;

const floorTickOf = (spec: RegionTerrainSpec): number => {
  const terrain = normalizeTerrain(spec);
  const basins = terrain.landforms
    .filter((landform) => landform.kind === 'basin')
    .reduce((sum, landform) => sum + Math.abs(landform.deltaTicks), 0);
  return terrain.baseElevationTicks - terrain.reliefTicks - basins - FLOOR_MARGIN_TICKS;
};

type Descriptor = StructureGrid['states'][number]['descriptor'];

const usedStates = (grid: StructureShapeGrid): Map<number, Descriptor> => {
  const used = new Map<number, Descriptor>();
  for (const value of grid.voxels) {
    if (value > 0 && !used.has(value)) used.set(value, grid.states[value]!.descriptor);
  }
  return used;
};

/** Centre of the cells that stand on the ground, which the plan centres in the footprint. */
const pivotOf = (grid: StructureShapeGrid): readonly [number, number] => {
  const [width, height, depth] = grid.size;
  for (let y = 0; y < height; y += 1) {
    const xs: number[] = [];
    const zs: number[] = [];
    for (let z = 0; z < depth; z += 1) {
      for (let x = 0; x < width; x += 1) {
        if (grid.voxels[(y * depth + z) * width + x]! <= 0) continue;
        xs.push(x);
        zs.push(z);
      }
    }
    if (xs.length === 0) continue;
    return [
      (Math.min(...xs) + Math.max(...xs) + 1) / 2,
      (Math.min(...zs) + Math.max(...zs) + 1) / 2,
    ];
  }
  return [width / 2, depth / 2];
};

/** Quarter turns from south, as placements count them; a model without a word looks north. */
const FORWARD_TURNS = { south: 0, east: 1, north: 2, west: 3 } as const;

/** Centre of the bounds of every filled cell. */
const middleOf = (grid: StructureShapeGrid): readonly [number, number] => {
  const [width, , depth] = grid.size;
  const xs: number[] = [];
  const zs: number[] = [];
  for (let index = 0; index < grid.voxels.length; index += 1) {
    if (grid.voxels[index]! <= 0) continue;
    xs.push(index % width);
    zs.push(Math.floor(index / width) % depth);
  }
  if (xs.length === 0) return [width / 2, depth / 2];
  const centre = (at: readonly number[]) =>
    (at.reduce((a, b) => Math.min(a, b)) + at.reduce((a, b) => Math.max(a, b)) + 1) / 2;
  return [centre(xs), centre(zs)];
};

/**
 * A model has no cells: its footprint and crown stand as one box of foliage, with the cells that
 * hold its lamp heads. Its pivot is the middle of its bounds.
 */
const boxSolid = (model: CompiledModel, shading: Shading): Solid => {
  const { blockMeters, foliage, lamp } = shading;
  const { sizeX, sizeZ, heightTicks, crown } = measureObject(model, blockMeters);
  const [width, height, depth] = [sizeX + 2 * crown, Math.ceil(heightTicks / 2), sizeZ + 2 * crown];
  const { bounds, lightSockets } = modelFrame(model);
  const middle = [bounds.center[0] / blockMeters, bounds.center[2] / blockMeters] as const;
  const pivot = [width / 2 + middle[0], depth / 2 + middle[1]] as const;
  const cell = (at: number, end: number) => Math.min(end - 1, Math.max(0, Math.floor(at)));
  const voxels = new Int32Array(width * height * depth).fill(1);
  for (const [x, y, z] of lightSockets) {
    const sx = cell(x / blockMeters + width / 2 - middle[0], width);
    const sz = cell(z / blockMeters + depth / 2 - middle[1], depth);
    voxels[(cell(y / blockMeters, height) * depth + sz) * width + sx] = 2;
  }
  return {
    size: [width, height, depth],
    originY: 0,
    voxels,
    dig: new Int16Array(width * depth),
    top: Uint8Array.of(0, foliage, foliage),
    side: Uint8Array.of(0, foliage, foliage),
    light: Uint8Array.of(0, 0, 1),
    foliage: Uint8Array.of(0, 1, 0),
    code: Uint16Array.of(0, 0, 0, 0, lamp, lamp),
    closed: new Uint8Array(3 * ROWS),
    pivot,
    middle: pivot,
    forward: FORWARD_TURNS[model.forward ?? 'north'],
    crown,
  };
};

interface Shading {
  readonly blockMeters: number;
  readonly layerOf: (name: string) => number;
  readonly codeOf: (descriptor: Descriptor) => number;
  /** The layer of leaves and the code of a lamp head, which stand in for models. */
  readonly foliage: number;
  readonly lamp: number;
}

/** A voxel below zero leaves what was there; 0 carves it and above 0 fills it. */
const digOf = (grid: StructureShapeGrid): Int16Array => {
  const [width, , depth] = grid.size;
  const originY = grid.originY ?? 0;
  return Int16Array.from({ length: width * depth }, (_, column) => {
    for (let y = 0; y < -originY; y += 1) {
      if (grid.voxels[y * width * depth + column]! >= 0) return y + originY;
    }
    return 0;
  });
};

/** Units of a block side. */
const UNITS = 16;

/**
 * The lower and the upper half of the cell of `state`, from the boxes its mesh is built of: whether
 * the shape holds anything of the half, and what stops light there.
 */
const halfCells = (state: GridState): readonly { holds: boolean; closed: number }[] => {
  const { shape, solidOpaque } = state.descriptor;
  const faces = closedFaces(state);
  if (solidOpaque || shape === 'full' || shape === 'air') {
    return [0, 1].map(() => ({ holds: shape !== 'air', closed: faces }));
  }
  const { parsed, facing } = cacheBlockState(state);
  const boxes = shapeBoxSpecs(state.descriptor, parsed, facing);
  const opaque = boxes.filter((box) => box.layer !== 'cutout');
  const filled = (x: number, y: number, z: number): boolean =>
    opaque.some(
      ({ from, to }) =>
        from[0] <= x && x < to[0] && from[1] <= y && y < to[1] && from[2] <= z && z < to[2],
    );
  return [0, 1].map((half) => {
    const low = (half * UNITS) / ROWS;
    const high = low + UNITS / ROWS;
    const holds = boxes.some(({ from, to }) => from[1] < high && to[1] > low);
    let whole = holds;
    for (let i = 0; whole && i < UNITS * UNITS * (UNITS / ROWS); i += 1) {
      const [x, z] = [i % UNITS, Math.floor(i / UNITS) % UNITS];
      whole = filled(x + 0.5, low + Math.floor(i / (UNITS * UNITS)) + 0.5, z + 0.5);
    }
    // The other half's end of the cell is no face of this one.
    const own = faces & ~lightFace(1, 1 - half);
    return { holds, closed: whole ? LIGHT_SOLID : holds ? own : 0 };
  });
};

const gridSolid = (grid: StructureShapeGrid, shading: Shading): Solid => {
  const { blockMeters, layerOf } = shading;
  const code = new Uint16Array(grid.states.length * ROWS);
  const states = usedStates(grid);
  const top = new Uint8Array(grid.states.length);
  const side = new Uint8Array(grid.states.length);
  const light = new Uint8Array(grid.states.length);
  const foliage = new Uint8Array(grid.states.length);
  const closed = new Uint8Array(grid.states.length * ROWS);
  for (const [state, descriptor] of states) {
    const own = shading.codeOf(descriptor);
    halfCells(grid.states[state]!).forEach((half, at) => {
      code[ROWS * state + at] = half.holds ? own : 0;
      closed[ROWS * state + at] = half.closed;
    });
    top[state] = layerOf(descriptor.top);
    side[state] = layerOf(descriptor.side);
    light[state] = Number(descriptor.light || descriptor.emissive !== null);
    foliage[state] = Number(descriptor.foliage);
  }
  return {
    size: grid.size,
    originY: grid.originY ?? 0,
    voxels: Int32Array.from(grid.voxels),
    dig: digOf(grid),
    top,
    side,
    light,
    foliage,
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
    add(use.id, contentOf(input.packs, use, kind, span).sources[0]!);
  }
  for (const [file, id] of decorationsOf(input, plan)) add(id, file);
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
): {
  readonly context: RegionalContext;
  readonly terrain: ArrayPixels;
} => {
  const { blockMeters } = plan.terrain;
  const sources = [...sourcesOf(input, plan)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const names = sources.flatMap(([, { object }]) =>
    'voxels' in object
      ? [...usedStates(object).values()].flatMap(({ top, side }) => [top, side])
      : [],
  );
  const id = input.intent.sourcePath;
  const shared = shareSurfaces(id, surfaces, plan, names);
  const { layers, ground, layerOf, materials, kinds } = shared;
  const table = createCellTable(kinds);
  const lamp = kinds[layers.lamp]!;
  const shading: Shading = {
    blockMeters,
    layerOf,
    codeOf: (descriptor) => {
      const { albedo } = kinds[layerOf(descriptor.side)]!;
      return table.codeOf(blockKind(descriptor, albedo, lamp.emissive));
    },
    foliage: layers.foliage,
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
      blockMeters,
      floorTick: floorTickOf(plan.terrain),
      layers,
      ground,
      solids,
      decorations: decorationsOf(input, plan),
      cells: table.seal(),
      sun: sunOf(atmosphere),
      materials,
    },
    terrain: shared.terrain,
  };
};
