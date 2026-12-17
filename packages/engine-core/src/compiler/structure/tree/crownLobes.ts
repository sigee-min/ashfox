import { worldBlockHash } from '../../../math/blockHash';
import { compareText } from '@ashfox/internal-contracts';

/** Minimal grid view needed to extract seeded `CrownLobe` records without coupling to structure contracts. */

interface CrownLobeGrid {
  readonly size: readonly [number, number, number];
  readonly originY?: number;
  readonly seed: number;
  readonly voxels: ArrayLike<number>;
  readonly states: readonly {
    readonly block: string;
    readonly descriptor: { readonly foliage: boolean };
  }[];
  readonly crownLobes?: readonly AuthoredCanopyLobe[];
  readonly treeHierarchy?: { readonly lobes: readonly CrownLobe[] };
}

export type Vec3Tuple = readonly [number, number, number];

export type QuatTuple = readonly [number, number, number, number];

/**
 * Canonical seeded crown-lobe descriptor shared by standalone tree structures, streamed world
 * chunks, and future tapered-branch attachment (#2618).
 */
export interface CrownLobe {
  /** Center of the foliage lobe in structure-local or world coordinates (metres). */
  readonly center: Vec3Tuple;
  /** Semi-axes (half-extents) [rx, ry, rz] in metres along the lobe's local frame. */
  readonly extent: Vec3Tuple;
  /** Unit quaternion [qx, qy, qz, qw] defining the lobe's stable orientation frame. */
  readonly orientation: QuatTuple;
  /** Stable species / leaf block identifier (e.g. 'oak_leaves', 'berry_leaves'). */
  readonly species: string;
  /** Stable tree / instance identity seed shared across all lobes of one tree. */
  readonly treeId: number;
  /** Stable deterministic index of this lobe within the tree (0..N-1). */
  readonly lobeIndex: number;
  /** Ground base Y (metres) for root-anchored continuous cantilever wind sway. */
  readonly baseY: number;
  /** Target foliage density in (0, 1]. */
  readonly density: number;
  /** Optional hanging droop curtain length in metres (e.g. weeping willow). */
  readonly droopM: number;
  /** Optional branch-tip attachment anchor (consumed by #2618 branch hierarchy). */
  readonly attachPoint?: Vec3Tuple;
  /** Optional parent limb id in the owning `TreeHierarchy` (`undefined` if unattached). */
  readonly parentLimbId?: number;
}

/** Authored canopy lobe recorded during structure evaluation before voxel compaction. */
export interface AuthoredCanopyLobe {
  readonly center: Vec3Tuple;
  readonly extent: Vec3Tuple;
  readonly species: string;
  /** Target foliage density fraction in (0, 1]. */
  readonly density: number;
  /** Core hollow carving fraction in [0, 1). */
  readonly hollow?: number;
  readonly droopM: number;
}

const quatFromYawY = (yawRad: number): QuatTuple => [
  0,
  Math.sin(yawRad * 0.5),
  0,
  Math.cos(yawRad * 0.5),
];

const quatFromEuler = (yaw: number, pitch: number, roll: number): QuatTuple => {
  const [cy, sy] = [Math.cos(yaw * 0.5), Math.sin(yaw * 0.5)];
  const [cp, sp] = [Math.cos(pitch * 0.5), Math.sin(pitch * 0.5)];
  const [cr, sr] = [Math.cos(roll * 0.5), Math.sin(roll * 0.5)];
  return [
    cr * sp * cy + sr * cp * sy,
    cr * cp * sy - sr * sp * cy,
    sr * cp * cy - cr * sp * sy,
    cr * cp * cy + sr * sp * sy,
  ];
};

const mulQuat = (a: QuatTuple, b: QuatTuple): QuatTuple => {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  const x = aw * bx + ax * bw + ay * bz - az * by;
  const y = aw * by - ax * bz + ay * bw + az * bx;
  const z = aw * bz + ax * by - ay * bx + az * bw;
  const w = aw * bw - ax * bx - ay * by - az * bz;
  const len = Math.hypot(x, y, z, w) || 1;
  return [x / len, y / len, z / len, w / len];
};

