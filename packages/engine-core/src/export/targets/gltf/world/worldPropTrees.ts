import { srgb, toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import type { FloraCellId } from './worldFloraTex';

export interface PropCell {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

/** Voxel edge length in metres and the authored cell (role + sRGB tint) of each packed 30-bit `x,y,z` cell. */
export interface VoxelGrid {
  readonly size: number;
  readonly cells: ReadonlyMap<number, PropCell | SrgbRgb>;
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
  readonly lobeCenter?: readonly [number, number, number];
}

const PROP_VOXEL_BIAS = 512;
const PROP_VOXEL_MASK = 0x3ff;

/** Packs integer prop voxel coords in [-512..511] into a sortable 30-bit integer key. */
export const voxelKey = (x: number, y: number, z: number): number => {
  if (
    x < -PROP_VOXEL_BIAS ||
    x >= PROP_VOXEL_BIAS ||
    y < -PROP_VOXEL_BIAS ||
    y >= PROP_VOXEL_BIAS ||
    z < -PROP_VOXEL_BIAS ||
    z >= PROP_VOXEL_BIAS
  ) {
    throw new RangeError(`Prop voxel coordinate (${x},${y},${z}) outside [-512..511].`);
  }
  return (
    (((x + PROP_VOXEL_BIAS) << 20) | ((y + PROP_VOXEL_BIAS) << 10) | (z + PROP_VOXEL_BIAS)) >>> 0
  );
};

export const decodeVoxelX = (k: number): number => ((k >>> 20) & PROP_VOXEL_MASK) - PROP_VOXEL_BIAS;
export const decodeVoxelY = (k: number): number => ((k >>> 10) & PROP_VOXEL_MASK) - PROP_VOXEL_BIAS;
export const decodeVoxelZ = (k: number): number => (k & PROP_VOXEL_MASK) - PROP_VOXEL_BIAS;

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
  cells: Map<number, PropCell>,
  x: number,
  y: number,
  z: number,
  role: PropSurfaceRole,
  tint: SrgbRgb,
): void => {
  cells.set(voxelKey(x, y, z), { role, tint });
};

export const addRootFlare = (
  cells: Map<number, PropCell>,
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

export const pruneDisconnected = (cells: Map<number, PropCell>): void => {
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const key of cells.keys()) {
    if (decodeVoxelY(key) !== 0) continue;
    visited.add(key);
    queue.push(key);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]!;
    const cx = decodeVoxelX(key);
    const cy = decodeVoxelY(key);
    const cz = decodeVoxelZ(key);
    for (const [dx, dy, dz] of DIRS_6) {
      const nk = voxelKey(cx + dx, cy + dy, cz + dz);
      if (!cells.has(nk) || visited.has(nk)) continue;
      visited.add(nk);
      queue.push(nk);
    }
  }
  for (const key of cells.keys()) if (!visited.has(key)) cells.delete(key);
};

export const addLimb = (
  cells: Map<number, PropCell>,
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
  const cells = new Map<number, PropCell>();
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
  const cells = new Map<number, PropCell>();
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
  const cells = new Map<number, PropCell>();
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
  srgb(0.22, 0.36, 0.27), // calm deep spruce
  srgb(0.24, 0.39, 0.27), // woodland pine
  srgb(0.26, 0.41, 0.28), // sunlit pine
  srgb(0.22, 0.37, 0.26), // shaded pine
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
  lobeCenter?: readonly [number, number, number],
): void => {
  const outerTint = toLinear(tone);
  const innerTint = toLinear(shade(tone, coreScale));
  cards.push(
    {
      cell,
      origin,
      tip,
      halfWidth,
      rollRad: twist,
      innerTint,
      outerTint,
      swayWeight,
      ...(lobeCenter ? { lobeCenter } : {}),
    },
    {
      cell,
      origin,
      tip,
      halfWidth,
      rollRad: twist + 1.48,
      innerTint,
      outerTint,
      swayWeight,
      ...(lobeCenter ? { lobeCenter } : {}),
    },
  );
};

