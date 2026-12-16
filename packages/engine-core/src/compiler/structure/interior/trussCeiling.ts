import { AIR_STATE } from '../../../project/structure/block';
import { defaultBlock } from '../tiles/catalog';
import { type StructureRoomMeta } from '../contract';
import { voxelAt } from '../gridQuery';
import { putVoxel } from '../ops/jigsaw';
import { describeBlockState } from '../tiles/blocks';
import { type EvalState } from '../weather/weathering';
import { type InteriorRoomInput } from './contract';
const hasUpperRoomFloorAt = (
  rooms: readonly StructureRoomMeta[],
  self: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
): boolean =>
  rooms.some(
    (r) =>
      r !== self &&
      x >= r.from[0] &&
      x <= r.to[0] &&
      z >= r.from[2] &&
      z <= r.to[2] &&
      y >= r.from[1] &&
      y <= r.to[1],
  );

const findRoofCoverY = (state: EvalState, x: number, yStart: number, z: number): number => {
  const [, h] = state.size;
  for (let y = yStart; y < h; y += 1) {
    if (voxelAt(state, x, y, z) > 0) return y;
  }
  return -1;
};

const isHangingBelowCell = (state: EvalState, x: number, yBelow: number, z: number): boolean => {
  const v = voxelAt(state, x, yBelow, z);
  if (v <= 0) return false;
  const blockState = state.states[v]!;
  const { shape } = describeBlockState(blockState);
  return (
    blockState.properties?.hanging === 'true' || shape === 'post' || blockState.descriptor.hanging
  );
};

interface TrussCeilingColumn {
  readonly x: number;
  readonly z: number;
  readonly yRoof: number;
}

const clearTrussCeilingCell = (
  state: EvalState,
  ownerPath: string,
  y: number,
  { x, z, yRoof }: TrussCeilingColumn,
  removed: Map<number, number>,
): void => {
  const value = voxelAt(state, x, y, z);
  if (value <= 0) return;
  if (!isHangingBelowCell(state, x, y - 1, z)) {
    const [w, , d] = state.size;
    const index = (y * d + z) * w + x;
    // Preserve only an unprotected solid removed by this carve, never pre-existing air.
    if (!state.protectedAir[index] && !state.customTags[index]) removed.set(index, value);
    putVoxel(state, ownerPath, [x, y, z], AIR_STATE, null, true);
    return;
  }
  const suspension = defaultBlock(state.catalog.blocks, 'suspension');
  for (let cy = y; cy < yRoof; cy += 1) {
    putVoxel(state, ownerPath, [x, cy, z], suspension, null, true);
  }
};

/** Validate every interior column before allowing any ceiling mutation. */
const planTrussCeiling = (
  state: EvalState,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
): readonly TrussCeilingColumn[] | null => {
  const y = room.to[1];
  const columns: TrussCeilingColumn[] = [];
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      if (hasUpperRoomFloorAt(rooms, room, x, y, z)) return null;
      const yRoof = findRoofCoverY(state, x, y + 1, z);
      if (yRoof < 0) return null;
      if (yRoof > y + 1) columns.push({ x, z, yRoof });
    }
  }
  return columns;
};

export const clearOpenTrussCeiling = (
  state: EvalState,
  ownerPath: string,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  input: Pick<InteriorRoomInput, 'architecture' | 'volumes'>,
  removed: Map<number, number>,
): void => {
  if (
    input.architecture.ceiling !== 'open_truss' &&
    !input.volumes.some((v) => v.kind === 'open_truss')
  ) {
    return;
  }
  const columns = planTrussCeiling(state, room, rooms);
  if (columns === null) return;
  for (const column of columns)
    clearTrussCeilingCell(state, ownerPath, room.to[1], column, removed);
};
