import { isOpeningCell } from '../openingIndex';
import type { IntVec3 } from '../../../project/structure/contract';
import { containsRoomAir } from './roomMask';
import type { StructureRoomMeta } from '../contract';
import { type InteriorOpeningSpan } from './contract';

interface SafeCorbelPartition {
  readonly safe: readonly IntVec3[];
  readonly blocked: readonly IntVec3[];
}

/** Guards exterior corbels against penetrating enclosed interior rooms or openings. */
export const filterSafeExteriorCorbels = (
  candidates: readonly IntVec3[],
  rooms: readonly Pick<StructureRoomMeta, 'from' | 'to' | 'enclosed'>[],
  openings: readonly InteriorOpeningSpan[] = [],
): SafeCorbelPartition => {
  const safe: IntVec3[] = [];
  const blocked: IntVec3[] = [];
  for (const cell of candidates) {
    if (
      isOpeningCell(openings, ...cell) ||
      rooms.some((room) => room.enclosed && containsRoomAir(room, ...cell))
    ) {
      blocked.push(cell);
    } else {
      safe.push(cell);
    }
  }
  return { safe, blocked };
};
