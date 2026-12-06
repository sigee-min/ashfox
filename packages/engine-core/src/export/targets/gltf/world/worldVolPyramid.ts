import type { WorldProduct } from '../../../../compiler/world/contract';
import { columnGridIndex } from './worldColumns';
import {
  buildChunkVoxelVolume,
  clearVoxelLocal,
  getLayerLocal,
  getSubVoxelEntryLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';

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

const sampleMacroLayerAt = (
  vol0: ChunkVoxelVolume,
  vx: number,
  vy: number,
  vz: number,
): readonly [boolean, number] => {
  const l = getLayerLocal(vol0, vx, vy, vz);
  if (l >= 0) return [l >= 44, l];
  const sv = getSubVoxelEntryLocal(vol0, vx, vy, vz);
  if (sv && sv.kind !== 'carpet' && sv.kind !== 'vine') return [true, sv.layer];
  return [false, -1];
};

const sampleMacroCellStats = (
  vol0: ChunkVoxelVolume,
  x0: number,
  y0: number,
  z0: number,
  f: number,
): readonly [number, number, number, number] => {
  let [archVotes, archBest, terrainVotes, terrainBest] = [0, -1, 0, -1];
  for (let dz = 0; dz < f; dz += 1) {
    for (let dx = 0; dx < f; dx += 1) {
      for (let dy = 0; dy < f; dy += 1) {
        const [isArch, l] = sampleMacroLayerAt(vol0, x0 + dx, y0 + dy, z0 + dz);
        if (l < 0) continue;
        if (isArch) {
          archVotes += 1;
          archBest = l;
        } else {
          terrainVotes += 1;
          terrainBest = l;
        }
      }
    }
  }
  return [archVotes, archBest, terrainVotes, terrainBest];
};

const pickMacroLayer = (
  vol0: ChunkVoxelVolume,
  x0: number,
  y0: number,
  z0: number,
  f: number,
): number => {
  const [archVotes, archBest, terrainVotes, terrainBest] = sampleMacroCellStats(
    vol0,
    x0,
    y0,
    z0,
    f,
  );
  if (archVotes >= Math.max(1, Math.floor(f * 0.5))) return archBest;
  return terrainVotes >= 1 ? terrainBest : -1;
};

const poolMacroColumn = (
  vol0: ChunkVoxelVolume,
  out: ChunkVoxelVolume,
  cx: number,
  cz: number,
  factor: number,
): void => {
  const isBorder = cx === 0 || cx === out.n - 1 || cz === 0 || cz === out.n - 1;
  for (let ly = 0; ly < out.height; ly += 1) {
    const l = pickMacroLayer(vol0, cx * factor, ly * factor, cz * factor, factor);
    if (l >= 0) {
      setVoxelLocal(out, cx, ly, cz, l);
    } else if (!isBorder) {
      clearVoxelLocal(out, cx, ly, cz);
    }
  }
};

/** Pools `vol0` (`1m`) into `2×2×2` (`LOD1`) or `4×4×4` (`LOD2`) unified terrain+architecture blocks. */
export const downsampleChunkVolume = (
  vol0: ChunkVoxelVolume,
  scratch: ChunkColumnScratch,
  product: WorldProduct,
  factor: number,
): ChunkVoxelVolume => {
  const n = Math.max(1, Math.floor(vol0.n / factor));
  const stepM = vol0.stepM * factor;
  const maxY = vol0.minY + vol0.height * vol0.stepM;
  const out = buildChunkVoxelVolume(product, scratch, vol0.originX, vol0.originZ, n, stepM, 1, {
    minY: vol0.minY,
    maxY,
  });
  for (let cz = 0; cz < n; cz += 1) {
    for (let cx = 0; cx < n; cx += 1) poolMacroColumn(vol0, out, cx, cz, factor);
  }
  propagateVolumeSkyLight(out, product);
  return out;
};
