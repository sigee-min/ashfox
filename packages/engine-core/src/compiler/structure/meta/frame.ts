import type { CompiledAnchor, HooksDocument } from '../../../hooks/contract';
import {
  facingToNormal,
  facingToYawDegrees,
  propagateHooksTransforms,
} from '../../../hooks/transform';
import type { Vec3 } from '../../../model/identity';
import type { StructureGrid, StructureSocketMeta } from '../contract';

/**
 * The one structure output frame: X/Z centred on the footprint, Y from the ground. `.structure.json`,
 * glTF anchor nodes, `extras.ashfox.hooks` and `.hooks.json` all use it; NBT stays in grid cells.
 */
export const structureFrameOffset = (grid: StructureGrid): Vec3 =>
  Object.freeze([-grid.size[0] / 2, grid.originY ?? 0, -grid.size[2] / 2]);

/** A socket names a grid cell; its point is the cell's floor centre in the grid frame. */
const socketCellPoint = (socket: StructureSocketMeta): Vec3 =>
  Object.freeze([socket.position[0] + 0.5, socket.position[1], socket.position[2] + 0.5]);

/** Socket point in the structure output frame, shared by `.structure.json` and the hooks. */
export const socketFramePoint = (grid: StructureGrid, socket: StructureSocketMeta): Vec3 => {
  const cell = socketCellPoint(socket);
  const offset = structureFrameOffset(grid);
  return Object.freeze([cell[0] + offset[0], cell[1] + offset[1], cell[2] + offset[2]]);
};

const socketAnchor = (anchor: CompiledAnchor, socket: StructureSocketMeta): CompiledAnchor =>
  Object.freeze({
    ...anchor,
    position: socketCellPoint(socket),
    normal: facingToNormal(socket.normal),
    rotation: Object.freeze([0, facingToYawDegrees(socket.normal), 0] as const),
  });

/**
 * Resolve every socket-schema anchor (`std.entry`, `std.road`, …) from the structure's solved
 * socket, so a room/wall connector has one position in the hooks, the glb and `.structure.json`.
 */
export const resolveSocketAnchors = (
  grid: StructureGrid,
  hooks: HooksDocument | undefined,
): HooksDocument | undefined => {
  if (!hooks || grid.sockets.length === 0) return hooks;
  const sockets = new Map(grid.sockets.map((s) => [s.id, s]));
  return Object.freeze({
    ...hooks,
    anchors: Object.freeze(
      hooks.anchors.map((a) => {
        const socket = sockets.get(a.id);
        return socket ? socketAnchor(a, socket) : a;
      }),
    ),
  });
};

/** Move grid-frame hooks into the structure output frame; the only place this offset is applied. */
export const toStructureFrame = (
  grid: StructureGrid,
  hooks: HooksDocument | undefined,
): HooksDocument | undefined =>
  hooks
    ? propagateHooksTransforms(hooks, {
        postTransforms: [{ kind: 'translate', offset: structureFrameOffset(grid) }],
      })
    : hooks;
