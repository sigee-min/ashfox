/**
 * What every tile of one world is built with: the floor, the shared surfaces and each placed file
 * as a voxel solid.
 */
import type { StructureGrid } from '../../../../../compiler/structure/contract';
import { modelFrame } from '../../../../../compiler/world/modelFrame';
import { normalizeTerrain, type RegionTerrainSpec } from '../../../../../compiler/world/regions';
import type { ObjectSource, RegionalInput } from '../../../../../compiler/world/regional';
import type { StructureShapeGrid } from '../../../../../compiler/world/regional';
import { contentOf } from '../../../../../compiler/world/regional/lookup';
import { measureObject } from '../../../../../compiler/world/regional/measure';
import type { CompiledModel } from '../../../../../model/compiled';
import { blockKind, createCellTable, LAMP_EXTENT_M } from './cells';
import { shareSurfaces, type RegionalTexture } from './surfaces';
import { CELL_FLAG } from './types';
import type { RegionalContext, RegionalSurfaces, Solid } from './types';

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
    code: Uint16Array.of(0, 0, lamp),
    pivot,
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

const gridSolid = (grid: StructureShapeGrid, shading: Shading): Solid => {
  const { blockMeters, layerOf } = shading;
  const code = new Uint16Array(grid.states.length);
  const states = usedStates(grid);
  const top = new Uint8Array(grid.states.length);
  const side = new Uint8Array(grid.states.length);
  const light = new Uint8Array(grid.states.length);
  const foliage = new Uint8Array(grid.states.length);
  for (const [state, descriptor] of states) {
    top[state] = layerOf(descriptor.top);
    side[state] = layerOf(descriptor.side);
    light[state] = Number(descriptor.light || descriptor.emissive !== null);
    foliage[state] = Number(descriptor.foliage);
    code[state] = shading.codeOf(descriptor);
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
    pivot: pivotOf(grid),
    crown: measureObject(grid, blockMeters).crown,
  };
};

/** The compiled file of everything the intent places, by the pack id the plan carries. */
const sourcesOf = (input: RegionalInput): ReadonlyMap<string, ObjectSource> => {
  const { places, populates } = input.intent;
  const sources = new Map<string, ObjectSource>();
  for (const { use, span } of places) {
    for (const ref of use) {
      sources.set(ref.id, contentOf(input.packs, ref, 'structure', span).grid);
    }
  }
  for (const { use, span } of populates) {
    const kind = use.kind === 'actor' ? 'actor' : 'prop';
    sources.set(use.id, input.objectOf(contentOf(input.packs, use, kind, span).sources[0]!));
  }
  return sources;
};

export const buildContext = (
  input: RegionalInput,
  terrain: RegionTerrainSpec,
  surfaces: RegionalSurfaces,
): {
  readonly context: RegionalContext;
  readonly textures: readonly RegionalTexture[];
} => {
  const { blockMeters } = terrain;
  const sources = [...sourcesOf(input)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const names = sources.flatMap(([, source]) =>
    'voxels' in source
      ? [...usedStates(source).values()].flatMap(({ top, side }) => [top, side])
      : [],
  );
  const { layers, layerOf, media, files, kinds } = shareSurfaces(surfaces, names);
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
    sources.map(([id, source]) => [
      id,
      'voxels' in source ? gridSolid(source, shading) : boxSolid(source, shading),
    ]),
  );
  return {
    context: {
      blockMeters,
      floorTick: floorTickOf(terrain),
      layers,
      solids,
      cells: table.seal(),
      sun: surfaces.sun,
      ...media,
    },
    textures: files,
  };
};
