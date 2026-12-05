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
  readonly sway: boolean;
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
  sway = true,
): FloraSpecies => ({ cell, weight, wMin, wMax, hMin, hMax, quads, tint, sway });

export const SHORELINE_PROFILE: BiomeFloraProfile = {
  density: 0.78,
  species: [
    sp('cattail_reeds', 42, 0.7, 1.05, 0.85, 1.45, 3, [0.94, 0.96, 0.9]),
    sp('tall_grass', 28, 0.65, 0.95, 0.52, 0.88, 2, [0.86, 0.94, 0.78]),
    sp('fern', 14, 0.68, 0.98, 0.48, 0.8, 3, [0.84, 0.92, 0.78]),
    sp('short_tuft', 10, 0.55, 0.82, 0.3, 0.5, 2, [0.86, 0.94, 0.8]),
    sp('mossy_boulder', 6, 0.75, 1.15, 0.42, 0.68, 2, [0.94, 0.95, 0.94], false),
  ],
};

/** Curated low tufts, clover & wildflowers allowed on unpaved village yard grass away from paths & doors. */
export const VILLAGE_YARD_PROFILE: BiomeFloraProfile = {
  density: 0.36,
  species: [
    sp('short_tuft', 36, 0.48, 0.72, 0.22, 0.38, 2, [0.86, 0.94, 0.78]),
    sp('clover_patch', 26, 0.52, 0.78, 0.22, 0.36, 2, [0.88, 0.95, 0.82]),
    sp('tall_grass', 16, 0.5, 0.74, 0.34, 0.52, 2, [0.84, 0.92, 0.74]),
    sp('wildflower_warm', 12, 0.48, 0.7, 0.32, 0.5, 2, [0.98, 0.96, 0.9]),
    sp('wildflower_cool', 10, 0.48, 0.7, 0.32, 0.5, 2, [0.96, 0.98, 0.98]),
  ],
};

const TEMPERATE_GRASS_PROFILE: BiomeFloraProfile = {
  density: 0.62,
  species: [
    sp('tall_grass', 38, 0.62, 0.94, 0.46, 0.82, 2, [0.86, 0.94, 0.78]),
    sp('clover_patch', 24, 0.58, 0.88, 0.28, 0.48, 2, [0.88, 0.95, 0.8]),
    sp('short_tuft', 18, 0.55, 0.82, 0.28, 0.48, 2, [0.88, 0.95, 0.8]),
    sp('wildflower_warm', 10, 0.54, 0.78, 0.4, 0.64, 2, [0.98, 0.97, 0.92]),
    sp('wildflower_cool', 10, 0.54, 0.78, 0.4, 0.64, 2, [0.96, 0.98, 0.98]),
  ],
};

const TEMPERATE_FOREST_PROFILE: BiomeFloraProfile = {
  density: 0.68,
  species: [
    sp('fern', 34, 0.72, 1.08, 0.5, 0.88, 3, [0.82, 0.92, 0.76]),
    sp('tall_grass', 20, 0.6, 0.88, 0.42, 0.74, 2, [0.8, 0.9, 0.72]),
    sp('clover_patch', 16, 0.58, 0.86, 0.28, 0.46, 2, [0.84, 0.92, 0.76]),
    sp('short_tuft', 12, 0.54, 0.8, 0.28, 0.46, 2, [0.82, 0.92, 0.74]),
    sp('mushroom', 8, 0.44, 0.66, 0.26, 0.42, 2, [0.96, 0.95, 0.92]),
    sp('fallen_log', 5, 0.95, 1.45, 0.42, 0.65, 2, [0.94, 0.94, 0.92], false),
    sp('mossy_boulder', 5, 0.75, 1.18, 0.44, 0.72, 2, [0.94, 0.95, 0.94], false),
  ],
};

const TROPICAL_PROFILE: BiomeFloraProfile = {
  density: 0.72,
  species: [
    sp('fern', 38, 0.74, 1.12, 0.56, 0.96, 3, [0.8, 0.94, 0.74]),
    sp('tall_grass', 26, 0.65, 0.95, 0.52, 0.9, 2, [0.82, 0.94, 0.72]),
    sp('wildflower_warm', 16, 0.58, 0.82, 0.42, 0.68, 2, [1.0, 0.96, 0.92]),
    sp('glow_frond', 12, 0.58, 0.84, 0.46, 0.76, 2, [0.94, 1.0, 0.96]),
    sp('mossy_boulder', 8, 0.75, 1.15, 0.44, 0.7, 2, [0.92, 0.95, 0.92], false),
  ],
};

const TUNDRA_PROFILE: BiomeFloraProfile = {
  density: 0.34,
  species: [
    sp('alpine_sedge', 56, 0.52, 0.78, 0.3, 0.52, 2, [0.9, 0.94, 0.88]),
    sp('short_tuft', 22, 0.48, 0.72, 0.24, 0.42, 2, [0.86, 0.9, 0.8]),
    sp('wildflower_cool', 12, 0.46, 0.68, 0.32, 0.5, 2, [0.96, 0.98, 1.0]),
    sp('mossy_boulder', 10, 0.7, 1.1, 0.4, 0.66, 2, [0.92, 0.94, 0.95], false),
  ],
};

const SAVANNA_PROFILE: BiomeFloraProfile = {
  density: 0.36,
  species: [
    sp('arid_scrub', 44, 0.56, 0.86, 0.38, 0.66, 2, [0.98, 0.94, 0.82]),
    sp('tall_grass', 38, 0.58, 0.88, 0.44, 0.78, 2, [0.94, 0.88, 0.66]),
    sp('short_tuft', 12, 0.5, 0.76, 0.28, 0.46, 2, [0.92, 0.88, 0.68]),
    sp('mossy_boulder', 6, 0.7, 1.08, 0.38, 0.62, 2, [0.96, 0.92, 0.84], false),
  ],
};

const ARID_PROFILE: BiomeFloraProfile = {
  density: 0.12,
  species: [
    sp('arid_scrub', 74, 0.52, 0.82, 0.34, 0.62, 2, [1.0, 0.95, 0.86]),
    sp('alpine_sedge', 26, 0.46, 0.7, 0.26, 0.44, 2, [0.92, 0.9, 0.78]),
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
