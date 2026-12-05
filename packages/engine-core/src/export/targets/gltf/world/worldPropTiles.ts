export const PROP_SURFACE_ROLES = [
  'prop_bark',
  'prop_bark_pale',
  'prop_leaf_broad',
  'prop_leaf_needle',
  'prop_leaf_frond',
  'prop_moss_rock',
  'prop_stone_cut',
  'prop_wood_plank',
  'prop_thatch',
  'prop_cloth',
  'prop_metal',
  'prop_glass_glow',
  'prop_soil',
  'prop_water',
] as const;

export type PropSurfaceRole = (typeof PROP_SURFACE_ROLES)[number];

interface PropTileSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  readonly height: Float32Array;
  readonly roughness: Float32Array;
  readonly regions: readonly string[];
  readonly authored: { readonly height: boolean; readonly roughness: boolean };
}

interface PropTexelSample {
  readonly lum: number;
  readonly height: number;
  readonly roughness: number;
}

type PropTexelFn = (x: number, y: number, n: number) => PropTexelSample;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

const torusDist = (dx: number, dy: number, n: number): number => {
  const wx = Math.abs(dx) > n * 0.5 ? n - Math.abs(dx) : Math.abs(dx);
  const wy = Math.abs(dy) > n * 0.5 ? n - Math.abs(dy) : Math.abs(dy);
  return Math.hypot(wx, wy);
};

