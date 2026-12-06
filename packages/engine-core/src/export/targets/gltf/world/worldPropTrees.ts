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
  type PropCell,
  type VoxelGrid,
};

export const OAK_BARK: SrgbRgb = srgb(0.62, 0.44, 0.29);
const BIRCH_BARK: SrgbRgb = srgb(0.95, 0.93, 0.88);
export const PALM_BARK: SrgbRgb = srgb(0.7, 0.54, 0.36);
export const DEAD_BARK: SrgbRgb = srgb(0.62, 0.56, 0.48);
export const ROCK_MOSS: SrgbRgb = srgb(0.42, 0.56, 0.28);
export const MARKER_WOOD: SrgbRgb = srgb(0.62, 0.46, 0.3);

const TREE_VOXEL = 0.5;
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
      const [dx, dy, dz] = [Math.abs(x - px), Math.abs(y - py), Math.abs(z - pz)];
      if (dy >= dx && dy >= dz) py = stepToward(py, y);
      else if (dx >= dz) px = stepToward(px, x);
      else pz = stepToward(pz, z);
      setCell(cells, px, py, pz, role, barkTint(bark, rng));
    }
  }
};

/** Grounded centered oak trunk whose primary limbs tuck cleanly inside the 1x1x1m crown. */
export const buildOakTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 9; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    if (y <= 3) setCell(cells, 1, y, 0, 'prop_bark', barkTint(OAK_BARK, rng));
    if (y <= 2) setCell(cells, 0, y, 1, 'prop_bark', barkTint(OAK_BARK, rng));
  }
  const limbTargets: readonly (readonly [number, number, number])[] = [
    [1, 9, 1],
    [-1, 9, 1],
    [-1, 9, -1],
    [1, 9, -1],
  ];
  for (const target of limbTargets) {
    addLimb(cells, [0, 7, 0], target, 'prop_bark', OAK_BARK, rng);
  }
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

/** Grounded slender pale birch trunk centered cleanly inside the 1x1x1m leaf pads. */
export const buildBirchTree = (rng: () => number): VoxelGrid => {
  const cells = new Map<number, PropCell>();
  addRootFlare(cells, 'prop_bark_pale', BIRCH_BARK, rng, 3);
  for (let y = 1; y <= 19; y += 1) {
    setCell(cells, 0, y, 0, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
    if (y === 12 || y === 15) {
      const [bx, bz] = y === 12 ? [1, 0] : [0, 1];
      setCell(cells, bx, y, bz, 'prop_bark_pale', barkTint(BIRCH_BARK, rng));
    }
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

const fillCross = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  y: number,
  maxDist: number,
): void => {
  for (let x = -maxDist; x <= maxDist; x += 1) {
    for (let z = -maxDist; z <= maxDist; z += 1) {
      if (Math.abs(x) + Math.abs(z) <= maxDist) raw.set(voxelKey(x, y, z), role);
    }
  }
};

const fillBox = (
  raw: Map<number, PropSurfaceRole>,
  role: PropSurfaceRole,
  y: number,
  rx: number,
  rz: number,
): void => {
  for (let x = -rx; x <= rx; x += 1) {
    for (let z = -rz; z <= rz; z += 1) raw.set(voxelKey(x, y, z), role);
  }
};

/** Oak: iconic 1x1x1m multi-dome broadleaf crown (5m x 4m x 5m, organic stepped lower skirt). */
export const buildOakLeafGrid = (rng: () => number, voxelSize = 1.0): VoxelGrid => {
  const baseSize = 1.0;
  const raw = new Map<number, PropSurfaceRole>();
  // y=4: stepped organic lower skirt (cross + 2 deterministic/rng diagonal lobes, never a flat slab).
  fillCross(raw, 'prop_leaf_broad', 4, 1);
  const skirtCorners: readonly (readonly [number, number])[] = [
    [1, 1],
    [-1, -1],
    [-1, 1],
    [1, -1],
  ];
  const skirtPick = Math.floor(rng() * 4);
  for (let i = 0; i < 2; i += 1) {
    const [sx, sz] = skirtCorners[(skirtPick + i * 2) % 4]!;
    raw.set(voxelKey(sx, 4, sz), 'prop_leaf_broad');
  }
  // y=5: 5m wide dome equator + 4 shoulder lobes.
  fillCross(raw, 'prop_leaf_broad', 5, 2);
  const shoulders: readonly (readonly [number, number])[] = [
    [2, 1],
    [-2, -1],
    [-1, 2],
    [1, -2],
    [2, -1],
    [-2, 1],
    [1, 2],
    [-1, -2],
  ];
  const off = rng() < 0.5 ? 0 : 4;
  for (let i = 0; i < 4; i += 1) {
    const [sx, sz] = shoulders[off + i]!;
    raw.set(voxelKey(sx, 5, sz), 'prop_leaf_broad');
  }
  // y=6..7: rounded upper dome tiers.
  fillBox(raw, 'prop_leaf_broad', 6, 1, 1);
  fillCross(raw, 'prop_leaf_broad', 7, 1);
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.84, 0.9, 0.78), srgb(0.96, 1.0, 0.86));
};

