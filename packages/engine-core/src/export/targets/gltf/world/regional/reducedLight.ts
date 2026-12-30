/**
 * The light of a parent mesh, reduced from that of the finest tiles: lamps fall off with distance
 * as block light does and stop at the ground and at what stands on it, and sky is sampled as the
 * finest tiles sample it, from the cells of one block around a corner.
 */

import { createCornerPacking } from '../../../../../lighting/cornerPacking';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/lightBake';
import { createBake, type Bake } from './bake';
import { columnAt, createColumns, fillProfiles } from './columns';
import type { MeshSpec } from './faces';
import { standing, type Stack } from './spans';
import type { Columns, Light, RegionalJob, SkyColumn } from './types';

const { blockLightLevels: LEVELS, blockLightSubdivisions: SUBDIVISIONS } = WORLD_LIGHT_BAKE;
const packing = createCornerPacking(WORLD_LIGHT_BAKE);

type Normal = readonly [number, number, number];
type Sample = (x: number, z: number) => SkyColumn;

const key = (width: number, x: number, z: number) => (z + 1) * (width + 2) + x + 1;

/** Keep the two incident blocks at each edge vertex, including the diagonal corners. */
function sampleBorder(side: number, cell: number, sample: Sample) {
  const width = side * cell;
  const result = new Map<number, SkyColumn>();
  for (let i = 0; i <= width; i += cell) {
    for (const along of [i - 1, i]) {
      for (const across of [-1, width]) {
        result.set(key(width, across, along), sample(across, along));
        result.set(key(width, along, across), sample(along, across));
      }
    }
  }
  return result;
}

function paddedColumn(columns: Columns, x: number, z: number): SkyColumn {
  const i = columnAt(columns, x, z);
  return { sky: columns.sky[i]!, solids: columns.solids[i]!, spans: standing(columns.spans[i]!) };
}

export const leafBorder = (columns: Columns) =>
  sampleBorder(columns.side, 1, (x, z) => paddedColumn(columns, x, z));

export function parentBorder(job: Extract<RegionalJob, { kind: 'parent' }>, floor: number) {
  const { side } = job.children[0]!.columns;
  const cell = 2 ** job.level;
  const half = (side * cell) / 2;
  let terrain: Columns | undefined;
  return sampleBorder(side, cell, (x, z) => {
    const u = Number(x >= half);
    const v = Number(z >= half);
    const child = job.children[2 * v + u]!.columns.skyBorder;
    if (child) return child.get(key(half, x - u * half, z - v * half))!;
    // Terrain slices without a bake have their own padded ground sample.
    if (!terrain) {
      terrain = createColumns(side, 1);
      terrain.ground.set(job.rim.heights);
      fillProfiles(terrain, floor);
    }
    return paddedColumn(terrain, Math.floor(x / cell), Math.floor(z / cell));
  });
}

/** Returns 0 if the cell is blocked, 1 if open under roof, 2 if open to sky. */
const cellSkyState = (
  colSolids: Columns['solids'][number],
  colSpans: Stack,
  cy: number,
): 0 | 1 | 2 => {
  const yLow = 2 * cy;
  const yHigh = yLow + 2;
  let open = true;
  for (let i = 0; i < colSolids.length; i += 1) {
    const r = colSolids[i]!;
    if (r.high >> 1 > cy) {
      open = false;
      if (r.low < yHigh) return 0;
    }
  }
  for (let i = 0; i < colSpans.length; i += 1) {
    const r = colSpans[i]!;
    if (r.high > yLow) {
      open = false;
      if (r.low < yHigh) return 0;
    }
  }
  return open ? 2 : 1;
};

/** Sky access and rain cover at a corner, in blocks from the tile centre along X and Z. */
const sampleCornerSky = (
  sample: Sample,
  floorTick: number,
  half: number,
  x: number,
  y: number,
  z: number,
  normal: Normal,
) => {
  const [nx, ny, nz] = normal;
  // The normal fixes one axis. Coincident samples on a half-block edge have equal weight.
  const x0 = Math.floor(x + half + (nx || -1) * 0.25);
  const x1 = Math.floor(x + half + (nx || 1) * 0.25);
  const y0 = Math.floor(y + (ny || -1) * 0.25);
  const y1 = Math.floor(y + (ny || 1) * 0.25);
  const z0 = Math.floor(z + half + (nz || -1) * 0.25);
  const z1 = Math.floor(z + half + (nz || 1) * 0.25);
  let access = 0;
  let rain = 0;
  let count = 0;
  for (let cz = z0; cz <= z1; cz += 1) {
    for (let cx = x0; cx <= x1; cx += 1) {
      const { solids, spans, sky } = sample(cx, cz);
      for (let cy = y0; cy <= y1; cy += 1) {
        // Rock continues below the stored profiles, as it does in the leaf volume.
        if (2 * (cy + 1) <= floorTick) continue;
        const state = cellSkyState(solids, spans, cy);
        if (state === 0) continue;
        access += sky;
        rain += state - 1;
        count += 1;
      }
    }
  }
  if (count === 0) return { sky: 0, rain: 0 };
  return {
    sky: Math.round(access / count) / 255,
    rain: Number(rain * 2 >= count),
  };
};

