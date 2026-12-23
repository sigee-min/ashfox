/**
 * The light of a parent mesh, reduced from that of the finest tiles: lamps fall off with distance
 * as block light does, without walls in the way, and ground under a cover sees less sky.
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
  /** The strongest lamp at a point in blocks; a lamp fills its cell. */
  const lampsAt = (x: number, y: number, z: number): number =>
    lights.reduce((best, light) => {
      const away = (at: number, from: number) => Math.max(0, Math.abs(at - from - 0.5) - 0.5);
      const far = away(x, light.x) + away(y, light.y / 2) + away(z, light.z);
      return Math.max(best, LEVELS - decay * far);
    }, 0);
  return createBake((corners, at, normal) => {
    const [x, y, z] = [0, 1, 2].map((axis) => corners[at + axis]! / blockMeters);
    // The column the face looks into, and whether a cover hangs over this height there.
    const column = (axis: number, p: number) => Math.floor((p + half + normal[axis]! * 0.5) / cell);
    const [cx, cz] = [column(0, x!), column(2, z!)];
    const inside = cx >= 0 && cx < side && cz >= 0 && cz < side;
    const under = inside && 2 * y! < columns.top[cz * side + cx]!;
    const share = under ? columns.cover[cz * side + cx]! : 0;
    const level = lampsAt(originX + half + x!, y!, originZ + half + z!);
    return {
      light: packing.decode(packing.encode(0, 0, 0, Math.round(level * SUBDIVISIONS))),
      sky: 1 - (share / 255) * (1 - SKY_FLOOR / 255),
      rain: Number(share < 128),
    };
  });
};
