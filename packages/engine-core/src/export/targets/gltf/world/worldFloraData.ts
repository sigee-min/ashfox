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
import { getChunkTreeCentersIndexed } from './worldTreeIndex';

export type FloraForm = 'cross' | 'double' | 'flowerbed';

export interface FloraSpecies {
  readonly cell: FloraCellId;
  readonly upperCell?: FloraCellId;
  readonly form: FloraForm;
  readonly weight: number;
  readonly sway: boolean;
  readonly tintByGround: boolean;
}

export interface BiomeFloraProfile {
  readonly density: number;
  readonly species: readonly FloraSpecies[];
}

const crossSp = (
  cell: FloraCellId,
  weight: number,
  tintByGround = true,
  sway = true,
): FloraSpecies => ({ cell, form: 'cross', weight, sway, tintByGround });

const doubleSp = (
  cell: FloraCellId,
  upperCell: FloraCellId,
  weight: number,
  tintByGround = true,
): FloraSpecies => ({
  cell,
  upperCell,
  form: 'double',
  weight,
  sway: true,
  tintByGround,
});

const bedSp = (cell: FloraCellId, weight: number, tintByGround = true): FloraSpecies => ({
  cell,
  form: 'flowerbed',
  weight,
  sway: false,
  tintByGround,
});

export const SHORELINE_PROFILE: BiomeFloraProfile = {
  density: 0.44,
  species: [
    doubleSp('cattail_reeds_lower', 'cattail_reeds_upper', 44, false),
    doubleSp('double_tall_grass_lower', 'double_tall_grass_upper', 22, true),
    crossSp('tall_grass', 16, true),
    crossSp('short_grass', 10, true),
    doubleSp('large_fern_lower', 'large_fern_upper', 8, true),
  ],
};

/** Curated low grass, clover/petal flowerbeds & single-stem flowers on unpaved village yard grass. */
export const VILLAGE_YARD_PROFILE: BiomeFloraProfile = {
  density: 0.28,
  species: [
    crossSp('short_grass', 36, true),
    bedSp('flowerbed_clover', 26, true),
    bedSp('flowerbed_petals', 14, false),
    crossSp('oxeye_daisy', 12, false),
    crossSp('dandelion', 12, false),
  ],
};

/** Weeds and wildflowers crowding the edge of a street, where feet and wheels leave them alone. */
export const STREET_VERGE_PROFILE: BiomeFloraProfile = {
  density: 0.62,
  species: [
    crossSp('short_grass', 42, true),
    crossSp('tall_grass', 18, true),
    bedSp('flowerbed_clover', 16, true),
    crossSp('dandelion', 10, false),
    crossSp('oxeye_daisy', 8, false),
    crossSp('cornflower', 6, false),
  ],
};

const TEMPERATE_GRASS_PROFILE: BiomeFloraProfile = {
  density: 0.34,
  species: [
    crossSp('short_grass', 64, true),
    crossSp('tall_grass', 22, true),
    doubleSp('double_tall_grass_lower', 'double_tall_grass_upper', 8, true),
    bedSp('flowerbed_clover', 4, true),
    crossSp('dandelion', 2, false),
  ],
};

const TEMPERATE_FOREST_PROFILE: BiomeFloraProfile = {
  density: 0.36,
  species: [
    crossSp('fern', 34, true),
    doubleSp('large_fern_lower', 'large_fern_upper', 16, true),
    crossSp('short_grass', 22, true),
    bedSp('flowerbed_clover', 12, true),
    crossSp('red_mushroom', 8, false, false),
    crossSp('brown_mushroom', 8, false, false),
  ],
};

const TROPICAL_PROFILE: BiomeFloraProfile = {
  density: 0.42,
  species: [
    crossSp('fern', 32, true),
    doubleSp('large_fern_lower', 'large_fern_upper', 26, true),
    doubleSp('double_tall_grass_lower', 'double_tall_grass_upper', 18, true),
    crossSp('short_grass', 12, true),
    crossSp('poppy', 8, false),
    crossSp('brown_mushroom', 4, false, false),
  ],
};

const TUNDRA_PROFILE: BiomeFloraProfile = {
  density: 0.28,
  species: [
    crossSp('alpine_sedge', 56, true),
    crossSp('short_grass', 26, true),
    crossSp('cornflower', 12, false),
    crossSp('brown_mushroom', 6, false, false),
  ],
};

const SAVANNA_PROFILE: BiomeFloraProfile = {
  density: 0.32,
  species: [
    crossSp('short_grass', 34, true),
    crossSp('tall_grass', 30, true),
    doubleSp('double_tall_grass_lower', 'double_tall_grass_upper', 16, true),
    crossSp('arid_scrub', 20, true),
  ],
};

