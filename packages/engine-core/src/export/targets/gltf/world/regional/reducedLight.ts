/**
 * The light of a parent mesh, reduced from that of the finest tiles: lamps fall off with distance
 * as block light does and stop at the ground and at what stands on it, and sky is sampled as the
 * finest tiles sample it, from the cells of one block around a corner.
 */

import { createCornerPacking } from '../../../../../lighting/cornerPacking';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/lightBake';
import { createBake, type Bake } from './bake';
import type { MeshSpec } from './faces';
import { standing, type Stack } from './spans';
import { type Columns, type Light } from './types';

const { blockLightLevels: LEVELS, blockLightSubdivisions: SUBDIVISIONS } = WORLD_LIGHT_BAKE;
const packing = createCornerPacking(WORLD_LIGHT_BAKE);

type Normal = readonly [number, number, number];

/** Sky access and rain cover at a corner, in blocks from the tile centre along X and Z. */
const skySampler = (cell: number, { side, solids, sky }: Columns, spans: readonly Stack[]) => {
  const half = (side * cell) / 2;

  /** Ground fills whole block layers, as in the volume of a finest tile. */
  const buried = (at: number, y: number): boolean =>
    solids[at]!.some((r) => r.high >> 1 > y && r.low < 2 * y + 2);
  /** Whether nothing stands in the column at or above the block layer `y`. */
  const open = (at: number, y: number): boolean =>
    !solids[at]!.some((r) => r.high >> 1 > y) && !spans[at]!.some(({ high }) => high > 2 * y);
  const cellSky = (bx: number, y: number, bz: number) => {
    const x = Math.floor(bx / cell),
      z = Math.floor(bz / cell);
    if (x < 0 || x >= side || z < 0 || z >= side) return;
    const at = z * side + x;
    if (buried(at, y) || spans[at]!.some(({ low, high }) => low < 2 * y + 2 && high > 2 * y))
      return;
    return { sky: sky[at]!, rain: Number(open(at, y)) };
  };
  return cornerSky(half, cellSky);
};

const cornerSky =
  (
    half: number,
    cellSky: (x: number, y: number, z: number) => { sky: number; rain: number } | undefined,
  ) =>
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
          if (!sky) continue;
          access += sky.sky;
          rain += sky.rain;
          count += 1;
        }
      }
    }
    if (count === 0) return { sky: 0, rain: 0 };
    return { sky: Math.round(access / count) / 255, rain: Number(rain * 2 >= count) };
  };

/** `columns` carry what stands on the parent; `lights` are all that reach into the tile. */
export const reducedBake = (spec: MeshSpec, columns: Columns, lights: readonly Light[]): Bake => {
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
