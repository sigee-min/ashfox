import assert from 'node:assert/strict';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { hashSeed01 } from '../../src/compiler/structure/interior/seed';
import {
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import {
  DIRS_4,
  isCellBlockedAt,
  propSpanY,
  resolveZoneRect,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
} from '../../src/compiler/structure/interior/zoneRect';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
export const referenceFallbackPlacement = (
  spec: InteriorPropSpec,
  room: InteriorRoomInput,
  occupied: OccupiedMap,
  stairCells: ReadonlyOccupiedMap,
): {
  readonly placement: readonly [number, number] | undefined;
  readonly candidates: readonly [number, number, number][];
} => {
  const bounds = resolveZoneRect(room, spec.zone_id);
  const span = propSpanY(spec);
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[2])];
  const candidates: [number, number, number][] = [];
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      if (!propFitsBounds(spec, x, z, bounds)) continue;
      const coords = propFootprintCoords(spec, x, z, bounds);
      const blocked = coords.some(([cx, cz]) => {
        const k = packCellKey(cx, cz);
        return isCellBlockedAt(stairCells, k, span) || isCellBlockedAt(occupied, k, span);
      });
      if (blocked) continue;
      // The profile fixture faces south and has one front approach.
      if (spec.profile?.access.length)
        assert.deepEqual([spec.facing, spec.profile.access], ['south', ['north']]);
      const hasOpen = (spec.profile?.access.length ? [[0, 1] as const] : DIRS_4).some(
        ([dx, dz]) => {
          const [nx, nz] = [x + dx, z + dz];
          if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) return false;
          return !isCellBlockedAt(occupied, packCellKey(nx, nz), span);
        },
      );
      const pen = spec.profile?.access.length ? (hasOpen ? 0 : 120) : hasOpen ? 0 : 25;
      const dist =
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        pen +
        hashSeed01(room.seed, `${spec.id}:${x},${z}`) * 0.1;
      candidates.push([dist, x, z]);
    }
  }
  candidates.sort((a, b) => a[0] - b[0]);
  return {
    placement: candidates.length > 0 ? [candidates[0]![1], candidates[0]![2]] : undefined,
    candidates,
  };
};