export const rotateVecByQuat = (v: Vec3Tuple, q: QuatTuple): Vec3Tuple => {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
};

export const seededLobeQuat = (seed: number, index: number): QuatTuple => {
  const h = worldBlockHash(index, seed & 0xffff, (seed >>> 16) & 0xffff, 0x51a7);
  const yaw = ((h & 0xff) / 255) * Math.PI * 2;
  const pitch = (((h >>> 8) & 0xff) / 255 - 0.5) * 0.24;
  const roll = (((h >>> 16) & 0xff) / 255 - 0.5) * 0.24;
  return quatFromEuler(yaw, pitch, roll);
};

const insideLobe = (x: number, y: number, z: number, lobe: AuthoredCanopyLobe): boolean => {
  const dx = (x - lobe.center[0]) / Math.max(0.5, lobe.extent[0] + 0.65);
  const dy = (y - lobe.center[1]) / Math.max(0.5, lobe.extent[1] + 0.65);
  const dz = (z - lobe.center[2]) / Math.max(0.5, lobe.extent[2] + 0.65);
  return dx * dx + dy * dy + dz * dz <= 1.25;
};

interface VoxelBucket {
  readonly species: string;
  sumX: number;
  sumY: number;
  sumZ: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}

const BUCKET_SPAN = 4;

const MAX_VOXEL_LOBES = 10;

const absorbBucket = (target: VoxelBucket, b: VoxelBucket): void => {
  target.sumX += b.sumX;
  target.sumY += b.sumY;
  target.sumZ += b.sumZ;
  target.minX = Math.min(target.minX, b.minX);
  target.maxX = Math.max(target.maxX, b.maxX);
  target.minY = Math.min(target.minY, b.minY);
  target.maxY = Math.max(target.maxY, b.maxY);
  target.minZ = Math.min(target.minZ, b.minZ);
  target.maxZ = Math.max(target.maxZ, b.maxZ);
  target.count += b.count;
};

const findClosestBucketPair = (
  merged: readonly VoxelBucket[],
): { readonly i: number; readonly j: number } | null => {
  let bestI = 0;
  let bestJ = 1;
  let bestD2 = Infinity;
  for (let i = 0; i < merged.length; i += 1) {
    const a = merged[i]!;
    const [ax, ay, az] = [a.sumX / a.count, a.sumY / a.count, a.sumZ / a.count];
    for (let j = i + 1; j < merged.length; j += 1) {
      const b = merged[j]!;
      if (a.species !== b.species) continue;
      const d2 =
        (ax - b.sumX / b.count) ** 2 + (ay - b.sumY / b.count) ** 2 + (az - b.sumZ / b.count) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestI = i;
        bestJ = j;
      }
    }
  }
  return Number.isFinite(bestD2) ? { i: bestI, j: bestJ } : null;
};

const mergeNearbyBuckets = (buckets: VoxelBucket[]): VoxelBucket[] => {
  const merged: VoxelBucket[] = buckets.map((b) => ({ ...b }));
  while (merged.length > MAX_VOXEL_LOBES) {
    const pair = findClosestBucketPair(merged);
    if (!pair) break;
    absorbBucket(merged[pair.i]!, merged[pair.j]!);
    merged.splice(pair.j, 1);
  }
  return merged;
};

const addToBucket = (
  buckets: Map<string, VoxelBucket>,
  species: string,
  lx: number,
  ly: number,
  lz: number,
): void => {
  const bx = Math.floor(lx / BUCKET_SPAN);
  const by = Math.floor(ly / BUCKET_SPAN);
  const bz = Math.floor(lz / BUCKET_SPAN);
  const key = `${species}|${bx},${by},${bz}`;
  const hit = buckets.get(key);
  if (hit) {
    hit.sumX += lx;
    hit.sumY += ly;
    hit.sumZ += lz;
    hit.minX = Math.min(hit.minX, lx);
    hit.minY = Math.min(hit.minY, ly);
    hit.minZ = Math.min(hit.minZ, lz);
    hit.maxX = Math.max(hit.maxX, lx);
    hit.maxY = Math.max(hit.maxY, ly);
    hit.maxZ = Math.max(hit.maxZ, lz);
    hit.count += 1;
    return;
  }
  buckets.set(key, {
    species,
    sumX: lx,
    sumY: ly,
    sumZ: lz,
    minX: lx,
    minY: ly,
    minZ: lz,
    maxX: lx,
    maxY: ly,
    maxZ: lz,
    count: 1,
  });
};