/** Builds a towering conifer spire (lowest boughs >= 3.2m headroom) with volumetric outward normals. */
export const buildConiferCanopy = (rng: () => number): BotanicalCard[] => {
  const cards: BotanicalCard[] = [];
  const tiers = 16;
  for (let t = 0; t < tiers; t += 1) {
    const frac = t / (tiers - 1);
    const tierY = 3.85 + frac * 15.35;
    const baseRadius = 3.45 * Math.pow(1 - frac * 0.86, 0.82);
    const boughs = t < 10 ? 7 : t < 13 ? 6 : 5;
    for (let b = 0; b < boughs; b += 1) {
      const ang = (b / boughs) * Math.PI * 2 + t * 2.399 + (rng() - 0.5) * 0.38;
      const len = baseRadius * (0.76 + rng() * 0.44);
      const droop = -0.58 * (1 - frac) + 0.35 * frac;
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
        0.64,
        0.35 + 0.65 * frac,
        [0, tierY + 1.4, 0],
      );
    }
  }
  for (let k = 0; k < 2; k += 1) {
    pushCrossedCardPair(
      cards,
      'conifer_spire',
      [0, 17.6 + k * 0.7, 0],
      [0.08 * (k - 0.5), 20.4 + k * 0.7, -0.06],
      0.82 - k * 0.18,
      k * 0.78,
      FOREST_TONES[2]!,
      0.66,
      1,
      [0, 18.8, 0],
    );
  }
  return cards;
};

interface SubDomeLobe {
  readonly center: readonly [number, number, number];
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
  readonly shellCount: number;
  readonly coreCount: number;
}

const normVec = (x: number, y: number, z: number): readonly [number, number, number] => {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
};

const buildOakLobes = (rng: () => number): readonly SubDomeLobe[] => {
  const lobes: SubDomeLobe[] = [
    { center: [0.45, 5.95, 0], rx: 1.45, ry: 1.3, rz: 1.45, shellCount: 8, coreCount: 8 },
    { center: [0.35, 7.95, 0], rx: 2.35, ry: 1.85, rz: 2.35, shellCount: 20, coreCount: 6 },
  ];
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + rng() * 0.45;
    const dist = 1.4 + rng() * 0.45;
    lobes.push({
      center: [Math.cos(a) * dist + 0.3, 6.2 + (i % 2) * 0.65 + rng() * 0.35, Math.sin(a) * dist],
      rx: 1.65 + rng() * 0.3,
      ry: 1.4 + rng() * 0.25,
      rz: 1.65 + rng() * 0.3,
      shellCount: 12,
      coreCount: 3,
    });
  }
  return lobes;
};

const buildBirchLobes = (rng: () => number): readonly SubDomeLobe[] => {
  const lobes: SubDomeLobe[] = [
    { center: [0, 10.4, 0], rx: 1.65, ry: 1.8, rz: 1.65, shellCount: 16, coreCount: 5 },
  ];
  for (let i = 0; i < 3; i += 1) {
    const a = (i / 3) * Math.PI * 2 + rng() * 0.6;
    const dist = 0.85 + rng() * 0.4;
    lobes.push({
      center: [Math.cos(a) * dist, 6.9 + i * 1.15 + rng() * 0.3, Math.sin(a) * dist],
      rx: 1.4 + rng() * 0.25,
      ry: 1.45 + rng() * 0.25,
      rz: 1.4 + rng() * 0.25,
      shellCount: 11,
      coreCount: 3,
    });
  }
  return lobes;
};

const pushCoreLobeCards = (
  cards: BotanicalCard[],
  lobe: SubDomeLobe,
  cell: 'broadleaf_cluster' | 'birch_spray',
  palette: readonly SrgbRgb[],
  rng: () => number,
): void => {
  const [cx, cy, cz] = lobe.center;
  for (let i = 0; i < lobe.coreCount; i += 1) {
    const a = (i / lobe.coreCount) * Math.PI * 2 + rng() * 0.8;
    const r = 0.22 + rng() * 0.38;
    const px = cx + Math.cos(a) * lobe.rx * r;
    const py = cy + (rng() - 0.5) * lobe.ry * 0.65;
    const pz = cz + Math.sin(a) * lobe.rz * r;
    const dir = normVec(Math.cos(a), 0.35 + (rng() - 0.5) * 0.5, Math.sin(a));
    const len = 0.85 + rng() * 0.28;
    const tone = palette[i % palette.length]!;
    const coreDark = toLinear(shade(tone, 0.62 + rng() * 0.1));
    cards.push({
      cell,
      origin: [px - dir[0] * len * 0.4, py - dir[1] * len * 0.4, pz - dir[2] * len * 0.4],
      tip: [px + dir[0] * len * 0.6, py + dir[1] * len * 0.6, pz + dir[2] * len * 0.6],
      halfWidth: 0.48 + rng() * 0.1,
      rollRad: rng() * Math.PI,
      innerTint: coreDark,
      outerTint: toLinear(shade(tone, 0.74)),
      swayWeight: 0.28,
      lobeCenter: lobe.center,
    });
  }
};

