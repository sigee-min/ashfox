import type { LandUseView } from '../../../../compiler/world/landUseView';
import type { WorldLandUse } from '../../../../compiler/world/contract';
import { isFloraHardExcludedLandUse } from '../../../../compiler/world/landUse';
import { worldBlockHash } from '../../../../math/blockHash';

import type { FloraSpecies } from '../../../../compiler/world/flora/contract';
export const pickSpecies = (species: readonly FloraSpecies[], u: number): FloraSpecies => {
  let total = 0;
  for (const s of species) total += s.weight;
  let acc = u * total;
  for (const s of species) {
    acc -= s.weight;
    if (acc <= 0) return s;
  }
  return species[species.length - 1]!;
};

const smoothVal2d = (wx: number, wz: number, scaleM: number, seed: number): number => {
  const [gx, gz] = [wx / scaleM, wz / scaleM];
  const [ix, iz] = [Math.floor(gx), Math.floor(gz)];
  const [tx, tz] = [gx - ix, gz - iz];
  const [sx, sz] = [tx * tx * (3 - 2 * tx), tz * tz * (3 - 2 * tz)];
  const h = (x: number, z: number) => (worldBlockHash(x, 0, z, seed) & 0xffff) / 65535;
  const [a, b, c, d] = [h(ix, iz), h(ix + 1, iz), h(ix, iz + 1), h(ix + 1, iz + 1)];
  return (a + (b - a) * sx) * (1 - sz) + (c + (d - c) * sx) * sz;
};

export const patchFbm2d = (wx: number, wz: number, wavelengthM: number, seed: number): number =>
  smoothVal2d(wx, wz, wavelengthM, seed) * 0.65 +
  smoothVal2d(wx + 13.7, wz - 9.3, wavelengthM * 0.5, seed + 409) * 0.35;

export const isUnderCanopyShade = (
  wx: number,
  wz: number,
  trees: readonly (readonly [number, number])[],
): boolean => trees.some(([tx, tz]) => (wx - tx) ** 2 + (wz - tz) ** 2 <= 30.25);

/** Smooth canopy shade factor in `[0.58, 1.0]` from nearest indexed tree centers. */
export const sampleCanopyGroundOcclusion = (
  wx: number,
  wz: number,
  trees: readonly (readonly [number, number])[],
): number => {
  let minD2 = Infinity;
  for (let i = 0; i < trees.length; i += 1) {
    const [tx, tz] = trees[i]!;
    const d2 = (wx - tx) ** 2 + (wz - tz) ** 2;
    if (d2 < minD2) minD2 = d2;
  }
  if (minD2 >= 36) return 1;
  const k = Math.max(0, Math.min(1, Math.sqrt(minD2) / 6));
  return 0.58 + 0.42 * k * k * (3 - 2 * k);
};

export const allowedFloraLandUse = (
  landUse: LandUseView,
  wx: number,
  wz: number,
  stepM: number,
): WorldLandUse | null => {
  const center = landUse.sample(wx, wz);
  if (isFloraHardExcludedLandUse(center)) return null;
  const r = 0.45 * stepM;
  for (let oz = -1; oz <= 1; oz += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      if (ox === 0 && oz === 0) continue;
      if (isFloraHardExcludedLandUse(landUse.sample(wx + ox * r, wz + oz * r))) return null;
    }
  }
  return center;
};
