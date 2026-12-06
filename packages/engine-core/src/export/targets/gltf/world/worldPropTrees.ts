import { srgb, toLinear, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
import type { FloraCellId } from './worldFloraTex';
import {
  DIRS_4,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  downsampleRawLeafVolume,
  pruneDisconnected,
  setCell,
  shade,
  shadeLeafVolume,
  voxelKey,
  type BotanicalCard,
  type PropCell,
  type VoxelGrid,
} from './worldPropGrid';

export {
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  downsampleRawLeafVolume,
  pruneDisconnected,
  setCell,
  shade,
  shadeLeafVolume,
  voxelKey,
  type BotanicalCard,
  type PropCell,
  type VoxelGrid,
};

export const OAK_BARK: SrgbRgb = srgb(0.62, 0.44, 0.29);
const BIRCH_BARK: SrgbRgb = srgb(0.95, 0.93, 0.88);
export const PALM_BARK: SrgbRgb = srgb(0.7, 0.54, 0.36);
export const DEAD_BARK: SrgbRgb = srgb(0.62, 0.56, 0.48);
export const ROCK_MOSS: SrgbRgb = srgb(0.42, 0.56, 0.28);
export const MARKER_WOOD: SrgbRgb = srgb(0.62, 0.46, 0.3);

const TREE_VOXEL = 0.6;
/** Minimum local Y (metres) for tree leaf crowns so walkable headroom stays >= 2.8m after scale. */
export const TREE_CROWN_BASE_M = 3.5;

/** Quantizes a tint scale into 2 discrete bark bands so greedy meshing merges bark faces cleanly. */
const barkTint = (bark: SrgbRgb, rng: () => number): SrgbRgb =>
  shade(bark, rng() < 0.35 ? 0.9 : 1.0);

export const addRootFlare = (
  cells: Map<number, PropCell>,
  role: PropSurfaceRole,
  bark: SrgbRgb,
  rng: () => number,
  spurs: number,
): void => {
  for (let y = 0; y <= 1; y += 1) setCell(cells, 0, y, 0, role, barkTint(bark, rng));
  for (let i = 0; i < Math.min(spurs, DIRS_4.length); i += 1) {
    const [dx, dz] = DIRS_4[i]!;
    setCell(cells, dx, 0, dz, role, barkTint(bark, rng));
    if (rng() < 0.75) setCell(cells, dx * 2, 0, dz * 2, role, barkTint(bark, rng));
    if (rng() < 0.7) setCell(cells, dx, 1, dz, role, barkTint(bark, rng));
  }
};

const stepToward = (cur: number, target: number): number =>
  cur < target ? cur + 1 : cur > target ? cur - 1 : cur;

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
  setCell(cells, px, py, pz, role, barkTint(bark, rng));
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const x = Math.round(from[0] + (to[0] - from[0]) * t);
    const y = Math.max(0, Math.round(from[1] + (to[1] - from[1]) * t));
    const z = Math.round(from[2] + (to[2] - from[2]) * t);
    while (px !== x || pz !== z || py !== y) {
      if (px !== x) px = stepToward(px, x);
      else if (pz !== z) pz = stepToward(pz, z);
      else py = stepToward(py, y);
      setCell(cells, px, py, pz, role, barkTint(bark, rng));
    }
  }
};

