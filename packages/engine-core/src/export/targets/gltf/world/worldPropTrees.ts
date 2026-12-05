import { srgb, toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import type { FloraCellId } from './worldFloraTex';

export interface PropCell {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

/** Voxel edge length in metres and the authored cell (role + sRGB tint) of each `x,y,z` cell. */
export interface VoxelGrid {
  readonly size: number;
  readonly cells: ReadonlyMap<string, PropCell | SrgbRgb>;
}

/** One botanical alpha-cutout card anchored from `origin` to `tip` in prop local metres. */
export interface BotanicalCard {
  readonly cell: FloraCellId;
  readonly origin: readonly [number, number, number];
  readonly tip: readonly [number, number, number];
  readonly halfWidth: number;
  readonly rollRad: number;
  readonly innerTint: LinearRgb;
  readonly outerTint: LinearRgb;
  readonly swayWeight: number;
}

export const voxelKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export const OAK_BARK: SrgbRgb = srgb(0.62, 0.44, 0.29);
const BIRCH_BARK: SrgbRgb = srgb(0.95, 0.93, 0.88);
export const PALM_BARK: SrgbRgb = srgb(0.7, 0.54, 0.36);
export const DEAD_BARK: SrgbRgb = srgb(0.62, 0.56, 0.48);
export const ROCK_MOSS: SrgbRgb = srgb(0.42, 0.56, 0.28);
export const MARKER_WOOD: SrgbRgb = srgb(0.62, 0.46, 0.3);

const TREE_VOXEL = 0.6;

export const shade = (rgb: SrgbRgb, k: number): SrgbRgb =>
  srgb(Math.min(1, rgb[0] * k), Math.min(1, rgb[1] * k), Math.min(1, rgb[2] * k));

export const setCell = (
  cells: Map<string, PropCell>,
  x: number,
  y: number,
  z: number,
  role: PropSurfaceRole,
  tint: SrgbRgb,
): void => {
  cells.set(voxelKey(x, y, z), { role, tint });
};

export const addRootFlare = (
  cells: Map<string, PropCell>,
  role: PropSurfaceRole,
  bark: SrgbRgb,
  rng: () => number,
  spurs: number,
): void => {
  for (let y = 0; y <= 1; y += 1) {
    setCell(cells, 0, y, 0, role, shade(bark, 0.92 + rng() * 0.14));
  }
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;
  for (let i = 0; i < Math.min(spurs, dirs.length); i += 1) {
    const [dx, dz] = dirs[i]!;
    setCell(cells, dx, 0, dz, role, shade(bark, 0.9 + rng() * 0.14));
    if (rng() < 0.75) setCell(cells, dx * 2, 0, dz * 2, role, shade(bark, 0.88 + rng() * 0.14));
    if (rng() < 0.7) setCell(cells, dx, 1, dz, role, shade(bark, 0.92 + rng() * 0.14));
  }
};

const DIRS_6 = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
] as const;

const stepToward = (cur: number, target: number): number =>
  cur < target ? cur + 1 : cur > target ? cur - 1 : cur;

export const pruneDisconnected = (cells: Map<string, PropCell>): void => {
  const visited = new Set<string>();
  const queue: [number, number, number][] = [];
  for (const key of cells.keys()) {
    const [x, y, z] = key.split(',').map(Number) as [number, number, number];
    if (y !== 0) continue;
    visited.add(key);
    queue.push([x, y, z]);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const [cx, cy, cz] = queue[head]!;
    for (const [dx, dy, dz] of DIRS_6) {
      const nk = voxelKey(cx + dx, cy + dy, cz + dz);
      if (!cells.has(nk) || visited.has(nk)) continue;
      visited.add(nk);
      queue.push([cx + dx, cy + dy, cz + dz]);
    }
  }
  for (const key of cells.keys()) if (!visited.has(key)) cells.delete(key);
};

export const addLimb = (
  cells: Map<string, PropCell>,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  role: PropSurfaceRole,
  bark: SrgbRgb,
  rng: () => number,
): void => {
  const steps = Math.max(
    1,
    Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]) * 1.8),
  );
  let [px, py, pz] = [Math.round(from[0]), Math.max(0, Math.round(from[1])), Math.round(from[2])];
  setCell(cells, px, py, pz, role, shade(bark, 0.9 + rng() * 0.16));
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const x = Math.round(from[0] + (to[0] - from[0]) * t);
    const y = Math.max(0, Math.round(from[1] + (to[1] - from[1]) * t));
    const z = Math.round(from[2] + (to[2] - from[2]) * t);
    while (px !== x || pz !== z || py !== y) {
      if (px !== x) px = stepToward(px, x);
      else if (pz !== z) pz = stepToward(pz, z);
      else py = stepToward(py, y);
      setCell(cells, px, py, pz, role, shade(bark, 0.9 + rng() * 0.16));
    }
  }
};