const bucketToLobe = (
  b: VoxelBucket,
  treeId: number,
  lobeIndex: number,
  baseY: number,
): CrownLobe => {
  const cx = b.sumX / b.count;
  const cy = b.sumY / b.count;
  const cz = b.sumZ / b.count;
  const rx = Math.max(0.72, (b.maxX - b.minX) * 0.5 + 0.42);
  const ry = b.maxY === b.minY ? 0.45 : Math.max(0.65, (b.maxY - b.minY) * 0.5 + 0.32);
  const rz = Math.max(0.72, (b.maxZ - b.minZ) * 0.5 + 0.42);
  return {
    center: [cx, cy, cz],
    extent: [rx, ry, rz],
    orientation: seededLobeQuat(treeId, lobeIndex),
    species: b.species,
    treeId,
    lobeIndex,
    baseY,
    density: 0.84,
    droopM: 0,
  };
};

const matchAuthoredLobe = (
  authored: readonly AuthoredCanopyLobe[],
  authoredHits: Uint32Array,
  species: string,
  lx: number,
  ly: number,
  lz: number,
): boolean => {
  let matched = false;
  for (let k = 0; k < authored.length; k += 1) {
    if (authored[k]!.species === species && insideLobe(lx, ly, lz, authored[k]!)) {
      authoredHits[k] = authoredHits[k]! + 1;
      matched = true;
    }
  }
  return matched;
};

const collectFoliageVoxels = (
  grid: CrownLobeGrid,
  authored: readonly AuthoredCanopyLobe[],
  leafBlocks?: ReadonlyMap<string, string>,
) => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const hw = w * 0.5;
  const hd = d * 0.5;
  const authoredHits = new Uint32Array(authored.length);
  const buckets = new Map<string, VoxelBucket>();
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
    if (v <= 0) continue;
    const state = grid.states[v]!;
    const isLeaf = leafBlocks ? leafBlocks.has(state.block) : state.descriptor.foliage;
    if (!isLeaf) continue;
    const lx = (i % w) - hw + 0.5;
    const lz = (Math.floor(i / w) % d) - hd + 0.5;
    const ly = Math.floor(i / (w * d)) + oy + 0.5;
    if (!matchAuthoredLobe(authored, authoredHits, state.block, lx, ly, lz)) {
      addToBucket(buckets, state.block, lx, ly, lz);
    }
  }
  return { authoredHits, buckets };
};

/**
 * Extracts canonical seeded `CrownLobe` records from any evaluated `StructureGrid`, combining
 * authored `canopy` lobes with spatial sub-lobes for any box/set-authored foliage voxels.
 * Coordinates are in the centred structure frame (`x - w/2`, `y + originY`, `z - d/2`).
 */
export const extractStructureCrownLobes = (
  grid: CrownLobeGrid,
  leafBlocks?: ReadonlyMap<string, string>,
  treeSeed?: number,
): readonly CrownLobe[] => {
  if (grid.treeHierarchy) return grid.treeHierarchy.lobes;
  const authored = grid.crownLobes ?? [];
  const { authoredHits, buckets } = collectFoliageVoxels(grid, authored, leafBlocks);
  const treeId = treeSeed ?? worldBlockHash(grid.seed, grid.size[0], grid.size[2], 0x2617);
  const lobes: CrownLobe[] = [];
  for (let k = 0; k < authored.length; k += 1) {
    if (authoredHits[k]! === 0) continue;
    const a = authored[k]!;
    const lobeIndex = lobes.length;
    lobes.push({
      center: a.center,
      extent: [
        Math.max(0.95, a.extent[0] + 0.45),
        Math.max(0.95, a.extent[1] + 0.35),
        Math.max(0.95, a.extent[2] + 0.45),
      ],
      orientation: seededLobeQuat(treeId, lobeIndex),
      species: a.species,
      treeId,
      lobeIndex,
      baseY: 0,
      density: a.density,
      droopM: a.droopM,
    });
  }
  const sortedBuckets = [...buckets.keys()].sort(compareText).map((key) => buckets.get(key)!);
  for (const b of mergeNearbyBuckets(sortedBuckets)) {
    lobes.push(bucketToLobe(b, treeId, lobes.length, 0));
  }
  return lobes;
};

