import { hangingEmissions } from '../../../../../../library/sdk/language/interior';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { columnGridIndex, PORTAL_OR_SKYLIGHT_FLAG, type ChunkColumnScratch } from './worldColumns';
import {
  clearVoxelLocal,
  inVolume,
  voxelIndex,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkLeafVolume } from './worldLeafVolume';
import { buildChunkVoxelVolume } from './worldVolumeStamp';

const HORIZON_DIRS: readonly (readonly [number, number])[] = Array.from({ length: 8 }, (_, k) => [
  Math.cos((k * Math.PI) / 4),
  Math.sin((k * Math.PI) / 4),
]);

const sampleHfBilinear = (hf: WorldProduct['heightfield'], wx: number, wz: number): number => {
  const gs = hf.gridSize;
  const gx = Math.max(0, Math.min(gs - 1, ((wx + hf.size * 0.5) / hf.size) * (gs - 1)));
  const gz = Math.max(0, Math.min(gs - 1, ((wz + hf.size * 0.5) / hf.size) * (gs - 1)));
  const [x0, z0] = [Math.floor(gx), Math.floor(gz)];
  const [x1, z1] = [Math.min(gs - 1, x0 + 1), Math.min(gs - 1, z0 + 1)];
  const [tx, tz] = [gx - x0, gz - z0];
  const h00 = hf.heights[z0 * gs + x0]!;
  const h10 = hf.heights[z0 * gs + x1]!;
  const h01 = hf.heights[z1 * gs + x0]!;
  const h11 = hf.heights[z1 * gs + x1]!;
  return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
};

const horizonApertureAt = (
  hf: WorldProduct['heightfield'],
  wx: number,
  wz: number,
  y: number,
): number => {
  let sum = 0;
  for (let i = 0; i < HORIZON_DIRS.length; i += 1) {
    const [dx, dz] = HORIZON_DIRS[i]!;
    const e4 = Math.max(0, sampleHfBilinear(hf, wx + dx * 4, wz + dz * 4) - y) / 4;
    const e10 = Math.max(0, sampleHfBilinear(hf, wx + dx * 10, wz + dz * 10) - y) / 10;
    const slope = Math.max(e4, e10);
    const sinElev = slope / Math.hypot(1, slope);
    sum += Math.max(0.25, Math.min(1, 1 - sinElev * 0.72));
  }
  return sum / HORIZON_DIRS.length;
};

const seedColumnSky = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  px: number,
  pz: number,
): void => {
  const s = vol.stride;
  const h = vol.height;
  const hf = product.heightfield;
  const wx = vol.originX + (px - 0.5) * vol.stepM;
  const wz = vol.originZ + (pz - 0.5) * vol.stepM;
  const gIdx = columnGridIndex(hf, wx, wz);
  const hfSky = hf.skylight && gIdx < hf.skylight.length ? hf.skylight[gIdx]! : 1;
  const ap = horizonApertureAt(hf, wx, wz, vol.colTops[pz * s + px]!);
  let sky = Math.max(56, Math.min(255, Math.round(Math.max(0.22, hfSky * ap) * 255)));
  const base = (pz * s + px) * h;
  for (let ly = h - 1; ly >= 0; ly -= 1) {
    if (vol.layers[base + ly] !== 0) {
      sky = 56;
      vol.skyLight[base + ly] = 56;
    } else {
      vol.skyLight[base + ly] = sky;
    }
  }
};

const relaxSkyColumn = (vol: ChunkVoxelVolume, px: number, pz: number): void => {
  const s = vol.stride;
  const h = vol.height;
  const decay = 42;
  const [xM, xP] = [Math.max(0, px - 1), Math.min(s - 1, px + 1)];
  const [zM, zP] = [Math.max(0, pz - 1), Math.min(s - 1, pz + 1)];
  const [col, cXm, cXp, cZm, cZp] = [
    (pz * s + px) * h,
    (pz * s + xM) * h,
    (pz * s + xP) * h,
    (zM * s + px) * h,
    (zP * s + px) * h,
  ];
  for (let ly = h - 2; ly >= 1; ly -= 1) {
    const idx = col + ly;
    if (vol.layers[idx] !== 0) continue;
    const best = Math.max(
      vol.skyLight[idx]!,
      vol.skyLight[idx + 1]! - 12,
      vol.skyLight[idx - 1]! - 24,
      vol.skyLight[cXp + ly]! - decay,
      vol.skyLight[cXm + ly]! - decay,
      vol.skyLight[cZp + ly]! - decay,
      vol.skyLight[cZm + ly]! - decay,
    );
    if (best > vol.skyLight[idx]!) vol.skyLight[idx] = best;
  }
};