const ARID_PROFILE: BiomeFloraProfile = {
  density: 0.14,
  species: [crossSp('arid_scrub', 76, true), crossSp('alpine_sedge', 24, true)],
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

const POPPY_PATCH: BiomeFloraProfile = {
  density: 0.38,
  species: [
    crossSp('poppy', 42, false),
    crossSp('short_grass', 40, true),
    crossSp('tall_grass', 12, true),
    bedSp('flowerbed_petals', 6, false),
  ],
};

const DANDELION_DAISY_PATCH: BiomeFloraProfile = {
  density: 0.38,
  species: [
    crossSp('dandelion', 26, false),
    crossSp('oxeye_daisy', 24, false),
    crossSp('short_grass', 38, true),
    bedSp('flowerbed_clover', 12, true),
  ],
};

const CORNFLOWER_ALLIUM_PATCH: BiomeFloraProfile = {
  density: 0.38,
  species: [
    crossSp('cornflower', 26, false),
    crossSp('allium', 22, false),
    crossSp('short_grass', 38, true),
    crossSp('tall_grass', 14, true),
  ],
};

const LILAC_PETAL_PATCH: BiomeFloraProfile = {
  density: 0.36,
  species: [
    doubleSp('lilac_lower', 'lilac_upper', 22, false),
    bedSp('flowerbed_petals', 28, false),
    crossSp('short_grass', 36, true),
    crossSp('tall_grass', 14, true),
  ],
};

const CLOVER_TURF_DRIFT: BiomeFloraProfile = {
  density: 0.3,
  species: [
    crossSp('short_grass', 48, true),
    bedSp('flowerbed_clover', 36, true),
    crossSp('oxeye_daisy', 16, false),
  ],
};

const TALL_MEADOW_DRIFT: BiomeFloraProfile = {
  density: 0.4,
  species: [
    crossSp('short_grass', 40, true),
    crossSp('tall_grass', 32, true),
    doubleSp('double_tall_grass_lower', 'double_tall_grass_upper', 20, true),
    doubleSp('lilac_lower', 'lilac_upper', 8, false),
  ],
};

const CANOPY_FERN_DRIFT: BiomeFloraProfile = {
  density: 0.4,
  species: [
    crossSp('fern', 34, true),
    doubleSp('large_fern_lower', 'large_fern_upper', 18, true),
    bedSp('flowerbed_clover', 14, true),
    bedSp('flowerbed_petals', 10, false),
    crossSp('red_mushroom', 12, false, false),
    crossSp('brown_mushroom', 12, false, false),
  ],
};

const selectTemperateGrassDrift = (
  patchMeadow: number,
  patchFlower: number,
): BiomeFloraProfile | undefined => {
  if (patchMeadow < 0.28) return undefined;
  if (patchMeadow > 0.68) return TALL_MEADOW_DRIFT;
  if (patchMeadow > 0.4 && patchFlower > 0.72) return POPPY_PATCH;
  if (patchMeadow > 0.4 && patchFlower > 0.58) return DANDELION_DAISY_PATCH;
  if (patchMeadow > 0.4 && patchFlower < 0.24) return CORNFLOWER_ALLIUM_PATCH;
  if (patchMeadow > 0.4 && patchFlower < 0.36) return LILAC_PETAL_PATCH;
  if (patchMeadow < 0.38) return CLOVER_TURF_DRIFT;
  return FLORA_PALETTE.temperate_grass!;
};

/** Selects breathable ecological meadow, fern, and localized flower patches from low-frequency patch noise. */
export const selectEcologicalDrift = (
  biome: WorldBiomeId,
  patchMeadow: number,
  patchFlower: number,
  shadyCanopy: boolean,
): BiomeFloraProfile | undefined => {
  const isTemperate = biome === 'temperate_grass' || biome === 'temperate_forest';
  if (shadyCanopy && isTemperate && patchMeadow > 0.3) return CANOPY_FERN_DRIFT;
  if (biome === 'temperate_grass') return selectTemperateGrassDrift(patchMeadow, patchFlower);
  if (biome === 'temperate_forest' && patchMeadow < 0.24) return undefined;
  if (biome === 'temperate_forest' && patchMeadow < 0.34) return CLOVER_TURF_DRIFT;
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
    // Streets and the square are already kept clear cell by cell, by land use and road mask.
    if (m.kind === 'wall' || m.kind === 'farm') {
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
  _spanM: number,
): readonly (readonly [number, number])[] => getChunkTreeCentersIndexed(product, originX, originZ);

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
  const r = 0.45 * stepM;
  for (let oz = -1; oz <= 1; oz += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      if (ox === 0 && oz === 0) continue;
      if (isFloraHardExcludedLandUse(landUseAt(landUse, wx + ox * r, wz + oz * r))) return null;
    }
  }
  return center;
};
