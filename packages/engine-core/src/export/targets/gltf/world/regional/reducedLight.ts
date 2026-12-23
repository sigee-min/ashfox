/**
 * The light of a parent mesh, reduced from that of the finest tiles: lamps fall off with distance
 * as block light does and stop at higher columns, and ground under a cover sees less sky.
 */
import { createCornerPacking } from '../../../../../lighting/cornerPacking';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/worldManifest';
import { createBake, type Bake } from './bake';
import type { MeshSpec } from './faces';
import type { Columns, Light } from './types';
import { SKY_FLOOR } from './volume';

const { blockLightLevels: LEVELS, blockLightSubdivisions: SUBDIVISIONS } = WORLD_LIGHT_BAKE;
const packing = createCornerPacking(WORLD_LIGHT_BAKE);

/** `columns` as the mesh shows them; `lights` are all that reach into the tile. */
export const reducedBake = (spec: MeshSpec, columns: Columns, lights: readonly Light[]): Bake => {
  const { cell, blockMeters, originX, originZ } = spec;
  const { side } = columns;
  const half = (side * cell) / 2;
  const decay = Math.max(1, Math.round(blockMeters));
  const column = (from: number, at: number) => Math.floor((at - from) / cell);
  /** Whether no column between a lamp and a point stands up into the straight way between them. */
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
      const covered = columns.cover[at]! >= 128 && height >= columns.base[at]!;
      if (height < columns.ground[at]! || (covered && height < columns.top[at]!)) return false;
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
    const [x, y, z] = [0, 1, 2].map((axis) => corners[at + axis]! / blockMeters);
    // The column the face looks into, and whether a cover hangs over this height there.
    const facing = (axis: number, p: number) => Math.floor((p + half + normal[axis]! * 0.5) / cell);
    const [cx, cz] = [facing(0, x!), facing(2, z!)];
    const inside = cx >= 0 && cx < side && cz >= 0 && cz < side;
    const under = inside && 2 * y! < columns.top[cz * side + cx]!;
    const share = under ? columns.cover[cz * side + cx]! : 0;
    const level = lampsAt(originX + half + x!, y!, originZ + half + z!, normal);
    return {
      light: packing.decode(packing.encode(0, 0, 0, Math.round(level * SUBDIVISIONS))),
      sky: 1 - (share / 255) * (1 - SKY_FLOOR / 255),
      rain: Number(share < 128),
    };
  });
};