const sweepSkyColumns = (vol: ChunkVoxelVolume, reverse: boolean): void => {
  const s = vol.stride;
  for (let i = 0; i < s; i += 1) {
    const pz = reverse ? s - 1 - i : i;
    for (let j = 0; j < s; j += 1) relaxSkyColumn(vol, reverse ? s - 1 - j : j, pz);
  }
};

/** Computes 3D sky-shadow propagation into caves, overhangs, bridge arches, eaves, and alleys. */
export const propagateVolumeSkyLight = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const s = vol.stride;
  for (let pz = 0; pz < s; pz += 1) {
    for (let px = 0; px < s; px += 1) seedColumnSky(vol, product, px, pz);
  }
  for (let pass = 0; pass < 2; pass += 1) {
    sweepSkyColumns(vol, false);
    sweepSkyColumns(vol, true);
  }
};

const recordSubVote = (vol0: ChunkVoxelVolume, subKey: number, stats: Int32Array): void => {
  const sIdx = vol0.subMap.get(subKey);
  if (sIdx === undefined) return;
  const sv = vol0.subVoxels[sIdx]!;
  if (sv.kind === 'carpet' || sv.kind === 'vine') return;
  stats[0] = stats[0]! + 1;
  stats[1] = sv.layer;
  stats[4] = -1;
};

const recordMacroSolidVoxel = (
  vol0: ChunkVoxelVolume,
  idx: number,
  layer: number,
  architectureOnly: boolean,
  stats: Int32Array,
): void => {
  if (
    vol0.surfaceFlags[layer]?.architecture ||
    (architectureOnly && vol0.sharedArchitectureVoxels?.has(idx))
  ) {
    stats[0] = stats[0]! + 1;
    stats[1] = layer;
    return;
  }
  if (vol0.surface.bark.has(layer)) {
    stats[5] = stats[5]! + 1;
    stats[6] = layer;
    stats[4] = vol0.barkAxes.get(idx) ?? -1;
    return;
  }
  if (!architectureOnly) {
    stats[2] = stats[2]! + 1;
    stats[3] = layer;
  }
};

const accumulateMacroCol = (
  vol0: ChunkVoxelVolume,
  leaves: ChunkLeafVolume | undefined,
  x: number,
  y0: number,
  z: number,
  yCount: number,
  hasSub: boolean,
  architectureOnly: boolean,
  stats: Int32Array,
): void => {
  const base = ((z + 1) * vol0.stride + (x + 1)) * vol0.height + y0;
  const subBase = hasSub ? (z * vol0.n + x) * vol0.height + y0 : 0;
  for (let dy = 0; dy < yCount; dy += 1) {
    const idx = base + dy;
    if (leaves && leaves.cells[idx]! > 0) stats[7] = stats[7]! + 1;
    const v = vol0.layers[idx]!;
    if (v > 0) recordMacroSolidVoxel(vol0, idx, v - 1, architectureOnly, stats);
    else if (hasSub) recordSubVote(vol0, subBase + dy, stats);
  }
};

/**
 * Only keeps coarse bark when a macro cell is genuinely dominated by trunk wood below the canopy.
 * Thin 1m-2m trunks and branches inside crowns otherwise inflate into 2m/4m brown blocks that
 * protrude beyond the cluster-card crown outline at LOD1/LOD2.
 */
const shouldKeepCoarseBark = (barkCount: number, leafCount: number, f: number): boolean => {
  if (barkCount <= 0) return false;
  const halfCell = Math.ceil(f * f * f * 0.5);
  if (f >= 4) return leafCount === 0 && barkCount >= halfCell;
  if (leafCount > 0) return barkCount >= halfCell && barkCount > leafCount;
  return barkCount >= f;
};

const pickMacroLayer = (
  vol0: ChunkVoxelVolume,
  leaves: ChunkLeafVolume | undefined,
  x0: number,
  y0: number,
  z0: number,
  f: number,
  hasSub: boolean,
  architectureOnly: boolean,
  stats: Int32Array,
): number => {
  stats.fill(0);
  stats[1] = -1;
  stats[3] = -1;
  stats[4] = -1;
  stats[6] = -1;
  const xEnd = Math.min(vol0.n, x0 + f);
  const zEnd = Math.min(vol0.n, z0 + f);
  const yCount = Math.min(f, vol0.height - y0);
  if (yCount <= 0) return -1;
  for (let z = z0; z < zEnd; z += 1) {
    for (let x = x0; x < xEnd; x += 1) {
      accumulateMacroCol(vol0, leaves, x, y0, z, yCount, hasSub, architectureOnly, stats);
    }
  }
  if (stats[0]! >= Math.max(1, Math.floor(f * 0.5))) {
    stats[4] = -1;
    return stats[1]!;
  }
  if (shouldKeepCoarseBark(stats[5]!, stats[7]!, f)) return stats[6]!;
  stats[4] = -1;
  return stats[2]! >= 1 ? stats[3]! : -1;
};

