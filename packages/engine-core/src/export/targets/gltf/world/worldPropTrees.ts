import { srgb, type SrgbRgb } from '../../../../textures/colorSpace';
import type { PropSurfaceRole } from './worldAtlasPbr';

export interface PropCell {
  readonly role: PropSurfaceRole;
  readonly tint: SrgbRgb;
}

/** Voxel edge length in metres and the authored cell (role + sRGB tint) of each `x,y,z` cell. */
export interface VoxelGrid {
  readonly size: number;
  readonly cells: ReadonlyMap<string, PropCell | SrgbRgb>;
}

export const voxelKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export const OAK_BARK: SrgbRgb = srgb(0.62, 0.44, 0.29);
const BIRCH_BARK: SrgbRgb = srgb(0.96, 0.94, 0.89);
export const PALM_BARK: SrgbRgb = srgb(0.72, 0.55, 0.37);
export const DEAD_BARK: SrgbRgb = srgb(0.64, 0.58, 0.5);
export const ROCK_MOSS: SrgbRgb = srgb(0.42, 0.62, 0.28);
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

const mixRgb = (a: SrgbRgb, b: SrgbRgb, t: number): SrgbRgb =>
  srgb(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);

export interface Blob {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

const fillBlob = (
  cells: Map<string, PropCell>,
  b: Blob,
  rng: () => number,
  paint: (x: number, y: number, z: number) => PropCell,
  roughness: number,
): void => {
  for (let y = Math.max(0, Math.floor(b.cy - b.ry)); y <= Math.ceil(b.cy + b.ry); y += 1) {
    for (let x = Math.floor(b.cx - b.rx); x <= Math.ceil(b.cx + b.rx); x += 1) {
      for (let z = Math.floor(b.cz - b.rz); z <= Math.ceil(b.cz + b.rz); z += 1) {
        const d = Math.hypot((x - b.cx) / b.rx, (y - b.cy) / b.ry, (z - b.cz) / b.rz);
        if (d <= 1 - rng() * roughness) cells.set(voxelKey(x, y, z), paint(x, y, z));
      }
    }
  }
};

export const fillBlobs = (
  cells: Map<string, PropCell>,
  blobs: readonly Blob[],
  rng: () => number,
  paint: (x: number, y: number, z: number) => PropCell,
  roughness = 0.25,
): void => {
  for (const b of blobs) fillBlob(cells, b, rng, paint, roughness);
};

export const foliagePaint =
  (rng: () => number, role: PropSurfaceRole, base: SrgbRgb, tip: SrgbRgb): (() => PropCell) =>
  () => {
    const rgb = shade(base, 0.92 + rng() * 0.16);
    const tint = rng() < 0.16 ? mixRgb(rgb, tip, 0.6) : rgb;
    return { role, tint };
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

export const stepToward = (cur: number, target: number): number =>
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

const addLimb = (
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

export const buildOakTree = (rng: () => number, leaf: SrgbRgb, tip: SrgbRgb): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark', OAK_BARK, rng, 4);
  for (let y = 1; y <= 9; y += 1) {
    const leanX = y >= 5 ? 1 : 0;
    if (y === 5) setCell(cells, 0, y, 0, 'prop_bark', shade(OAK_BARK, 0.92 + rng() * 0.16));
    setCell(cells, leanX, y, 0, 'prop_bark', shade(OAK_BARK, 0.92 + rng() * 0.16));
    if (y <= 3) setCell(cells, 1, y, 0, 'prop_bark', shade(OAK_BARK, 0.9 + rng() * 0.16));
    if (y <= 2) setCell(cells, 0, y, 1, 'prop_bark', shade(OAK_BARK, 0.9 + rng() * 0.16));
  }
  const blobs: Blob[] = [{ cx: 0.6, cy: 11.2, cz: 0, rx: 3.6, ry: 2.2, rz: 3.5 }];
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2 + rng() * 0.65;
    const dist = 2.6 + rng() * 1.4;
    const [bx, bz] = [Math.cos(a) * dist, Math.sin(a) * dist];
    const by = 9.5 + (i % 3) * 1.6 + rng() * 1.4;
    addLimb(
      cells,
      [1, 6 + (i % 2), 0],
      [bx * 0.85, by - 0.5, bz * 0.85],
      'prop_bark',
      OAK_BARK,
      rng,
    );
    blobs.push({
      cx: bx,
      cy: by,
      cz: bz,
      rx: 2.1 + rng() * 0.9,
      ry: 1.5 + rng() * 0.7,
      rz: 2.1 + rng() * 0.9,
    });
  }
  blobs.push({ cx: 0.4, cy: 14.2, cz: -0.4, rx: 2.5, ry: 1.6, rz: 2.4 });
  fillBlobs(cells, blobs, rng, foliagePaint(rng, 'prop_leaf_broad', leaf, tip), 0.26);
  pruneDisconnected(cells);
  return { size: TREE_VOXEL, cells };
};

export const buildBirchTree = (rng: () => number, leaf: SrgbRgb, tip: SrgbRgb): VoxelGrid => {
  const cells = new Map<string, PropCell>();
  addRootFlare(cells, 'prop_bark_pale', BIRCH_BARK, rng, 3);
  let [cx, cz] = [0, 0];
  for (let y = 1; y <= 15; y += 1) {
    if (y === 5 || y === 10) {
      setCell(cells, cx, y, cz, 'prop_bark_pale', shade(BIRCH_BARK, 0.94 + rng() * 0.1));
      cx += rng() < 0.5 ? 1 : -1;
    }
    if (y === 7) {
      setCell(cells, cx, y, cz, 'prop_bark_pale', shade(BIRCH_BARK, 0.94 + rng() * 0.1));
      cz += rng() < 0.5 ? 1 : -1;
    }
    setCell(cells, cx, y, cz, 'prop_bark_pale', shade(BIRCH_BARK, 0.94 + rng() * 0.1));
  }
  const blobs: Blob[] = [{ cx, cy: 15.8, cz, rx: 2.4, ry: 1.8, rz: 2.4 }];
  for (let i = 0; i < 5; i += 1) {
    const a = (i / 5) * Math.PI * 2 + rng() * 0.6;
    const bx = cx + Math.cos(a) * (2.2 + rng() * 1.1);
    const bz = cz + Math.sin(a) * (2.2 + rng() * 1.1);
    const by = 10.2 + i * 1.2 + rng() * 0.8;
    addLimb(
      cells,
      [cx, 8 + Math.floor(i / 2) * 2, cz],
      [bx * 0.8, by, bz * 0.8],
      'prop_bark_pale',
      BIRCH_BARK,
      rng,
    );
    blobs.push({
      cx: bx,
      cy: by,
      cz: bz,
      rx: 1.7 + rng() * 0.7,
      ry: 1.3 + rng() * 0.6,
      rz: 1.7 + rng() * 0.7,
    });
  }
  fillBlobs(cells, blobs, rng, foliagePaint(rng, 'prop_leaf_broad', leaf, tip), 0.28);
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
