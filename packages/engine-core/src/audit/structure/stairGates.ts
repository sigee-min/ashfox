import type { StructureGrid } from '../../compiler/structure/contract';

const collectInteriorGateFailures = (grid: StructureGrid, gateId: string): string[] => {
  const out: string[] = [];
  for (const r of grid.interiors ?? []) {
    const g = r.audit.hard_gates.find((h) => h.id === gateId);
    if (g && !g.passed) out.push(...(g.targets ?? [r.room_id]).map((t) => `${r.room_id}:${t}`));
  }
  return out;
};

const isCellInsideRoomXZ = (r: StructureGrid['rooms'][number], x: number, z: number): boolean =>
  x > r.from[0] && x < r.to[0] && z > r.from[2] && z < r.to[2];

const checkApproachCells = (
  stairId: string,
  cells: readonly (readonly [number, number, number])[],
  rooms: readonly StructureGrid['rooms'][number][] | null,
  canStand: (x: number, y: number, z: number) => boolean,
  isVisited: (x: number, y: number, z: number) => boolean,
  hasEntryPortal: boolean,
  blocked: Set<string>,
  disconnected: Set<string>,
): void => {
  for (const [x, y, z] of cells) {
    const outRoom = rooms !== null && !rooms.some((r) => isCellInsideRoomXZ(r, x, z));
    if (outRoom || !canStand(x, y, z)) blocked.add(`${stairId}@(${x},${y},${z})`);
    if (hasEntryPortal && !isVisited(x, y, z)) disconnected.add(stairId);
  }
};

/** Evaluates 3D voxel + interior-level stair entry/exit and door-to-stair connectivity gates. */
export const evaluateGridStairGates = (
  grid: StructureGrid,
  canStand: (x: number, y: number, z: number) => boolean,
  isVisited: (x: number, y: number, z: number) => boolean,
): {
  readonly stairEntryBlocked: readonly string[];
  readonly stairExitBlocked: readonly string[];
  readonly doorToStairDisconnected: readonly string[];
} => {
  const entryBlocked = new Set<string>(collectInteriorGateFailures(grid, 'stair_entry_blocked'));
  const exitBlocked = new Set<string>(collectInteriorGateFailures(grid, 'stair_exit_blocked'));
  const disconnected = new Set<string>(
    collectInteriorGateFailures(grid, 'door_to_stair_disconnected'),
  );
  const hasEntryPortal =
    grid.openings.some((o) => o.kind === 'door' || o.kind === 'arch') ||
    grid.sockets.some((s) => s.schema === 'std.entry');
  for (const st of grid.stairs ?? []) {
    const inRoom = st.inRoom ? grid.rooms.find((r) => r.name === st.inRoom) : undefined;
    const upperRooms = grid.rooms.filter(
      (r) => r.enclosed && r.from[1] <= st.yTo && r.to[1] > st.yTo,
    );
    checkApproachCells(
      st.id,
      st.entryCells,
      inRoom ? [inRoom] : null,
      canStand,
      isVisited,
      hasEntryPortal,
      entryBlocked,
      disconnected,
    );
    checkApproachCells(
      st.id,
      st.exitCells,
      upperRooms.length > 0 ? upperRooms : null,
      canStand,
      isVisited,
      hasEntryPortal,
      exitBlocked,
      disconnected,
    );
  }
  return {
    stairEntryBlocked: [...entryBlocked],
    stairExitBlocked: [...exitBlocked],
    doorToStairDisconnected: [...disconnected],
  };
};
