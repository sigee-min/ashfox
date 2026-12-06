import type {
  WorldPlacementBasement,
  WorldStructureRef,
  WorldSubterraneanSocket,
} from '../contract';

const rotateLocalXz = (
  rx: number,
  rz: number,
  lx: number,
  lz: number,
  facingDeg: number,
): readonly [number, number] => {
  const rad = (facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  return [rx + c * lx + s * lz, rz - s * lx + c * lz];
};

/** Computes world-space basement AABBs for a placed structure. */
export const buildPlacementBasements = (
  alias: string,
  footprint: readonly [number, number],
  structureRef: WorldStructureRef | undefined,
  rx: number,
  rz: number,
  yOffset: number,
  facingDeg: number,
  padElevation: number,
): readonly WorldPlacementBasement[] => {
  const out: WorldPlacementBasement[] = [];
  for (const v of structureRef?.subterraneanVolumes ?? []) {
    const lcx = (v.min[0] + v.max[0]) * 0.5;
    const lcz = (v.min[2] + v.max[2]) * 0.5;
    const [cx, cz] = rotateLocalXz(rx, rz, lcx, lcz, facingDeg);
    out.push({
      alias,
      center: [cx, cz],
      facingDeg,
      halfExtents: [
        Math.max(0.5, (v.max[0] - v.min[0]) * 0.5),
        Math.max(0.5, (v.max[2] - v.min[2]) * 0.5),
      ],
      minY: padElevation + yOffset + v.min[1],
      maxY: padElevation + yOffset + v.max[1],
    });
  }
  if (out.length === 0 && yOffset < -0.5) {
    out.push({
      alias,
      center: [rx, rz],
      facingDeg,
      halfExtents: [footprint[0] * 0.5, footprint[1] * 0.5],
      minY: padElevation + yOffset,
      maxY: padElevation,
    });
  }
  return out;
};

/** Computes world-space subterranean docking sockets for a placed structure. */
export const buildPlacementSubSockets = (
  alias: string,
  structureRef: WorldStructureRef | undefined,
  rx: number,
  rz: number,
  yOffset: number,
  facingDeg: number,
  padElevation: number,
): readonly WorldSubterraneanSocket[] => {
  const socks = structureRef?.subterraneanSockets;
  if (!socks?.length) return [];
  const rad = (facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  return socks.map((sk) => {
    const [wx, wz] = rotateLocalXz(rx, rz, sk.position[0], sk.position[2], facingDeg);
    const nx = c * sk.normal[0] + s * sk.normal[2];
    const nz = -s * sk.normal[0] + c * sk.normal[2];
    return {
      placementAlias: alias,
      id: sk.id,
      position: [wx, padElevation + yOffset + sk.position[1], wz],
      outwardDir: [nx, nz],
    };
  });
};