const appendShellSampleCards = (
  cards: BotanicalCard[],
  lobe: SubDomeLobe,
  cell: 'broadleaf_cluster' | 'birch_spray',
  palette: readonly SrgbRgb[],
  topY: number,
  i: number,
  total: number,
  rng: () => number,
): void => {
  const [cx, cy, cz] = lobe.center;
  const cosPhi = 0.94 - (i / Math.max(1, total - 1)) * 1.48;
  const sinPhi = Math.sqrt(Math.max(0.05, 1 - cosPhi * cosPhi));
  const theta = i * Math.PI * (3 - Math.sqrt(5)) + (rng() - 0.5) * 0.4;
  const [nx, ny, nz] = [Math.cos(theta) * sinPhi, cosPhi, Math.sin(theta) * sinPhi];
  const radScale = 0.84 + rng() * 0.16;
  const [px, py, pz] = [
    cx + nx * lobe.rx * radScale,
    cy + ny * lobe.ry * radScale,
    cz + nz * lobe.rz * radScale,
  ];
  const tilt = (rng() - 0.5) * 0.9;
  const dir = normVec(
    -Math.sin(theta) * Math.cos(tilt) + nx * 0.45,
    Math.sin(tilt) * 0.65 + Math.max(0.15, ny * 0.45),
    Math.cos(theta) * Math.cos(tilt) + nz * 0.45,
  );
  const len = 0.78 + rng() * 0.35;
  const hFrac = Math.max(0, Math.min(1, (py - (topY - 4.4)) / 5.4));
  const ao = 0.62 + 0.4 * hFrac;
  const tone = palette[(i + Math.floor(rng() * palette.length)) % palette.length]!;
  const halfWidth = 0.4 + rng() * 0.15;
  const rollRad = rng() * Math.PI;
  const card: BotanicalCard = {
    cell,
    origin: [px - dir[0] * len * 0.44, py - dir[1] * len * 0.44, pz - dir[2] * len * 0.44],
    tip: [px + dir[0] * len * 0.56, py + dir[1] * len * 0.56, pz + dir[2] * len * 0.56],
    halfWidth,
    rollRad,
    innerTint: toLinear(shade(tone, ao * 0.78)),
    outerTint: toLinear(shade(tone, ao)),
    swayWeight: 0.45 + 0.45 * hFrac,
    lobeCenter: lobe.center,
  };
  cards.push(card);
  if (i % 2 === 0) cards.push({ ...card, halfWidth: halfWidth * 0.92, rollRad: rollRad + 1.48 });
};

/** Builds 3-6 rounded overlapping sub-dome broadleaf foliage lobes with grounded dark inner core. */
export const buildBroadleafCanopy = (
  rng: () => number,
  cell: 'broadleaf_cluster' | 'birch_spray',
  topY: number,
): BotanicalCard[] => {
  const cards: BotanicalCard[] = [];
  const palette: readonly SrgbRgb[] =
    cell === 'birch_spray'
      ? [srgb(0.38, 0.52, 0.29), srgb(0.41, 0.54, 0.31), srgb(0.43, 0.56, 0.32)]
      : [srgb(0.28, 0.43, 0.23), srgb(0.32, 0.48, 0.26), srgb(0.37, 0.52, 0.28)];
  const lobes = cell === 'birch_spray' ? buildBirchLobes(rng) : buildOakLobes(rng);
  for (const lobe of lobes) {
    pushCoreLobeCards(cards, lobe, cell, palette, rng);
    for (let i = 0; i < lobe.shellCount; i += 1) {
      appendShellSampleCards(cards, lobe, cell, palette, topY, i, lobe.shellCount, rng);
    }
  }
  return cards;
};