/** Grounded oak voxel trunk with primary limbs tucked under the lower canopy shade. */
export const buildOakTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 8; y += 1) {
    const leanX = y >= 5 ? 1 : 0;
    if (y === 5) setCell(cells, 0, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    setCell(cells, leanX, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    if (y <= 3) setCell(cells, 1, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    if (y <= 2) setCell(cells, 0, y, 1, 'prop_bark', barkTint(OAK_BARK, rng));
  }
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + 0.35 + rng() * 0.4;
    const dist = 1.6 + rng() * 0.6;
    const target: [number, number, number] = [
      1 + Math.cos(a) * dist,
      7.2 + (i % 2) * 0.6,
      Math.sin(a) * dist,
    ];
    addLimb(cells, [1, 6 + (i % 2), 0], target, 'prop_bark', OAK_BARK, rng);
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

/** Grounded pale birch voxel trunk with slender upper limbs tucked inside leaf pads. */
export const buildBirchTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark_pale', BIRCH_BARK, rng, 3);
  let [cx, cz] = [0, 0];
  for (let y = 1; y <= 14; y += 1) {
    if (y === 5 || y === 10) {
      setCell(cells, cx, y, cz, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
      cx += rng() < 0.5 ? 1 : -1;
    }
    if (y === 8) {
      setCell(cells, cx, y, cz, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
      cz += rng() < 0.5 ? 1 : -1;
    }
    setCell(cells, cx, y, cz, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
  }
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + rng() * 0.5;
    const by = 8 + i * 1.4;
    const target: [number, number, number] = [
      cx + Math.cos(a) * 1.5,
      by + 0.5,
      cz + Math.sin(a) * 1.5,
    ];
    addLimb(cells, [cx, Math.floor(by - 1), cz], target, 'prop_bark_pale', BIRCH_BARK, rng);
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
      setCell(cells, cx, y, 0, 'prop_bark', barkTint(DEAD_BARK, rng));
      cx += 1;
    }
    setCell(cells, cx, y, 0, 'prop_bark', barkTint(DEAD_BARK, rng));
    if (y <= 3) setCell(cells, 0, y, 1, 'prop_bark', barkTint(DEAD_BARK, rng));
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

interface VoxelDomeSpec {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

const fillSteppedSlab = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  cx: number,
  cz: number,
  y0: number,
  y1: number,
  radX: number,
  radZ: number,
  voxelSize: number,
): void => {
  // Snap slab bounds to even 2-cell steps at 0.5m so tiers align cleanly for 60-75% greedy merge.
  const snap = voxelSize <= 0.5 ? 2 : 1;
  const align = (v: number) => Math.round(v / snap) * snap;
  const [x0, x1] = [align((cx - radX) / voxelSize), align((cx + radX) / voxelSize)];
  const [z0, z1] = [align((cz - radZ) / voxelSize), align((cz + radZ) / voxelSize)];
  const hw = Math.max(1, Math.round((x1 - x0) * 0.5));
  const hd = Math.max(1, Math.round((z1 - z0) * 0.5));
  const cornerCut = hw >= 4 && hd >= 4 ? (voxelSize <= 0.5 ? 2 : 1) : 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const ex = Math.min(x - x0, x1 - x);
      for (let z = z0; z <= z1; z += 1) {
        const ez = Math.min(z - z0, z1 - z);
        if (ex + ez >= cornerCut) raw.set(voxelKey(x, y, z), role);
      }
    }
  }
};

const fillVoxelDome = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  dome: VoxelDomeSpec,
  voxelSize: number,
  minCellY: number,
): void => {
  const tierH = voxelSize <= 0.5 ? 2 : 1;
  // Align dome base Y to tierH multiples (e.g. 8, 10, 12, 14, 16) so 2-cell walls never cross 4-cell UV tile seams.
  const rawBase = Math.round((dome.cy - dome.ry * 0.45) / voxelSize);
  const baseCellY = Math.max(minCellY, Math.round(rawBase / tierH) * tierH);
  const totalLayers = Math.max(4, Math.round((dome.ry * 1.5) / voxelSize));
  const tierCount = Math.max(2, Math.min(3, Math.ceil(totalLayers / tierH)));
  for (let t = 0; t < tierCount; t += 1) {
    const scale = t === 0 ? 1.0 : t === 1 ? 0.72 : 0.46;
    const y0 = baseCellY + t * tierH;
    const y1 = y0 + tierH - 1;
    fillSteppedSlab(
      raw,
      role,
      dome.cx,
      dome.cz,
      y0,
      y1,
      dome.rx * scale,
      dome.rz * scale,
      voxelSize,
    );
  }
};

/** Adds 1-2 block hanging outer rim skirts along cardinal lobe perimeters while preserving headroom. */
const addHangingRimSkirt = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  minCellY: number,
  dropBlocks: number,
): void => {
  const rimKeys: number[] = [];
  for (const key of raw.keys()) {
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    if (y - 1 < minCellY || raw.has(voxelKey(x, y - 1, z))) continue;
    const isCardinalRim = DIRS_4.some(([dx, dz]) => !raw.has(voxelKey(x + dx, y, z + dz)));
    if (isCardinalRim && ((Math.floor((x + 512) / 4) + Math.floor((z + 512) / 4)) & 1) === 0) {
      rimKeys.push(key);
    }
  }
  for (const key of rimKeys) {
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    for (let d = 1; d <= dropBlocks; d += 1) {
      if (y - d >= minCellY) raw.set(voxelKey(x, y - d, z), role);
    }
  }
};

/** Oak: 5 overlapping hemispherical voxel domes (5.0m-6.8m span), flat under-tiers, hanging skirts. */
export const buildOakLeafGrid = (rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(4.0 / baseSize);
  const domes: VoxelDomeSpec[] = [
    { cx: 0, cy: 6.2, cz: 0, rx: 2.5, ry: 2.2, rz: 2.5 },
    { cx: 0, cy: 7.8, cz: 0, rx: 1.8, ry: 1.5, rz: 1.8 },
  ];
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + 0.35 + rng() * 0.25;
    const dist = 1.6 + rng() * 0.3;
    domes.push({
      cx: Math.cos(a) * dist,
      cy: 4.8 + (i % 2) * 0.8,
      cz: Math.sin(a) * dist,
      rx: 1.7,
      ry: 1.5,
      rz: 1.7,
    });
  }
  for (const dome of domes) fillVoxelDome(raw, 'prop_leaf_broad', dome, baseSize, minCellY);
  addHangingRimSkirt(raw, 'prop_leaf_broad', minCellY, 2);
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.24, 0.42, 0.26), srgb(0.56, 0.72, 0.32));
};