/** Birch: airy 1x1x1m sunlit pad clusters enclosing the centered slender trunk. */
export const buildBirchLeafGrid = (rng: () => number, voxelSize = 1.0): VoxelGrid => {
  const baseSize = 1.0;
  const raw = new Map<number, PropSurfaceRole>();
  for (let y = 4; y <= 10; y += 1) raw.set(voxelKey(0, y, 0), 'prop_leaf_birch');
  const flip = rng() < 0.5 ? 1 : -1;
  const pads: readonly (readonly [number, number, number])[] = [
    [-flip, 4, 0],
    [0, 4, -flip],
    [flip, 5, 0],
    [0, 5, flip],
    [flip, 5, flip],
    [-flip, 6, flip],
    [flip, 6, -flip],
    [-flip, 7, 0],
    [flip, 7, 0],
    [0, 7, flip],
    [0, 8, -flip],
    [flip, 8, 0],
    [-flip, 8, 0],
    [-flip, 8, -flip],
    [0, 9, flip],
    [-flip, 9, 0],
    [flip, 9, 0],
    [0, 10, -flip],
  ];
  for (const [x, y, z] of pads) raw.set(voxelKey(x, y, z), 'prop_leaf_birch');
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.88, 0.94, 0.8), srgb(0.98, 1.0, 0.86));
};

/** Pine / Conifer: classic tiered 1x1x1m evergreen pyramid tapering cleanly to a 1x1x1m apex. */
export const buildConiferLeafGrid = (rng: () => number, voxelSize = 1.0): VoxelGrid => {
  const baseSize = 1.0;
  const raw = new Map<number, PropSurfaceRole>();
  fillCross(raw, 'prop_leaf_needle', 4, 2);
  raw.set(voxelKey(0, 5, 0), 'prop_leaf_needle');
  fillBox(raw, 'prop_leaf_needle', 6, 1, 1);
  raw.set(voxelKey(0, 7, 0), 'prop_leaf_needle');
  fillCross(raw, 'prop_leaf_needle', 8, 1);
  raw.set(voxelKey(0, 9, 0), 'prop_leaf_needle');
  fillCross(raw, 'prop_leaf_needle', 10, 1);
  if (rng() < 0.5) raw.set(voxelKey(1, 11, 0), 'prop_leaf_needle');
  for (let y = 11; y <= 14; y += 1) raw.set(voxelKey(0, y, 0), 'prop_leaf_needle');
  const gridRaw =
    voxelSize > baseSize
      ? downsampleRawLeafVolume(raw, baseSize, voxelSize, TREE_CROWN_BASE_M)
      : raw;
  return shadeLeafVolume(gridRaw, voxelSize, srgb(0.8, 0.88, 0.84), srgb(0.92, 0.98, 0.9));
};