const poolMacroColumn = (
  vol0: ChunkVoxelVolume,
  leaves: ChunkLeafVolume | undefined,
  out: ChunkVoxelVolume,
  cx: number,
  cz: number,
  factor: number,
  openingCap: number,
  hasSub: boolean,
  stats: Int32Array,
): void => {
  const isBorder = cx === 0 || cx === out.n - 1 || cz === 0 || cz === out.n - 1;
  for (let ly = 0; ly < out.height; ly += 1) {
    if (ly === openingCap) continue;
    const architectureOnly = ly > openingCap;
    const l = pickMacroLayer(
      vol0,
      leaves,
      cx * factor,
      ly * factor,
      cz * factor,
      factor,
      hasSub,
      architectureOnly,
      stats,
    );
    if (l >= 0) {
      setVoxelLocal(out, cx, ly, cz, l);
      if (stats[4]! >= 0) out.barkAxes.set(voxelIndex(out, cx + 1, ly, cz + 1), stats[4]!);
    } else if (!isBorder && !architectureOnly) {
      clearVoxelLocal(out, cx, ly, cz);
    }
  }
};

/**
 * Carries `vol0`'s block-light emitters (emitter cells and lantern sub-voxels) into the coarse
 * cells that pool them, so pooling never loses or invents an emitter.
 */
/** Records local `(cx, ly, cz)` of `vol` as an emitter cell, ignoring cells outside it. */
const markLightEmitterLocal = (vol: ChunkVoxelVolume, cx: number, ly: number, cz: number): void => {
  const [px, pz] = [cx + 1, cz + 1];
  if (inVolume(vol, px, ly, pz)) vol.lightEmitters.add(voxelIndex(vol, px, ly, pz));
};

const poolLightEmitters = (vol0: ChunkVoxelVolume, out: ChunkVoxelVolume, factor: number): void => {
  const h = vol0.height;
  for (const idx of vol0.lightEmitters) {
    const ly = idx % h;
    const col = (idx - ly) / h;
    const px = col % vol0.stride;
    const pz = (col - px) / vol0.stride;
    const [cx, cz] = [Math.floor((px - 1) / factor), Math.floor((pz - 1) / factor)];
    markLightEmitterLocal(out, cx, Math.floor(ly / factor), cz);
  }
  for (const sv of vol0.subVoxels) {
    if (sv.kind !== hangingEmissions.lantern) continue;
    markLightEmitterLocal(
      out,
      Math.floor(sv.x / factor),
      Math.floor(sv.y / factor),
      Math.floor(sv.z / factor),
    );
  }
};

/** Pools `vol0` (`1m`) into `2×2×2` (`LOD1`) or `4×4×4` (`LOD2`) unified terrain+architecture blocks. */
export const downsampleChunkVolume = (
  vol0: ChunkVoxelVolume,
  scratch: ChunkColumnScratch,
  product: WorldProduct,
  factor: number,
  leaves?: ChunkLeafVolume,
): ChunkVoxelVolume => {
  const n = Math.max(1, Math.floor(vol0.n / factor));
  const stepM = vol0.stepM * factor;
  const maxY = vol0.minY + vol0.height * vol0.stepM;
  const out = buildChunkVoxelVolume(product, scratch, vol0.originX, vol0.originZ, n, stepM, 1, {
    minY: vol0.minY,
    maxY,
    terrainFloorY: vol0.terrainFloorY,
  });
  const hasSub = vol0.subMap.size > 0;
  const stats = new Int32Array(8);
  for (let cz = 0; cz < n; cz += 1) {
    for (let cx = 0; cx < n; cx += 1) {
      const i = cz * n + cx;
      // Keep the seeded cap and admit only architecture above it.
      const openingCap =
        (scratch.flags[i]! & PORTAL_OR_SKYLIGHT_FLAG) !== 0
          ? Math.ceil((scratch.heights[i]! - out.minY) / out.stepY) - 1
          : out.height;
      poolMacroColumn(vol0, leaves, out, cx, cz, factor, openingCap, hasSub, stats);
    }
  }
  poolLightEmitters(vol0, out, factor);
  propagateVolumeSkyLight(out, product);
  return out;
};