/**
 * Shifts structure-frame lobes (`x - w/2`, `z - d/2`) into trunk-anchor-relative coordinates
 * (`x - floor(w/2)`, `z - floor(d/2)`) matching `WorldTreeVariant` stamping offsets.
 */
export const structureLobesToVariantSpace = (
  lobes: readonly CrownLobe[],
  gridSize: readonly [number, number, number],
): readonly CrownLobe[] => {
  const dx = gridSize[0] * 0.5 - Math.floor(gridSize[0] / 2) - 0.5;
  const dz = gridSize[2] * 0.5 - Math.floor(gridSize[2] / 2) - 0.5;
  if (Math.abs(dx) < 1e-6 && Math.abs(dz) < 1e-6) return lobes;
  return lobes.map((l) => ({
    ...l,
    center: [l.center[0] + dx, l.center[1], l.center[2] + dz] as const,
  }));
};

const rotateOffsetXZ = (
  x: number,
  z: number,
  rotSteps: 0 | 1 | 2 | 3,
  mirrorX: boolean,
): readonly [number, number] => {
  const mx = mirrorX ? -x : x;
  if (rotSteps === 1) return [z, -mx];
  if (rotSteps === 2) return [-mx, -z];
  if (rotSteps === 3) return [-z, mx];
  return [mx, z];
};

/** Transforms one variant-space `CrownLobe` into world space with continuous yaw and scale. */
export const transformLobeContinuous = (
  lobe: CrownLobe,
  wx: number,
  groundY: number,
  wz: number,
  yEmbed: number,
  yawRad: number,
  scale: number,
  mirrorX: boolean,
  treeId: number,
): CrownLobe => {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  const xform = (pt: Vec3Tuple): Vec3Tuple => {
    const sx = (mirrorX ? -pt[0] : pt[0]) * scale;
    const sy = pt[1] * scale;
    const sz = pt[2] * scale;
    return [wx + sx * c + sz * s, groundY + yEmbed + sy, wz - sx * s + sz * c];
  };
  const yawQ = quatFromYawY(yawRad + (mirrorX ? Math.PI : 0));
  return {
    ...lobe,
    center: xform(lobe.center),
    extent: [lobe.extent[0] * scale, lobe.extent[1] * scale, lobe.extent[2] * scale],
    orientation: mulQuat(yawQ, lobe.orientation),
    treeId,
    baseY: groundY,
    droopM: lobe.droopM * scale,
    ...(lobe.attachPoint ? { attachPoint: xform(lobe.attachPoint) } : {}),
  };
};

/** Transforms one variant-space `CrownLobe` into world space for a placed natural prop stamp. */
export const transformVariantLobeToWorld = (
  lobe: CrownLobe,
  wx: number,
  groundY: number,
  wz: number,
  yEmbed: number,
  rotSteps: 0 | 1 | 2 | 3,
  mirrorX: boolean,
  treeId: number,
): CrownLobe => {
  const [rx, rz] = rotateOffsetXZ(lobe.center[0], lobe.center[2], rotSteps, mirrorX);
  const extent: Vec3Tuple =
    rotSteps % 2 === 1
      ? [lobe.extent[2], lobe.extent[1], lobe.extent[0]]
      : [lobe.extent[0], lobe.extent[1], lobe.extent[2]];
  const yawQ = quatFromYawY(-rotSteps * Math.PI * 0.5 + (mirrorX ? Math.PI : 0));
  return {
    ...lobe,
    center: [wx + rx, groundY + yEmbed + lobe.center[1], wz + rz],
    extent,
    orientation: mulQuat(yawQ, lobe.orientation),
    treeId,
    baseY: groundY,
  };
};
