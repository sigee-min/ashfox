import type { WorldBiomeId, WorldProduct } from '../../../../compiler/world/contract';
import { placementLocalOffset } from '../../../../compiler/world/footprint';
import type { FloraCellId } from './worldFloraTex';

export interface FloraSpecies {
  readonly cell: FloraCellId;
  readonly weight: number;
  readonly wMin: number;
  readonly wMax: number;
  readonly hMin: number;
  readonly hMax: number;
  readonly quads: 2 | 3;
  readonly tint: readonly [number, number, number];
}

export interface BiomeFloraProfile {
  readonly density: number;
  readonly species: readonly FloraSpecies[];
}

const sp = (
  cell: FloraCellId,
  weight: number,
  wMin: number,
  wMax: number,
  hMin: number,
  hMax: number,
  quads: 2 | 3,
  tint: readonly [number, number, number],
): FloraSpecies => ({ cell, weight, wMin, wMax, hMin, hMax, quads, tint });

export const SHORELINE_PROFILE: BiomeFloraProfile = {
  density: 0.62,
  species: [
    sp('cattail_reeds', 46, 0.65, 0.95, 0.78, 1.32, 3, [0.95, 0.98, 0.92]),
    sp('tall_grass', 34, 0.65, 0.95, 0.55, 0.92, 2, [0.84, 0.96, 0.74]),
    sp('short_tuft', 20, 0.55, 0.85, 0.34, 0.56, 2, [0.86, 0.96, 0.78]),
  ],
};

/** Curated low tufts & wildflowers allowed on unpaved village yard grass away from paths & doors. */
export const VILLAGE_YARD_PROFILE: BiomeFloraProfile = {
  density: 0.3,
  species: [
    sp('short_tuft', 48, 0.48, 0.72, 0.24, 0.42, 2, [0.84, 0.94, 0.72]),
    sp('tall_grass', 26, 0.5, 0.76, 0.36, 0.56, 2, [0.82, 0.92, 0.68]),
    sp('wildflower_warm', 14, 0.5, 0.72, 0.34, 0.54, 2, [0.98, 0.96, 0.9]),
    sp('wildflower_cool', 12, 0.5, 0.72, 0.34, 0.54, 2, [0.96, 0.98, 0.98]),
  ],
};

const TEMPERATE_GRASS_PROFILE: BiomeFloraProfile = {
  density: 0.44,
  species: [
    sp('tall_grass', 46, 0.62, 0.92, 0.48, 0.84, 2, [0.84, 0.96, 0.72]),
    sp('short_tuft', 30, 0.55, 0.82, 0.3, 0.52, 2, [0.88, 0.98, 0.76]),
    sp('wildflower_warm', 12, 0.56, 0.8, 0.42, 0.68, 2, [0.98, 0.98, 0.94]),
    sp('wildflower_cool', 12, 0.56, 0.8, 0.42, 0.68, 2, [0.98, 0.98, 0.98]),
  ],
};

const TEMPERATE_FOREST_PROFILE: BiomeFloraProfile = {
  density: 0.48,
  species: [
    sp('fern', 38, 0.68, 1.0, 0.46, 0.82, 3, [0.78, 0.92, 0.72]),
    sp('tall_grass', 26, 0.6, 0.88, 0.44, 0.76, 2, [0.76, 0.9, 0.68]),
    sp('short_tuft', 20, 0.54, 0.8, 0.3, 0.5, 2, [0.8, 0.92, 0.72]),
    sp('mushroom', 16, 0.44, 0.66, 0.28, 0.44, 2, [0.98, 0.96, 0.94]),
  ],
};

const TROPICAL_PROFILE: BiomeFloraProfile = {
  density: 0.52,
  species: [
    sp('fern', 40, 0.72, 1.05, 0.55, 0.95, 3, [0.72, 0.96, 0.68]),
    sp('tall_grass', 32, 0.65, 0.95, 0.54, 0.92, 2, [0.74, 0.96, 0.66]),
    sp('wildflower_warm', 16, 0.58, 0.82, 0.44, 0.7, 2, [1.0, 0.96, 0.92]),
    sp('glow_frond', 12, 0.58, 0.84, 0.46, 0.76, 2, [0.95, 1.0, 0.98]),
  ],
};

const TUNDRA_PROFILE: BiomeFloraProfile = {
  density: 0.22,
  species: [
    sp('alpine_sedge', 65, 0.5, 0.76, 0.3, 0.52, 2, [0.88, 0.94, 0.88]),
    sp('short_tuft', 23, 0.48, 0.72, 0.26, 0.44, 2, [0.84, 0.9, 0.78]),
    sp('wildflower_cool', 12, 0.46, 0.68, 0.32, 0.5, 2, [0.96, 0.98, 1.0]),
  ],
};

const SAVANNA_PROFILE: BiomeFloraProfile = {
  density: 0.28,
  species: [
    sp('arid_scrub', 46, 0.56, 0.84, 0.38, 0.66, 2, [0.98, 0.94, 0.82]),
    sp('tall_grass', 40, 0.58, 0.86, 0.44, 0.78, 2, [0.94, 0.88, 0.62]),
    sp('short_tuft', 14, 0.5, 0.76, 0.28, 0.46, 2, [0.92, 0.88, 0.66]),
  ],
};

const ARID_PROFILE: BiomeFloraProfile = {
  density: 0.08,
  species: [
    sp('arid_scrub', 74, 0.52, 0.8, 0.34, 0.62, 2, [1.0, 0.95, 0.86]),
    sp('alpine_sedge', 26, 0.46, 0.7, 0.26, 0.44, 2, [0.92, 0.9, 0.76]),
  ],
};

export const FLORA_PALETTE: Readonly<Partial<Record<WorldBiomeId, BiomeFloraProfile>>> = {
  temperate_grass: TEMPERATE_GRASS_PROFILE,
  temperate_forest: TEMPERATE_FOREST_PROFILE,
  tropical_rainforest: TROPICAL_PROFILE,
  tundra: TUNDRA_PROFILE,
  savanna: SAVANNA_PROFILE,
  beach_sand: ARID_PROFILE,
  desert_sand: ARID_PROFILE,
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
