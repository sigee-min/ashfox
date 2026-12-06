import type { WorldCompiledPlacement, WorldCompiledPlinth } from '../contract';
import { sampleVoxelColumnElevation } from '../noise';

const sampleCornerPerimeterFloor = (
  p: WorldCompiledPlacement,
  lxSign: -1 | 1,
  lzSign: -1 | 1,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): number => {
  const rad = (p.facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const hw = p.footprint[0] * 0.5;
  const hd = p.footprint[1] * 0.5;
  let minH = p.padElevation;
  const sampleAt = (lx: number, lz: number) => {
    const wx = p.position[0] + c * lx + s * lz;
    const wz = p.position[2] - s * lx + c * lz;
    minH = Math.min(minH, sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, wx, wz));
  };
  for (const pad of [0.5, 1.0, 1.5]) {
    sampleAt(lxSign * (hw + pad), lzSign * (hd + pad));
    sampleAt(lxSign * hw * 0.5, lzSign * (hd + pad));
    sampleAt(lxSign * (hw + pad), lzSign * hd * 0.5);
  }
  return Math.min(p.padElevation - 0.75, minH - 0.6);
};

const compileSinglePlinth = (
  p: WorldCompiledPlacement,
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): WorldCompiledPlinth => {
  const topY = p.padElevation;
  const c0 = sampleCornerPerimeterFloor(p, -1, -1, heights, gridSize, size, chunkSize);
  const c1 = sampleCornerPerimeterFloor(p, 1, -1, heights, gridSize, size, chunkSize);
  const c2 = sampleCornerPerimeterFloor(p, 1, 1, heights, gridSize, size, chunkSize);
  const c3 = sampleCornerPerimeterFloor(p, -1, 1, heights, gridSize, size, chunkSize);
  const cornerBottoms: readonly [number, number, number, number] = [c0, c1, c2, c3];
  const subVols = p.subterraneanVolumes;
  const basementFloorY =
    subVols && subVols.length > 0 ? Math.min(...subVols.map((v) => v.minY)) : undefined;
  return {
    alias: p.alias,
    center: [p.position[0], p.position[2]],
    facingDeg: p.facingDeg,
    footprint: p.footprint,
    topY,
    bottomY:
      basementFloorY !== undefined
        ? Math.min(c0, c1, c2, c3, basementFloorY)
        : Math.min(c0, c1, c2, c3),
    cornerBottoms,
    ...(basementFloorY !== undefined ? { hasBasement: true, basementFloorY } : {}),
  };
};

/** Computes per-building stone foundation plinth / retaining skirt depths against quantized terrain. */
export const compileVillagePlinths = (
  placements: readonly WorldCompiledPlacement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledPlinth[] =>
  placements.map((p) => compileSinglePlinth(p, heights, gridSize, size, chunkSize));
