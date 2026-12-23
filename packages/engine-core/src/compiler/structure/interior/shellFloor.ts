/** Lays a floor profile cell by cell over a footprint. */
import { SUBVOXEL_UNITS_PER_BLOCK, type InteriorRoomInput, type SubVoxelBoxIR } from '../contract';
import { packCellKey } from '../tiles';
import { paintBox, partBoxes, type ProfilePaint } from './profileShell';
import type { InteriorProfile } from './contract';
import { hashSeed01, resolvePlatformRect, type ZoneFootprint } from './shellTypes';

const U = SUBVOXEL_UNITS_PER_BLOCK;

interface FloorRegionOptions {
  readonly cutMask?: ReadonlySet<number>;
  readonly idPrefix?: string;
  readonly zoneId?: string;
  readonly clipXZ?: readonly [number, number, number, number];
}

/** Collects room-floor cells owned by platform/sunken volumes or stair shafts. */
export const collectSunkenMask = (
  input: InteriorRoomInput,
  stairShaftCells: ReadonlySet<number>,
): ReadonlySet<number> => {
  const cut = new Set<number>(stairShaftCells);
  for (const vol of input.volumes) {
    if (vol.kind !== 'sunken' && vol.kind !== 'platform') continue;
    const { ox, oz, w, d } = resolvePlatformRect(input, vol);
    for (let z = oz; z < oz + d; z += 1) {
      for (let x = ox; x < ox + w; x += 1) cut.add(packCellKey(x, z));
    }
  }
  return cut;
};

export const floorBoxes = (
  profile: InteriorProfile,
  paint: ProfilePaint,
  footprint: ZoneFootprint,
  surfaceY: number,
  { cutMask, idPrefix = 'fl', zoneId, clipXZ }: FloorRegionOptions = {},
): readonly SubVoxelBoxIR[] => {
  const out: SubVoxelBoxIR[] = [];
  const [minX, minZ, maxX, maxZ] = clipXZ ?? [-Infinity, -Infinity, Infinity, Infinity];
  for (let z = footprint.z0; z <= footprint.z1; z += 1) {
    for (let x = footprint.x0; x <= footprint.x1; x += 1) {
      if (cutMask?.has(packCellKey(x, z))) continue;
      const variant = Math.floor(hashSeed01(x * 73 + z * 137, 'floor') * 840);
      for (const box of partBoxes(profile.parts, [U, 0, U], variant)) {
        const [u0, y0, v0, u1, y1, v1] = box.at;
        const [x0, x1] = [Math.max(minX, x * U + u0), Math.min(maxX, x * U + u1)];
        const [z0, z1] = [Math.max(minZ, z * U + v0), Math.min(maxZ, z * U + v1)];
        if (x1 <= x0 || z1 <= z0) continue;
        const bounds = [x0, surfaceY + y0, z0, x1, surfaceY + y1, z1] as const;
        out.push(
          paintBox(box, bounds, paint, {
            id: `${idPrefix}_${x}_${z}_${box.key}`,
            tag: `floor_${profile.name}`,
            fixture: 'trim',
            odd: Boolean((x + z) & 1),
            ...(zoneId ? { zone: zoneId } : {}),
          }),
        );
      }
    }
  }
  return out;
};