/** Birch: airy horizontal-stepped voxel leaf pads with sunlit golden-lime upper tiers. */
export const buildBirchLeafGrid = (rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(4.0 / baseSize);
  const padH = 2;
  const pads: readonly (readonly [number, number, number, number])[] = [
    [-1.0, 4.0, -0.5, 1.5],
    [1.0, 5.0, 0.5, 1.5],
    [-0.5, 7.0, 1.0, 1.4],
    [0.5, 8.0, -1.0, 1.4],
    [0, 10.0, 0, 1.6],
  ];
  const jitter = (rng() - 0.5) * 0.2;
  for (let i = 0; i < pads.length; i += 1) {
    const [px, py, pz, pr] = pads[i]!;
    const y0 = Math.max(minCellY, Math.round(py / baseSize));
    fillSteppedSlab(
      raw,
      'prop_leaf_birch',
      px + jitter,
      pz - jitter,
      y0,
      y0 + padH - 1,
      pr,
      pr,
      baseSize,
    );
    if (i === pads.length - 1) {
      fillSteppedSlab(
        raw,
        'prop_leaf_birch',
        px,
        pz,
        y0 + padH,
        y0 + padH * 2 - 1,
        pr * 0.65,
        pr * 0.65,
        baseSize,
      );
    }
  }
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.32, 0.5, 0.28), srgb(0.76, 0.84, 0.36));
};

/** Pine / Conifer: crisp stepped pyramidal voxel block whorls tapering to a voxel spire tip. */
export const buildConiferLeafGrid = (rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(4.0 / baseSize);
  const maxCellY = Math.round(15.2 / baseSize);
  const whorlStep = Math.round(2.0 / baseSize);
  const numWhorls = Math.floor((maxCellY - minCellY) / whorlStep);
  const jitter = (rng() - 0.5) * 0.12;
  for (let w = 0; w < numWhorls; w += 1) {
    const frac = w / numWhorls;
    const y0 = minCellY + w * whorlStep;
    const baseR = 3.2 * (1 - frac * 0.8) + jitter;
    fillSteppedSlab(raw, 'prop_leaf_needle', 0, 0, y0, y0 + whorlStep - 1, baseR, baseR, baseSize);
  }
  for (let y = minCellY + numWhorls * whorlStep; y <= maxCellY + 1; y += 1)
    raw.set(voxelKey(0, y, 0), 'prop_leaf_needle');
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.18, 0.34, 0.27), srgb(0.38, 0.54, 0.32));
};

/** Places subtle 0.3m outer rim sprig accents (10-15% max) on select outer crown corners for LOD0. */
export const buildCrownRimSprigs = (
  leafGrid: VoxelGrid,
  cell: FloraCellId,
  innerTone: SrgbRgb,
  outerTone: SrgbRgb,
  swayRange: readonly [number, number],
  rng: () => number,
  maxCards: number,
): BotanicalCard[] => {
  const candidates: number[] = [];
  for (const key of leafGrid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    let emptyHoriz = 0;
    for (const [dx, dz] of DIRS_4)
      if (!leafGrid.cells.has(voxelKey(x + dx, y, z + dz))) emptyHoriz += 1;
    if (emptyHoriz >= 2) candidates.push(key);
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => a - b);
  const stride = Math.max(1, Math.floor(candidates.length / maxCards));
  const cards: BotanicalCard[] = [];
  for (let i = 0; i < candidates.length && cards.length < maxCards; i += stride) {
    const key = candidates[i]!;
    const [x, y, z] = [decodeVoxelX(key), decodeVoxelY(key), decodeVoxelZ(key)];
    const rLen = Math.hypot(x, z) || 1;
    const [nx, nz] = [x / rLen, z / rLen];
    const [ox, oy, oz] = [
      (x + nx * 0.45) * leafGrid.size,
      (y + 0.45) * leafGrid.size,
      (z + nz * 0.45) * leafGrid.size,
    ];
    const span = 0.28 + rng() * 0.06; // ~0.3m outer rim sprig accent
    const tip: readonly [number, number, number] = [
      ox + nx * span,
      oy + (0.12 + rng() * 0.14),
      oz + nz * span,
    ];
    const sway = swayRange[0] + (swayRange[1] - swayRange[0]) * 0.75;
    cards.push({
      cell,
      origin: [ox, oy, oz],
      tip,
      halfWidth: 0.19 + rng() * 0.04,
      rollRad: 0.35 + rng() * 0.8,
      innerTint: toLinear(innerTone),
      outerTint: toLinear(outerTone),
      swayWeight: sway,
    });
  }
  return cards;
};