const hash2d = (x: number, y: number, seed: number): number => {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Natural vertical bark plates separated by staggered vertical fissures (lum 0.50..0.98). */
const sampleBark: PropTexelFn = (x, y, n) => {
  const band = Math.floor((x + 1) / 5);
  const offset = (band * 5) % 12;
  const col = (x + (Math.floor((y + offset) / 10) % 2 === 0 ? 0 : 1)) % 5;
  const crossGap = (y + offset) % 10 === 0 && col <= 2;
  const grain = (hash2d(x, y >> 2, 11) - 0.5) * 0.1;
  if (col === 0 || crossGap) {
    return { lum: 0.5, height: 0.08, roughness: 0.96 };
  }
  const bevel = col === 1 ? 0.18 : col === 4 ? -0.06 : 0.04;
  const plate = 0.76 + bevel + grain + Math.sin((y / n) * Math.PI * 2 + band) * 0.03;
  return {
    lum: clamp(plate, 0.56, 0.98),
    height: clamp(0.45 + bevel * 2.2 + grain, 0.18, 0.96),
    roughness: clamp(0.88 - bevel * 0.6, 0.72, 0.94),
  };
};

/** Crisp pale birch bark with dark horizontal lenticels and knot crevices. */
const sampleBarkPale: PropTexelFn = (x, y, n) => {
  const band = Math.sin((y / n) * Math.PI * 6) * 0.04;
  const row = y % 6;
  const seg = (x + ((Math.floor(y / 6) * 11) % n)) % 16;
  const lenticel = row === 2 && seg >= 2 && seg <= 8;
  const knot = row === 4 && seg >= 10 && seg <= 13;
  if (lenticel || knot) {
    return { lum: 0.5, height: 0.08, roughness: 0.94 };
  }
  const paper = (hash2d(x >> 2, y, 23) - 0.5) * 0.06;
  return {
    lum: clamp(0.91 + band + paper, 0.78, 1),
    height: 0.68 + band * 2.5,
    roughness: 0.8,
  };
};

const LEAF_CENTERS: readonly (readonly [number, number])[] = [
  [4, 4],
  [12, 3],
  [20, 5],
  [28, 3],
  [0, 12],
  [8, 11],
  [16, 13],
  [24, 11],
  [4, 20],
  [12, 19],
  [20, 21],
  [28, 19],
  [0, 28],
  [8, 27],
  [16, 29],
  [24, 27],
];

/** Layered overlapping broadleaf cluster with crisp shadow gaps and midrib highlights. */
const sampleLeafBroad: PropTexelFn = (x, y, n) => {
  let best = 99;
  let vein = 0;
  let leafLayer = 0;
  for (let i = 0; i < LEAF_CENTERS.length; i += 1) {
    const [cx, cy] = LEAF_CENTERS[i]!;
    const d = torusDist(x - cx, y - cy, n);
    if (d < best) {
      best = d;
      leafLayer = (i % 3) * 0.06;
      const wx = ((x - cx + n * 1.5) % n) - n * 0.5;
      const wy = ((y - cy + n * 1.5) % n) - n * 0.5;
      vein = Math.abs(wx - wy * 0.35) < 0.72 && d < 3.6 ? 1 : 0;
    }
  }
  if (best > 4.0) return { lum: 0.5, height: 0.06, roughness: 0.92 };
  const dome = clamp(1 - best / 4.0, 0, 1);
  return {
    lum: clamp(0.66 + dome * 0.28 + vein * 0.08 + leafLayer, 0.52, 1),
    height: clamp(0.24 + dome * 0.6 + vein * 0.14 + leafLayer, 0.1, 0.98),
    roughness: 0.84 - dome * 0.18,
  };
};

/** Crisp pine needle sprays with deep inter-cluster pockets. */
const sampleLeafNeedle: PropTexelFn = (x, y) => {
  const cellX = ((x + (y >> 3) * 4) % 8) - 3.5;
  const cellY = (y % 8) - 3.5;
  const spray = Math.abs(cellX) * 0.85 + Math.abs(cellY + cellX * 0.35);
  const needle = Math.sin((cellX * 2.2 - cellY * 1.4) * 1.6);
  const jitter = (hash2d(x, y, 37) - 0.5) * 0.06;
  if (spray > 4.2) return { lum: 0.5, height: 0.06, roughness: 0.95 };
  const tip = clamp(1 - spray / 4.2, 0, 1);
  const ridge = needle > 0 ? 1 : 0;
  return {
    lum: clamp(0.64 + tip * 0.24 + ridge * 0.12 + jitter, 0.5, 1),
    height: clamp(0.22 + tip * 0.44 + ridge * 0.3, 0.08, 0.96),
    roughness: 0.88 - ridge * 0.14,
  };
};

/** Crisp segmented palm frond leaflets along a bright central rib. */
const sampleLeafFrond: PropTexelFn = (x, y) => {
  const localX = (x % 16) - 8;
  if (Math.abs(localX) <= 0.6) return { lum: 0.99, height: 0.96, roughness: 0.66 };
  const diag = ((Math.abs(localX) * 1.15 + y + (x >= 16 ? 2 : 0)) % 4) / 4;
  if (Math.abs(localX) > 6.5 || diag < 0.24) return { lum: 0.52, height: 0.08, roughness: 0.9 };
  const crest = Math.sin(((diag - 0.24) / 0.76) * Math.PI);
  return {
    lum: clamp(0.72 + crest * 0.26, 0.54, 1),
    height: 0.32 + crest * 0.56,
    roughness: 0.78 - crest * 0.12,
  };
};

const ROCK_SEEDS: readonly (readonly [number, number, number])[] = [
  [5, 6, 0.92],
  [16, 4, 0.85],
  [26, 9, 0.96],
  [8, 19, 0.88],
  [21, 18, 0.94],
  [14, 28, 0.82],
  [29, 27, 0.9],
];

const sampleMossRock: PropTexelFn = (x, y, n) => {
  let [d1, d2, facet] = [99, 99, 0.9];
  for (const [sx, sy, f] of ROCK_SEEDS) {
    const d = torusDist(x - sx, y - sy, n);
    if (d < d1) [d2, d1, facet] = [d1, d, f];
    else if (d < d2) d2 = d;
  }
  const edge = d2 - d1;
  if (edge < 1.5) return { lum: 0.62, height: 0.12, roughness: 0.94 };
  const bevel = clamp((edge - 1.5) / 2.5, 0, 1);
  const grain = (hash2d(x >> 1, y >> 1, 53) - 0.5) * 0.06;
  return {
    lum: clamp(facet * (0.84 + bevel * 0.14) + grain, 0.64, 1),
    height: 0.36 + bevel * 0.5 + (facet - 0.85) * 0.6,
    roughness: 0.88 - bevel * 0.12,
  };
};

const sampleStoneCut: PropTexelFn = (x, y) => {
  const row = y >> 4;
  const sx = (x + row * 8) % 16;
  const sy = y % 16;
  if (sx === 0 || sy === 0) return { lum: 0.66, height: 0.12, roughness: 0.94 };
  const bevel = sx === 1 || sy === 1 || sx === 15 || sy === 15;
  const blockTone = (hash2d(Math.floor((x + row * 8) / 16) % 2, row, 71) - 0.5) * 0.06;
  const chisel = (hash2d(x >> 1, y >> 1, 79) - 0.5) * 0.05;
  return {
    lum: clamp((bevel ? 0.94 : 0.88) + blockTone + chisel, 0.68, 1),
    height: bevel ? 0.62 : 0.82 + chisel,
    roughness: bevel ? 0.84 : 0.8,
  };
};

const sampleWoodPlank: PropTexelFn = (x, y, n) => {
  const plankIdx = x >> 3;
  const px = x % 8;
  const py = (y + plankIdx * 11) % n;
  if (px === 0 || py === 0) return { lum: 0.64, height: 0.12, roughness: 0.92 };
  const fiber = Math.sin(px * 1.8 + Math.sin((y / n) * Math.PI * 2 + plankIdx) * 1.3) * 0.07;
  const boardTone = (hash2d(plankIdx, (y + plankIdx * 11) >> 5, 97) - 0.5) * 0.06;
  return {
    lum: clamp(0.89 + fiber + boardTone, 0.68, 1),
    height: 0.64 + fiber * 2.4,
    roughness: 0.8 - fiber,
  };
};

const sampleThatch: PropTexelFn = (x, y, n) => {
  const bundle = x >> 2;
  const [bx, by] = [x % 4, (y + (bundle % 2) * 8) % 16];
  if (y === 7 || y === 23) return { lum: 0.74, height: 0.88, roughness: 0.9 };
  if (bx === 0 || by === 0) return { lum: 0.68, height: 0.2, roughness: 0.96 };
  const straw = Math.sin(((bx * 2 + y * 0.7) / n) * Math.PI * 6) * 0.08;
  return {
    lum: clamp(0.88 + straw, 0.7, 1),
    height: 0.58 + straw * 2.6,
    roughness: 0.91 - straw * 0.5,
  };
};

const sampleCloth: PropTexelFn = (x, y, n) => {
  const fold = Math.sin((x / n) * Math.PI * 4) * 0.05;
  const weave = ((x >> 1) % 2 === 0) === ((y >> 1) % 2 === 0) ? 0.05 : -0.05;
  return {
    lum: clamp(0.91 + fold + weave, 0.78, 1),
    height: 0.58 + fold * 3 + weave * 2.2,
    roughness: 0.88 - weave * 0.4,
  };
};

const sampleMetal: PropTexelFn = (x, y, n) => {
  if ((x === 3 || x === n - 4) && (y === 3 || y === n - 4)) {
    return { lum: 0.98, height: 0.94, roughness: 0.3 };
  }
  if (x === 0 || y === 0 || x === n - 1 || y === n - 1) {
    return { lum: 0.74, height: 0.28, roughness: 0.48 };
  }
  const brush = Math.sin((y / n) * Math.PI * 10 + hash2d(x >> 2, y, 113) * 0.6) * 0.06;
  return { lum: clamp(0.88 + brush, 0.74, 1), height: 0.56 + brush * 1.8, roughness: 0.38 - brush };
};

const sampleGlassGlow: PropTexelFn = (x, y, n) => {
  const frame = x <= 1 || y <= 1 || x >= n - 2 || y >= n - 2;
  const lead = Math.abs(x - y) <= 1 || Math.abs(x + y - (n - 1)) <= 1;
  if (frame || lead) return { lum: 0.76, height: 0.3, roughness: 0.46 };
  const cx = (x - n * 0.5) / (n * 0.5);
  const cy = (y - n * 0.5) / (n * 0.5);
  const glow = clamp(1 - Math.hypot(cx, cy) * 0.35, 0.75, 1);
  return { lum: 0.88 + glow * 0.12, height: 0.78 + glow * 0.15, roughness: 0.18 };
};

const sampleSoil: PropTexelFn = (x, y, n) => {
  const furrow = Math.sin((y / n) * Math.PI * 8) * 0.1;
  const clod = (hash2d(x >> 1, y >> 1, 131) - 0.5) * 0.12;
  return {
    lum: clamp(0.84 + furrow * 0.6 + clod, 0.68, 0.98),
    height: clamp(0.5 + furrow * 2.8 + clod * 1.8, 0.1, 0.95),
    roughness: 0.93 - furrow * 0.2,
  };
};

const sampleWater: PropTexelFn = (x, y, n) => {
  const [u, v] = [x / n, y / n];
  const wave =
    Math.sin(u * Math.PI * 4 + Math.cos(v * Math.PI * 4) * 1.2) * 0.5 +
    Math.cos(v * Math.PI * 6 - u * Math.PI * 2) * 0.5;
  return {
    lum: clamp(0.9 + wave * 0.08, 0.8, 1),
    height: clamp(0.5 + wave * 0.35, 0.15, 0.9),
    roughness: clamp(0.12 - wave * 0.04, 0.06, 0.2),
  };
};

export const PROP_TILE_SPECS: Readonly<
  Record<PropSurfaceRole, { readonly sample: PropTexelFn; readonly metallic: number }>
> = {
  prop_bark: { sample: sampleBark, metallic: 0 },
  prop_bark_pale: { sample: sampleBarkPale, metallic: 0 },
  prop_leaf_broad: { sample: sampleLeafBroad, metallic: 0 },
  prop_leaf_needle: { sample: sampleLeafNeedle, metallic: 0 },
  prop_leaf_frond: { sample: sampleLeafFrond, metallic: 0 },
  prop_moss_rock: { sample: sampleMossRock, metallic: 0 },
  prop_stone_cut: { sample: sampleStoneCut, metallic: 0 },
  prop_wood_plank: { sample: sampleWoodPlank, metallic: 0 },
  prop_thatch: { sample: sampleThatch, metallic: 0 },
  prop_cloth: { sample: sampleCloth, metallic: 0 },
  prop_metal: { sample: sampleMetal, metallic: 0.85 },
  prop_glass_glow: { sample: sampleGlassGlow, metallic: 0.05 },
  prop_soil: { sample: sampleSoil, metallic: 0 },
  prop_water: { sample: sampleWater, metallic: 0 },
};

export const synthesizePropTileSurface = (role: PropSurfaceRole, size = 32): PropTileSurface => {
  const sample = PROP_TILE_SPECS[role].sample;
  const rgba = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);
  const roughness = new Float32Array(size * size);
  const regions = new Array<string>(size * size).fill(role);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = y * size + x;
      const px = sample(x, y, size);
      const byte = Math.round(clamp(px.lum, 0.5, 1) * 255);
      rgba[i * 4] = byte;
      rgba[i * 4 + 1] = byte;
      rgba[i * 4 + 2] = byte;
      rgba[i * 4 + 3] = 255;
      height[i] = clamp(px.height, 0, 1);
      roughness[i] = clamp(px.roughness, 0.05, 1);
    }
  }
  return { size, rgba, height, roughness, regions, authored: { height: true, roughness: true } };
};