const oakBranchAnchors = (rng: () => number): readonly (readonly [number, number, number])[] => {
  const anchors: [number, number, number][] = [];
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2 + rng() * 0.55;
    const dist = 1.9 + rng() * 0.85;
    anchors.push([Math.cos(a) * dist, 8.2 + (i % 3) * 1.1 + rng() * 0.8, Math.sin(a) * dist]);
  }
  return anchors;
};

/** Grounded oak voxel trunk & primary limbs (no opaque cube canopy). */
export const buildOakTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 10; y += 1) {
    const leanX = y >= 6 ? 1 : 0;
    if (y === 6) setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, 0.92 + rng() * 0.14));
    setCell(cells, leanX, y, 0, 'prop_bark', shade(OAK_BARK, 0.92 + rng() * 0.14));
    if (y <= 3) setCell(cells, 1, y, 0, 'prop_bark', shade(OAK_BARK, 0.9 + rng() * 0.14));
    if (y <= 2) setCell(cells, 0, y, 1, 'prop_bark', shade(OAK_BARK, 0.9 + rng() * 0.14));
  }
  oakBranchAnchors(rng).forEach(([bx, by, bz], i) => {
    addLimb(cells, [1, 6 + (i % 3), 0], [bx, by, bz], 'prop_bark', OAK_BARK, rng);
  });
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

/** Grounded pale birch voxel trunk & slender limbs (no opaque cube canopy). */
export const buildBirchTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark_pale', BIRCH_BARK, rng, 3);
  let [cx, cz] = [0, 0];
  for (let y = 1; y <= 18; y += 1) {
    if (y === 5 || y === 11) {
      setCell(cells, cx, y, cz, 'prop_bark_pale', shade(BIRCH_BARK, 0.94 + rng() * 0.08));
      cx += rng() < 0.5 ? 1 : -1;
    }
    if (y === 8) {
      setCell(cells, cx, y, cz, 'prop_bark_pale', shade(BIRCH_BARK, 0.94 + rng() * 0.08));
      cz += rng() < 0.5 ? 1 : -1;
    }
    setCell(cells, cx, y, cz, 'prop_bark_pale', shade(BIRCH_BARK, 0.94 + rng() * 0.08));
  }
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2 + rng() * 0.5;
    const by = 10 + i * 1.4;
    addLimb(
      cells,
      [cx, Math.floor(by - 2), cz],
      [cx + Math.cos(a) * 2.0, by + 0.9, cz + Math.sin(a) * 2.0],
      'prop_bark_pale',
      BIRCH_BARK,
      rng,
    );
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

