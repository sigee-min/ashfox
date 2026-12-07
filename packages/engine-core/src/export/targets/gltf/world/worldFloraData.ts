import type {
  WorldBiomeId,
  WorldLandUse,
  WorldLandUseMask,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { isFloraHardExcludedLandUse, landUseAt } from '../../../../compiler/world/landUse';
import { placementLocalOffset } from '../../../../compiler/world/footprint';
import { worldBlockHash } from './worldBlockHash';
import type { FloraCellId } from './worldFloraTex';

export type FloraStratum = 'low' | 'mid' | 'tall';

export interface FloraSpecies {
  readonly cell: FloraCellId;
  readonly stratum: FloraStratum;
  readonly weight: number;
  readonly wMin: number;
  readonly wMax: number;
  readonly hMin: number;
  readonly hMax: number;
  readonly quads: 2 | 3;
  readonly tint: readonly [number, number, number];
  readonly sway: boolean;
  readonly tintByGround: boolean;
}

export interface BiomeFloraProfile {
  readonly density: number;
  readonly species: readonly FloraSpecies[];
}

const sp = (
  cell: FloraCellId,
  stratum: FloraStratum,
  weight: number,
  wMin: number,
  wMax: number,
  hMin: number,
  hMax: number,
  quads: 2 | 3,
  tint: readonly [number, number, number],
  sway = true,
  tintByGround = true,
): FloraSpecies => ({
  cell,
  stratum,
  weight,
  wMin,
  wMax,
  hMin,
  hMax,
  quads,
  tint,
  sway,
  tintByGround,
});

export const SHORELINE_PROFILE: BiomeFloraProfile = {
  density: 0.88,
  species: [
    sp('cattail_reeds', 'tall', 40, 0.94, 1.12, 1.65, 1.98, 3, [0.96, 0.98, 0.94], true, false),
    sp('double_tall_grass', 'tall', 24, 0.94, 1.12, 1.55, 1.92, 3, [1, 1, 1], true, true),
    sp('tall_grass', 'mid', 18, 0.88, 1.06, 0.8, 1.02, 3, [1, 1, 1], true, true),
    sp('short_tuft', 'low', 10, 0.82, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
    sp('giant_fern', 'tall', 8, 0.96, 1.14, 1.6, 1.92, 3, [1, 1, 1], true, true),
    sp('mossy_boulder', 'low', 4, 0.84, 1.06, 0.5, 0.72, 2, [0.94, 0.95, 0.94], false, false),
  ],
};

/** Curated low tufts, clover & wildflowers allowed on unpaved village yard grass away from paths & doors. */
export const VILLAGE_YARD_PROFILE: BiomeFloraProfile = {
  density: 0.52,
  species: [
    sp('short_tuft', 'low', 36, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
    sp('clover_patch', 'low', 28, 0.84, 0.98, 0.42, 0.64, 2, [1, 1, 1], true, true),
    sp('tall_grass', 'mid', 14, 0.88, 1.02, 0.74, 0.92, 2, [1, 1, 1], true, true),
    sp('wildflower_daisy', 'mid', 11, 0.7, 0.86, 0.64, 0.84, 2, [0.98, 0.98, 0.96], true, false),
    sp(
      'wildflower_dandelion',
      'mid',
      11,
      0.7,
      0.86,
      0.64,
      0.84,
      2,
      [0.98, 0.97, 0.94],
      true,
      false,
    ),
  ],
};

const TEMPERATE_GRASS_PROFILE: BiomeFloraProfile = {
  density: 0.86,
  species: [
    sp('tall_grass', 'mid', 42, 0.9, 1.08, 0.8, 1.04, 3, [1, 1, 1], true, true),
    sp('double_tall_grass', 'tall', 16, 0.94, 1.12, 1.55, 1.92, 3, [1, 1, 1], true, true),
    sp('short_tuft', 'low', 20, 0.84, 0.98, 0.4, 0.64, 2, [1, 1, 1], true, true),
    sp('clover_patch', 'low', 12, 0.84, 0.98, 0.42, 0.64, 2, [1, 1, 1], true, true),
    sp('wildflower_poppy', 'mid', 5, 0.72, 0.88, 0.66, 0.88, 2, [0.98, 0.96, 0.96], true, false),
    sp(
      'wildflower_cornflower',
      'mid',
      5,
      0.72,
      0.88,
      0.66,
      0.88,
      2,
      [0.96, 0.98, 1.0],
      true,
      false,
    ),
  ],
};

const TEMPERATE_FOREST_PROFILE: BiomeFloraProfile = {
  density: 0.84,
  species: [
    sp('fern', 'mid', 34, 0.92, 1.08, 0.8, 1.04, 3, [1, 1, 1], true, true),
    sp('giant_fern', 'tall', 18, 0.96, 1.14, 1.55, 1.92, 3, [1, 1, 1], true, true),
    sp('tall_grass', 'mid', 20, 0.9, 1.06, 0.78, 1.0, 3, [1, 1, 1], true, true),
    sp('clover_patch', 'low', 14, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
    sp('mushroom', 'low', 5, 0.7, 0.86, 0.44, 0.64, 2, [0.96, 0.95, 0.92], false, false),
    sp('fallen_log', 'low', 4, 0.92, 1.12, 0.48, 0.7, 2, [0.94, 0.94, 0.92], false, false),
    sp('mossy_boulder', 'low', 5, 0.84, 1.06, 0.48, 0.7, 2, [0.94, 0.95, 0.94], false, false),
  ],
};

const TROPICAL_PROFILE: BiomeFloraProfile = {
  density: 0.88,
  species: [
    sp('giant_fern', 'tall', 26, 0.96, 1.14, 1.6, 1.95, 3, [1, 1, 1], true, true),
    sp('fern', 'mid', 26, 0.92, 1.08, 0.82, 1.06, 3, [1, 1, 1], true, true),
    sp('double_tall_grass', 'tall', 18, 0.94, 1.12, 1.58, 1.94, 3, [1, 1, 1], true, true),
    sp('short_tuft', 'low', 10, 0.84, 0.98, 0.42, 0.64, 2, [1, 1, 1], true, true),
    sp('wildflower_poppy', 'mid', 10, 0.72, 0.88, 0.68, 0.9, 2, [1.0, 0.96, 0.94], true, false),
    sp('glow_frond', 'mid', 5, 0.86, 1.02, 0.78, 0.96, 2, [0.96, 1.0, 0.98], true, false),
    sp('mossy_boulder', 'low', 5, 0.84, 1.06, 0.48, 0.7, 2, [0.92, 0.95, 0.92], false, false),
  ],
};

const TUNDRA_PROFILE: BiomeFloraProfile = {
  density: 0.68,
  species: [
    sp('alpine_sedge', 'mid', 54, 0.88, 1.04, 0.68, 0.92, 3, [1, 1, 1], true, true),
    sp('short_tuft', 'low', 24, 0.84, 0.98, 0.38, 0.6, 2, [1, 1, 1], true, true),
    sp(
      'wildflower_cornflower',
      'mid',
      14,
      0.7,
      0.86,
      0.62,
      0.84,
      2,
      [0.96, 0.98, 1.0],
      true,
      false,
    ),
    sp('mossy_boulder', 'low', 8, 0.84, 1.04, 0.46, 0.68, 2, [0.92, 0.94, 0.95], false, false),
  ],
};

const SAVANNA_PROFILE: BiomeFloraProfile = {
  density: 0.74,
  species: [
    sp('double_tall_grass', 'tall', 26, 0.94, 1.12, 1.55, 1.9, 3, [0.96, 0.92, 0.74], true, false),
    sp('tall_grass', 'mid', 38, 0.9, 1.06, 0.78, 1.0, 3, [1, 1, 1], true, true),
    sp('arid_scrub', 'mid', 20, 0.86, 1.02, 0.68, 0.9, 2, [0.98, 0.94, 0.86], true, false),
    sp('short_tuft', 'low', 16, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
  ],
};

const ARID_PROFILE: BiomeFloraProfile = {
  density: 0.18,
  species: [
    sp('arid_scrub', 'mid', 72, 0.82, 0.98, 0.64, 0.88, 2, [1.0, 0.95, 0.88], true, false),
    sp('alpine_sedge', 'low', 28, 0.82, 0.96, 0.44, 0.68, 2, [1, 1, 1], true, true),
  ],
};

const FLORA_PALETTE: Readonly<Partial<Record<WorldBiomeId, BiomeFloraProfile>>> = {
  temperate_grass: TEMPERATE_GRASS_PROFILE,
  temperate_forest: TEMPERATE_FOREST_PROFILE,
  tropical_rainforest: TROPICAL_PROFILE,
  tundra: TUNDRA_PROFILE,
  savanna: SAVANNA_PROFILE,
  beach_sand: ARID_PROFILE,
  desert_sand: ARID_PROFILE,
};

const flowerDrift = (
  cell: FloraCellId,
  tint: readonly [number, number, number],
): BiomeFloraProfile => ({
  density: 0.9,
  species: [
    sp(cell, 'mid', 48, 0.72, 0.88, 0.66, 0.9, 2, tint, true, false),
    sp('tall_grass', 'mid', 34, 0.9, 1.08, 0.8, 1.02, 3, [1, 1, 1], true, true),
    sp('short_tuft', 'low', 18, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
  ],
});

const POPPY_DRIFT = flowerDrift('wildflower_poppy', [0.98, 0.96, 0.96]);
const DANDELION_DRIFT = flowerDrift('wildflower_dandelion', [0.98, 0.97, 0.94]);
const CORNFLOWER_DRIFT = flowerDrift('wildflower_cornflower', [0.96, 0.98, 1.0]);
const DAISY_DRIFT = flowerDrift('wildflower_daisy', [0.98, 0.98, 0.96]);

const CLOVER_TURF_DRIFT: BiomeFloraProfile = {
  density: 0.78,
  species: [
    sp('short_tuft', 'low', 44, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
    sp('clover_patch', 'low', 42, 0.84, 0.98, 0.42, 0.64, 2, [1, 1, 1], true, true),
    sp('wildflower_daisy', 'mid', 14, 0.7, 0.86, 0.64, 0.84, 2, [0.98, 0.98, 0.96], true, false),
  ],
};

const TALL_MEADOW_DRIFT: BiomeFloraProfile = {
  density: 0.94,
  species: [
    sp('tall_grass', 'mid', 44, 0.9, 1.08, 0.82, 1.06, 3, [1, 1, 1], true, true),
    sp('double_tall_grass', 'tall', 28, 0.94, 1.12, 1.58, 1.96, 3, [1, 1, 1], true, true),
    sp('tall_lupine', 'tall', 10, 0.9, 1.06, 1.55, 1.9, 2, [0.98, 0.98, 1.0], true, false),
    sp('short_tuft', 'low', 18, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
  ],
};

const CANOPY_FERN_DRIFT: BiomeFloraProfile = {
  density: 0.88,
  species: [
    sp('fern', 'mid', 40, 0.92, 1.08, 0.8, 1.04, 3, [1, 1, 1], true, true),
    sp('giant_fern', 'tall', 24, 0.96, 1.14, 1.58, 1.92, 3, [1, 1, 1], true, true),
    sp('tall_grass', 'mid', 16, 0.9, 1.06, 0.78, 1.0, 3, [1, 1, 1], true, true),
    sp('clover_patch', 'low', 10, 0.84, 0.98, 0.4, 0.62, 2, [1, 1, 1], true, true),
    sp('mushroom', 'low', 10, 0.7, 0.86, 0.44, 0.64, 2, [0.96, 0.95, 0.92], false, false),
  ],
};

const selectTemperateGrassDrift = (
  patchMeadow: number,
  patchFlower: number,
): BiomeFloraProfile | undefined => {
  if (patchMeadow < 0.24) return undefined;
  if (patchMeadow > 0.6) return TALL_MEADOW_DRIFT;
  if (patchMeadow > 0.38 && patchFlower > 0.66) return POPPY_DRIFT;
  if (patchMeadow > 0.38 && patchFlower > 0.54) return DANDELION_DRIFT;
  if (patchMeadow > 0.38 && patchFlower < 0.28) return CORNFLOWER_DRIFT;
  if (patchMeadow > 0.38 && patchFlower < 0.4) return DAISY_DRIFT;
  if (patchMeadow < 0.35) return CLOVER_TURF_DRIFT;
  return FLORA_PALETTE.temperate_grass!;
};

/** Selects contiguous ecological meadow/fern/wildflower drifts from ~11m patch fBM and canopy shade. */
export const selectEcologicalDrift = (
  biome: WorldBiomeId,
  patchMeadow: number,
  patchFlower: number,
  shadyCanopy: boolean,
): BiomeFloraProfile | undefined => {
  const isTemperate = biome === 'temperate_grass' || biome === 'temperate_forest';
  if (shadyCanopy && isTemperate && patchMeadow > 0.32) return CANOPY_FERN_DRIFT;
  if (biome === 'temperate_grass') return selectTemperateGrassDrift(patchMeadow, patchFlower);
  if (biome === 'temperate_forest' && patchMeadow < 0.22) return undefined;
  if (biome === 'temperate_forest' && patchMeadow < 0.32) return CLOVER_TURF_DRIFT;
  return FLORA_PALETTE[biome];
};

export interface ExclusionBox {
  readonly cx: number;
  readonly cz: number;
  readonly halfW: number;
  readonly halfD: number;
  readonly facingDeg: number;
}

const pushBoxInRange = (
  boxes: ExclusionBox[],
  originX: number,
  originZ: number,
  spanM: number,
  cx: number,
  cz: number,
  halfW: number,
  halfD: number,
  facingDeg: number,
): void => {
  const r = Math.hypot(halfW, halfD) + 1.5;
  if (
    cx + r < originX ||
    cx - r > originX + spanM ||
    cz + r < originZ ||
    cz - r > originZ + spanM
  ) {
    return;
  }
  boxes.push({ cx, cz, halfW, halfD, facingDeg });
};

const addSettlementExclusions = (
  s: WorldProduct['settlements'][number],
  add: (cx: number, cz: number, hw: number, hd: number, deg: number) => void,
): void => {
  for (const p of s.village?.plinths ?? []) {
    add(
      p.center[0],
      p.center[1],
      p.footprint[0] * 0.5 + 0.8,
      p.footprint[1] * 0.5 + 0.8,
      p.facingDeg,
    );
  }
  for (const m of s.village?.exclusionMasks ?? []) {
    if (m.kind !== 'garden' && m.kind !== 'parcel') {
      add(m.center[0], m.center[1], m.halfSize[0] + 0.5, m.halfSize[1] + 0.5, m.rotationDeg);
    }
  }
  for (const pl of s.placements) {
    add(
      pl.position[0],
      pl.position[2],
      pl.footprint[0] * 0.5 + 0.6,
      pl.footprint[1] * 0.5 + 0.6,
      pl.facingDeg,
    );
    if (pl.doorThreshold) add(pl.doorThreshold[0], pl.doorThreshold[1], 1.5, 1.5, pl.facingDeg);
  }
};

export const collectChunkExclusions = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
): readonly ExclusionBox[] => {
  const boxes: ExclusionBox[] = [];
  const add = (cx: number, cz: number, hw: number, hd: number, deg: number) =>
    pushBoxInRange(boxes, originX, originZ, spanM, cx, cz, hw, hd, deg);
  for (const b of product.bridges) {
    const deg = (Math.atan2(b.direction[0], b.direction[1]) * 180) / Math.PI;
    add(b.position[0], b.position[2], b.width * 0.5 + 1, b.span * 0.5 + 1, deg);
  }
  for (const s of product.settlements) addSettlementExclusions(s, add);
  return boxes;
};

export const insideAnyBox = (x: number, z: number, boxes: readonly ExclusionBox[]): boolean => {
  for (const box of boxes) {
    const [lx, lz] = placementLocalOffset(
      {
        position: [box.cx, 0, box.cz],
        facingDeg: box.facingDeg,
        footprint: [box.halfW * 2, box.halfD * 2],
      },
      x,
      z,
    );
    if (Math.abs(lx) <= box.halfW && Math.abs(lz) <= box.halfD) return true;
  }
  return false;
};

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

/** Picks a weighted species from a target height stratum, falling back to the full profile list. */
export const pickStratumSpecies = (
  species: readonly FloraSpecies[],
  stratum: FloraStratum,
  u: number,
): FloraSpecies => {
  let total = 0;
  for (const s of species) if (s.stratum === stratum) total += s.weight;
  if (total <= 0) return pickSpecies(species, u);
  let acc = u * total;
  let last = species[0]!;
  for (const s of species) {
    if (s.stratum !== stratum) continue;
    last = s;
    acc -= s.weight;
    if (acc <= 0) return s;
  }
  return last;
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

export const collectChunkTreeCenters = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
): readonly (readonly [number, number])[] => {
  const pad = 6;
  const out: [number, number][] = [];
  for (const s of product.scatters) {
    const [x, , z] = s.position;
    if (
      x >= originX - pad &&
      x <= originX + spanM + pad &&
      z >= originZ - pad &&
      z <= originZ + spanM + pad
    ) {
      out.push([x, z]);
    }
  }
  return out;
};

export const isUnderCanopyShade = (
  wx: number,
  wz: number,
  trees: readonly (readonly [number, number])[],
): boolean => trees.some(([tx, tz]) => (wx - tx) ** 2 + (wz - tz) ** 2 <= 30.25);

export const allowedFloraLandUse = (
  landUse: WorldLandUseMask,
  wx: number,
  wz: number,
  stepM: number,
): WorldLandUse | null => {
  const center = landUseAt(landUse, wx, wz);
  if (isFloraHardExcludedLandUse(center)) return null;
  const r = 0.8 * stepM;
  for (let oz = -1; oz <= 1; oz += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      if (ox === 0 && oz === 0) continue;
      if (isFloraHardExcludedLandUse(landUseAt(landUse, wx + ox * r, wz + oz * r))) return null;
    }
  }
  return center;
};
