import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';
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
import { buildCrownBotanicalShell, type BotanicalShellSpec } from './worldPropShell';

export {
  buildCrownBotanicalShell,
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
  type BotanicalShellSpec,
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

const fillChamferedDisc = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  cx: number,
  cz: number,
  y: number,
  radX: number,
  radZ: number,
  baseSize: number,
): void => {
  const cxI = Math.round(cx / baseSize);
  const czI = Math.round(cz / baseSize);
  const rx = Math.max(1, Math.round(radX / baseSize));
  const rz = Math.max(1, Math.round(radZ / baseSize));
  const cornerCut = rx >= 3 && rz >= 3 ? 2 : rx >= 2 && rz >= 2 ? 1 : 0;
  for (let dx = -rx; dx <= rx; dx += 1) {
    const ex = rx - Math.abs(dx);
    for (let dz = -rz; dz <= rz; dz += 1) {
      const ez = rz - Math.abs(dz);
      if (ex + ez >= cornerCut) raw.set(voxelKey(cxI + dx, y, czI + dz), role);
    }
  }
};

const fillRoundedDome = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  dome: VoxelDomeSpec,
  baseSize: number,
  minCellY: number,
): void => {
  const y0 = Math.max(minCellY, Math.round((dome.cy - dome.ry * 0.45) / baseSize));
  const y1 = Math.max(y0 + 2, Math.round((dome.cy + dome.ry * 0.65) / baseSize));
  const span = Math.max(1, y1 - y0);
  // Crisp rounded pad tiers (1.0m max vertical wall, chamfered top/corners — zero 2m slabs).
  for (let y = y0; y <= y1; y += 1) {
    const t = (y - y0) / span;
    const profile = t <= 0.45 ? 1.0 : t <= 0.78 ? 0.75 : 0.5;
    fillChamferedDisc(
      raw,
      role,
      dome.cx,
      dome.cz,
      y,
      dome.rx * profile,
      dome.rz * profile,
      baseSize,
    );
  }
};

/** Oak: recessed organic multi-dome porous voxel core (0.4m inset behind 2.5D cluster shell). */
export const buildOakLeafGrid = (rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(4.0 / baseSize);
  const domes: VoxelDomeSpec[] = [
    { cx: 0, cy: 6.1, cz: 0, rx: 2.1, ry: 1.9, rz: 2.1 },
    { cx: 0, cy: 7.7, cz: 0, rx: 1.45, ry: 1.35, rz: 1.45 },
  ];
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + 0.35 + rng() * 0.25;
    const dist = 1.4 + rng() * 0.25;
    domes.push({
      cx: Math.cos(a) * dist,
      cy: 5.0 + (i % 2) * 0.7,
      cz: Math.sin(a) * dist,
      rx: 1.4,
      ry: 1.25,
      rz: 1.4,
    });
  }
  for (const dome of domes) fillRoundedDome(raw, 'prop_leaf_broad', dome, baseSize, minCellY);
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.24, 0.42, 0.26), srgb(0.56, 0.72, 0.32));
};

/** Birch: recessed airy rounded leaf-pad domes with sunlit golden-lime upper tiers. */
export const buildBirchLeafGrid = (rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(4.0 / baseSize);
  const pads: readonly (readonly [number, number, number, number, number])[] = [
    [-0.95, 4.7, -0.45, 1.25, 0.95],
    [0.95, 5.6, 0.45, 1.25, 0.95],
    [-0.45, 7.4, 0.9, 1.18, 0.95],
    [0.5, 8.5, -0.9, 1.18, 0.95],
    [0, 10.3, 0, 1.32, 1.05],
    [0, 11.4, 0, 0.9, 0.85],
  ];
  const jitter = (rng() - 0.5) * 0.16;
  for (const [px, py, pz, pr, pry] of pads) {
    fillRoundedDome(
      raw,
      'prop_leaf_birch',
      { cx: px + jitter, cy: py, cz: pz - jitter, rx: pr, ry: pry, rz: pr },
      baseSize,
      minCellY,
    );
  }
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.32, 0.5, 0.28), srgb(0.76, 0.84, 0.36));
};

const fillChamferedLayer = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  y: number,
  radiusM: number,
  baseSize: number,
  crossOnly = false,
): void => {
  const nMax = crossOnly ? 1 : Math.max(1, Math.round(radiusM / baseSize));
  const cornerCut = crossOnly ? 1 : nMax >= 4 ? 2 : nMax >= 2 ? 1 : 0;
  for (let x = -nMax; x <= nMax; x += 1) {
    const ex = nMax - Math.abs(x);
    for (let z = -nMax; z <= nMax; z += 1) {
      if (ex + (nMax - Math.abs(z)) >= cornerCut) raw.set(voxelKey(x, y, z), role);
    }
  }
};

/** Pine / Conifer: sawtooth whorl taper stepping on every 0.5m layer with chamfered corners and cluster apex. */
export const buildConiferLeafGrid = (rng: () => number, voxelSize = 0.5): VoxelGrid => {
  const baseSize = 0.5;
  const raw = new Map<number, PropSurfaceRole>();
  const minCellY = Math.ceil(4.0 / baseSize);
  const topWhorlY = 25;
  const jitter = (rng() - 0.5) * 0.1;
  for (let y = minCellY; y <= topWhorlY; y += 1) {
    const phase = (y - minCellY) % 3;
    const frac = (y - minCellY) / (topWhorlY - minCellY);
    const spineR = 2.35 * (1 - frac * 0.72) + jitter;
    const whorlDelta = phase === 0 ? 0.42 : phase === 1 ? 0.02 : -0.36;
    const rM = Math.max(0.5, spineR + whorlDelta);
    fillChamferedLayer(raw, 'prop_leaf_needle', y, rM, baseSize, rM <= 0.55);
  }
  fillChamferedLayer(raw, 'prop_leaf_needle', 26, 1.0, baseSize);
  fillChamferedLayer(raw, 'prop_leaf_needle', 27, 0.6, baseSize);
  fillChamferedLayer(raw, 'prop_leaf_needle', 28, 0.5, baseSize, true);
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.18, 0.34, 0.27), srgb(0.38, 0.54, 0.32));
};
