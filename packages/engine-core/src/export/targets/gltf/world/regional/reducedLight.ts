/**
 * The light of a parent mesh, reduced from that of the finest tiles: lamps fall off with distance
 * as block light does and stop at the ground and at what stands on it, and sky is sampled as the
 * finest tiles sample it, from the cells of one block around a corner.
 */
import { appendLightRgba } from '../../../../../lighting/voxelBounce';
import { createCornerPacking } from '../../../../../lighting/cornerPacking';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/lightBake';
import { createBake, type Bake } from './bake';
import type { MeshSpec } from './faces';
import { standing, type Stack } from './spans';
import { COLUMN_FLAG, type Columns, type Light } from './types';
import { SKY_FLOOR, SKY_STEP } from './volume';

const { blockLightLevels: LEVELS, blockLightSubdivisions: SUBDIVISIONS } = WORLD_LIGHT_BAKE;
const packing = createCornerPacking(WORLD_LIGHT_BAKE);

type Normal = readonly [number, number, number];

/** Sky kept under cover: it floods in from the nearest column of this layer that `open` names. */
const floodedSky = (cell: number, side: number, open: (at: number, y: number) => boolean) => {
  /** Columns a covered cell can be away from the open air that still lights it. */
  const reach = Math.ceil(LEVELS / SKY_STEP / cell);
  const gap = (block: number, at: number) =>
    Math.max(at * cell - block, block - (at * cell + cell - 1), 0);
  return (bx: number, y: number, bz: number): number => {
    let away = Infinity;
    const [cx, cz] = [Math.floor(bx / cell), Math.floor(bz / cell)];
    for (let z = Math.max(0, cz - reach); z <= Math.min(side - 1, cz + reach); z += 1) {
      for (let x = Math.max(0, cx - reach); x <= Math.min(side - 1, cx + reach); x += 1) {
        if (open(z * side + x, y)) away = Math.min(away, gap(bx, x) + gap(bz, z));
      }
    }
    const level = Math.max(0, LEVELS - SKY_STEP * away);
    return SKY_FLOOR + Math.round((level * (255 - SKY_FLOOR)) / LEVELS);
  };
};

/** Sky access and rain cover at a corner, in blocks from the tile centre along X and Z. */
const skySampler = (cell: number, { side, solids }: Columns, spans: readonly Stack[]) => {
  const half = (side * cell) / 2;
  const known = new Map<number, number>();
  /** Ground fills whole block layers, as in the volume of a finest tile. */
  const buried = (at: number, y: number): boolean =>
    solids[at]!.some((r) => r.high >> 1 > y && r.low < 2 * y + 2);
  /** Whether nothing stands in the column at or above the block layer `y`. */
  const open = (at: number, y: number): boolean =>
    !solids[at]!.some((r) => r.high >> 1 > y) && !spans[at]!.some(({ high }) => high > 2 * y);
  const flooded = floodedSky(cell, side, open);
  /** The sky of the cell of one block, or -1 where it is filled. Past the tile the sky is open. */
  const cellSky = (bx: number, y: number, bz: number): number => {
    const [x, z] = [Math.floor(bx / cell), Math.floor(bz / cell)];
    if (x < 0 || x >= side || z < 0 || z >= side) return 255;
    const at = z * side + x;
    if (open(at, y)) return 255;
    if (buried(at, y)) return -1;
    if (spans[at]!.some(({ low, high }) => low < 2 * y + 2 && high > 2 * y)) return -1;
    const key = ((y + 32768) * side * cell + bz) * side * cell + bx;
    let sky = known.get(key);
    if (sky === undefined) known.set(key, (sky = flooded(bx, y, bz)));
    return sky;
  };
  return cornerSky(half, cellSky);
};