const columnBlocksRay = (
  colSolids: Columns['solids'][number],
  colSpans: Stack,
  height: number,
): boolean => {
  for (let i = 0; i < colSpans.length; i += 1) {
    const r = colSpans[i]!;
    if (height >= r.low && height < r.high) return true;
  }
  for (let i = 0; i < colSolids.length; i += 1) {
    const r = colSolids[i]!;
    if (r.low <= height && height < r.high) return true;
  }
  return false;
};

/** Whether nothing of a column between a lamp and a point stands into the straight way. */
const seesLight = (
  { cell, originX, originZ }: MeshSpec,
  { side, solids }: Columns,
  spans: readonly Stack[],
  light: Light,
  x: number,
  y: number,
  z: number,
): boolean => {
  const dx = x - light.x - 0.5;
  const dz = z - light.z - 0.5;
  const dy = 2 * y - light.y - 1;
  const steps = Math.ceil((2 * Math.max(Math.abs(dx), Math.abs(dz))) / cell);
  const ownX = Math.floor((light.x - originX) / cell);
  const ownZ = Math.floor((light.z - originZ) / cell);
  for (let step = 1; step < steps; step += 1) {
    const share = step / steps;
    const cx = Math.floor((light.x + 0.5 + dx * share - originX) / cell);
    const cz = Math.floor((light.z + 0.5 + dz * share - originZ) / cell);
    if (cx < 0 || cx >= side || cz < 0 || cz >= side || (cx === ownX && cz === ownZ)) continue;
    const at = cz * side + cx;
    if (columnBlocksRay(solids[at]!, spans[at]!, light.y + 1 + dy * share)) return false;
  }
  return true;
};

/** `columns` carry what stands on the parent; `lights` are all that reach into the tile. */
export const reducedBake = (
  spec: MeshSpec,
  columns: Columns,
  lights: readonly Light[],
  border: ReadonlyMap<number, SkyColumn>,
): Bake => {
  const { cell, blockMeters, originX, originZ } = spec;
  const width = columns.side * cell;
  const half = width / 2;
  const decay = Math.max(1, Math.round(blockMeters));
  const spans = columns.spans.map(standing);
  const sample: Sample = (x, z) => {
    if (x < 0 || z < 0 || x >= width || z >= width) return border.get(key(width, x, z))!;
    const at = columnAt(columns, Math.floor(x / cell), Math.floor(z / cell));
    return { sky: columns.sky[at]!, solids: columns.solids[at]!, spans: spans[at]! };
  };
  /** The strongest lamp at a point in blocks; a lamp fills its cell. */
  const lampsAt = (x: number, y: number, z: number, out: readonly number[]): number => {
    let best = 0;
    for (let i = 0; i < lights.length; i += 1) {
      const light = lights[i]!;
      const dx = Math.abs(x - light.x - 0.5) - 0.5;
      const dy = Math.abs(y - light.y / 2 - 0.5) - 0.5;
      const dz = Math.abs(z - light.z - 0.5) - 0.5;
      const far = (dx > 0 ? dx : 0) + (dy > 0 ? dy : 0) + (dz > 0 ? dz : 0);
      const level = LEVELS - decay * far;
      if (
        level > best &&
        seesLight(spec, columns, spans, light, x + out[0]! / 2, y + out[1]! / 2, z + out[2]! / 2)
      )
        best = level;
    }
    return best;
  };
  return createBake((corners, at, normal) => {
    const x = corners[at]! / blockMeters;
    const y = corners[at + 1]! / blockMeters;
    const z = corners[at + 2]! / blockMeters;
    const level = lampsAt(originX + half + x, y, originZ + half + z, normal);
    return {
      light: packing.decode(packing.encode(0, 0, 0, Math.round(level * SUBDIVISIONS))),
      ...sampleCornerSky(sample, spec.floorTick, half, x, y, z, normal),
    };
  });
};
