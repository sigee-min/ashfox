import type {
  WorldPlacementBasement,
  WorldPlacementFrame,
  WorldStructureRef,
  WorldSubterraneanSocket,
} from '../contract';

import { placementWorldDirection, placementWorldPoint } from '../footprint';

/** Computes world-space basement AABBs for a placed structure. */
export const buildPlacementBasements = (
  alias: string,
  footprint: readonly [number, number],
  structureRef: WorldStructureRef | undefined,
  frame: WorldPlacementFrame,
  padElevation: number,
): readonly WorldPlacementBasement[] => {
  const out: WorldPlacementBasement[] = [];
  const [x, y, z] = frame.position;
  const { facingDeg } = frame;
  for (const v of structureRef?.subterraneanVolumes ?? []) {
    const lcx = (v.min[0] + v.max[0]) * 0.5;
    const lcz = (v.min[2] + v.max[2]) * 0.5;
    const [cx, , cz] = placementWorldPoint(frame, [lcx, 0, lcz]);
    out.push({
      alias,
      center: [cx, cz],
      facingDeg,
      halfExtents: [
        Math.max(0.5, (v.max[0] - v.min[0]) * 0.5),
        Math.max(0.5, (v.max[2] - v.min[2]) * 0.5),
      ],
      minY: y + v.min[1],
      maxY: y + v.max[1],
    });
  }
  if (out.length === 0 && y < padElevation - 0.5) {
    out.push({
      alias,
      center: [x, z],
      facingDeg,
      halfExtents: [footprint[0] * 0.5, footprint[1] * 0.5],
      minY: y,
      maxY: padElevation,
    });
  }
  return out;
};

/** Computes world-space subterranean docking sockets for a placed structure. */
export const buildPlacementSubSockets = (
  alias: string,
  structureRef: WorldStructureRef | undefined,
  frame: WorldPlacementFrame,
): readonly WorldSubterraneanSocket[] => {
  const socks = structureRef?.subterraneanSockets;
  if (!socks?.length) return [];
  return socks.map((sk) => {
    const [nx, , nz] = placementWorldDirection(frame, sk.normal);
    return {
      placementAlias: alias,
      id: sk.id,
      position: placementWorldPoint(frame, sk.position),
      outwardDir: [nx, nz],
    };
  });
};