export const buildDeadTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark', DEAD_BARK, rng, 5);
  let cx = 0;
  for (let y = 1; y <= 10; y += 1) {
    if (y === 4 || y === 8) {
      setCell(cells, cx, y, 0, 'prop_bark', shade(DEAD_BARK, 0.9 + rng() * 0.16));
      cx += 1;
    }
    setCell(cells, cx, y, 0, 'prop_bark', shade(DEAD_BARK, 0.9 + rng() * 0.16));
    if (y <= 3) setCell(cells, 0, y, 1, 'prop_bark', shade(DEAD_BARK, 0.88 + rng() * 0.16));
  }
  const branches: readonly (readonly [number, number, number, number, number, number])[] = [
    [1, 5, 0, -3, 9, 2],
    [1, 7, 0, 4, 11, -2],
    [2, 8, 0, -2, 13, -3],
    [2, 9, 0, 4, 14, 3],
    [2, 10, 0, 1, 15, 0],
  ];
  for (const [x0, y0, z0, x1, y1, z1] of branches) {
    addLimb(cells, [x0, y0, z0], [x1, y1, z1], 'prop_bark', DEAD_BARK, rng);
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

const FOREST_TONES: readonly SrgbRgb[] = [
  srgb(0.38, 0.52, 0.44), // deep blue-spruce
  srgb(0.42, 0.56, 0.34), // moss green
  srgb(0.52, 0.62, 0.35), // sunlit olive-pine
  srgb(0.34, 0.48, 0.34), // shaded pine
];

const pushCrossedCardPair = (
  cards: BotanicalCard[],
  cell: FloraCellId,
  origin: readonly [number, number, number],
  tip: readonly [number, number, number],
  halfWidth: number,
  twist: number,
  tone: SrgbRgb,
  coreScale: number,
  swayWeight: number,
): void => {
  const outerTint = toLinear(tone);
  const innerTint = toLinear(shade(tone, coreScale));
  cards.push(
    { cell, origin, tip, halfWidth, rollRad: twist, innerTint, outerTint, swayWeight },
    { cell, origin, tip, halfWidth, rollRad: twist + 1.48, innerTint, outerTint, swayWeight },
  );
};

/** Builds a towering, slender, asymmetrical conifer spire (base ~20m) of botanical needle cards. */
export const buildConiferCanopy = (rng: () => number): BotanicalCard[] => {
  const cards: BotanicalCard[] = [];
  const tiers = 16;
  for (let t = 0; t < tiers; t += 1) {
    const frac = t / (tiers - 1);
    const tierY = 2.2 + frac * 15.8;
    const baseRadius = 3.55 * Math.pow(1 - frac * 0.86, 0.82);
    const boughs = t < 10 ? 7 : t < 13 ? 6 : 5;
    for (let b = 0; b < boughs; b += 1) {
      const ang = (b / boughs) * Math.PI * 2 + t * 2.399 + (rng() - 0.5) * 0.38;
      const len = baseRadius * (0.76 + rng() * 0.44);
      const droop = -0.62 * (1 - frac) + 0.35 * frac;
      const ox = Math.cos(ang) * 0.14;
      const oz = Math.sin(ang) * 0.14;
      const tx = Math.cos(ang) * len;
      const tz = Math.sin(ang) * len;
      const tone = FOREST_TONES[(t + b + Math.floor(rng() * 4)) % FOREST_TONES.length]!;
      const hw = 1.05 * (1 - frac * 0.45);
      pushCrossedCardPair(
        cards,
        frac > 0.74 ? 'conifer_spire' : 'conifer_bough',
        [ox, tierY, oz],
        [tx, tierY + droop, tz],
        hw,
        (rng() - 0.5) * 0.45,
        tone,
        0.48,
        0.35 + 0.65 * frac,
      );
    }
  }
  for (let k = 0; k < 2; k += 1) {
    pushCrossedCardPair(
      cards,
      'conifer_spire',
      [0, 16.2 + k * 0.8, 0],
      [0.08 * (k - 0.5), 19.6 + k * 0.8, -0.06],
      0.82 - k * 0.18,
      k * 0.78,
      FOREST_TONES[2]!,
      0.56,
      1,
    );
  }
  return cards;
};

/** Builds lush multi-angled botanical broadleaf clusters around oak/birch crown limbs. */
export const buildBroadleafCanopy = (
  rng: () => number,
  cell: 'broadleaf_cluster' | 'birch_spray',
  topY: number,
): BotanicalCard[] => {
  const cards: BotanicalCard[] = [];
  const palette: readonly SrgbRgb[] =
    cell === 'birch_spray'
      ? [srgb(0.62, 0.72, 0.38), srgb(0.54, 0.66, 0.36), srgb(0.7, 0.78, 0.42)]
      : [FOREST_TONES[1]!, FOREST_TONES[2]!, srgb(0.46, 0.58, 0.32)];
  const clusters = 10;
  for (let i = 0; i < clusters; i += 1) {
    const isTop = i >= 7;
    const ang = (i / 7) * Math.PI * 2 + rng() * 0.55;
    const rad = isTop ? 0.35 + rng() * 0.55 : 1.15 + rng() * 0.95;
    const cy = isTop ? topY + (i - 7) * 0.95 : topY - 2.6 + (i % 3) * 1.1;
    const cx = Math.cos(ang) * rad;
    const cz = Math.sin(ang) * rad;
    for (let k = 0; k < 2; k += 1) {
      const ca = ang + (k - 0.5) * 1.25;
      const spread = 1.65 + rng() * 0.65;
      const tone = palette[(i + k) % palette.length]!;
      pushCrossedCardPair(
        cards,
        cell,
        [cx * 0.45, cy - 0.5, cz * 0.45],
        [cx + Math.cos(ca) * spread, cy + 1.2 + rng() * 0.65, cz + Math.sin(ca) * spread],
        1.35 + rng() * 0.38,
        rng() * 0.8,
        tone,
        0.52,
        0.75,
      );
    }
  }
  return cards;
};