const cornerSky =
  (half: number, cellSky: (x: number, y: number, z: number) => number) =>
  (x: number, y: number, z: number, normal: Normal) => {
    const [nx, ny, nz] = normal;
    // The normal fixes one axis. Coincident samples on a half-block edge have equal weight.
    const x0 = Math.floor(x + half + (nx || -1) * 0.25);
    const x1 = Math.floor(x + half + (nx || 1) * 0.25);
    const y0 = Math.floor(y + (ny || -1) * 0.25);
    const y1 = Math.floor(y + (ny || 1) * 0.25);
    const z0 = Math.floor(z + half + (nz || -1) * 0.25);
    const z1 = Math.floor(z + half + (nz || 1) * 0.25);
    let [access, rain, count] = [0, 0, 0];
    for (let cz = z0; cz <= z1; cz += 1) {
      for (let cy = y0; cy <= y1; cy += 1) {
        for (let cx = x0; cx <= x1; cx += 1) {
          const sky = cellSky(cx, cy, cz);
          if (sky < 0) continue;
          access += sky;
          rain += Number(sky === 255);
          count += 1;
        }
      }
    }
    if (count === 0) return { sky: 0, rain: 0 };
    return { sky: Math.round(access / count) / 255, rain: Number(rain * 2 >= count) };
  };

// On continuous bare terrain every exposed face touches air at each corner. Buried
// samples are ignored and all remaining samples see open sky, including at tile edges.
const daylight = { light: 0, sky: 1, rain: 1 };
const bareBake: Bake = { corner: () => daylight, classOf: () => 1, append: appendLightRgba };

/** `columns` carry what stands on the parent; `lights` are all that reach into the tile. */
export const reducedBake = (spec: MeshSpec, columns: Columns, lights: readonly Light[]): Bake => {
  if (
    lights.length === 0 &&
    columns.spans.every(
      (stack, at) =>
        !stack.length &&
        columns.solids[at]!.length === 1 &&
        columns.solids[at]![0]!.low === spec.floorTick &&
        !(columns.flags[at]! & COLUMN_FLAG.empty),
    )
  )
    return bareBake;
  const { cell, blockMeters, originX, originZ } = spec;
  const { side } = columns;
  const half = (side * cell) / 2;
  const decay = Math.max(1, Math.round(blockMeters));
  const spans = columns.spans.map(standing);
  const skyAt = skySampler(cell, columns, spans);
  const column = (from: number, at: number) => Math.floor((at - from) / cell);
  /** Whether nothing of a column between a lamp and a point stands into the straight way. */
  const sees = (light: Light, x: number, y: number, z: number): boolean => {
    const [dx, dz] = [x - light.x - 0.5, z - light.z - 0.5];
    const dy = 2 * y - light.y - 1;
    const steps = Math.ceil((2 * Math.max(Math.abs(dx), Math.abs(dz))) / cell);
    const [ownX, ownZ] = [column(originX, light.x), column(originZ, light.z)];
    for (let step = 1; step < steps; step += 1) {
      const share = step / steps;
      const cx = column(originX, light.x + 0.5 + dx * share);
      const cz = column(originZ, light.z + 0.5 + dz * share);
      if (cx < 0 || cx >= side || cz < 0 || cz >= side || (cx === ownX && cz === ownZ)) continue;
      const at = cz * side + cx;
      const height = light.y + 1 + dy * share;
      const filled = spans[at]!.some(({ low, high }) => height >= low && height < high);
      if (columns.solids[at]!.some((r) => r.low <= height && height < r.high) || filled)
        return false;
    }
    return true;
  };
  /** The strongest lamp at a point in blocks; a lamp fills its cell. */
  const lampsAt = (x: number, y: number, z: number, out: readonly number[]): number =>
    lights.reduce((best, light) => {
      const away = (at: number, from: number) => Math.max(0, Math.abs(at - from - 0.5) - 0.5);
      const far = away(x, light.x) + away(y, light.y / 2) + away(z, light.z);
      const level = LEVELS - decay * far;
      const [ax, ay, az] = [x + out[0]! / 2, y + out[1]! / 2, z + out[2]! / 2];
      return level > best && sees(light, ax, ay, az) ? level : best;
    }, 0);
  return createBake((corners, at, normal) => {
    const x = corners[at]! / blockMeters;
    const y = corners[at + 1]! / blockMeters;
    const z = corners[at + 2]! / blockMeters;
    const level = lampsAt(originX + half + x, y, originZ + half + z, normal);
    return {
      light: packing.decode(packing.encode(0, 0, 0, Math.round(level * SUBDIVISIONS))),
      ...skyAt(x, y, z, normal),
    };
  });
};
