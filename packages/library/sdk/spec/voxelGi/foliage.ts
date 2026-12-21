/**
 * Canonical connected-canopy volume shading, wind deformation and backlit transmission rules
 * shared by worldLeafBlocks.ts, foliageBatch.ts, Three.js, Godot 4 and Unity 6.
 */
import { VOXEL_GI_DIRS6 } from './constants';

export const CANOPY_DEFORM_SPEC = Object.freeze({
  swayMaxWeight: 0.75,
  gustDirX: 0.82,
  gustDirZ: 0.57,
  macroFreqXZ: [0.29, 0.21] as readonly [number, number],
  macroFreqY: 0.14,
  macroSecondaryXZ: [-0.17, 0.26] as readonly [number, number],
  macroSecondaryY: 0.09,
  macroSecondarySpeed: 0.43,
  flutterAmp: 0.22,
  flutterSpeed: 1.85,
  flutterFreq: [0.71, 0.53, -0.61] as readonly [number, number, number],
  flutterYScale: 0.12,
});

export const CANOPY_TRANSMISSION_SPEC = Object.freeze({
  backTint: [1.14, 1.24, 0.4] as readonly [number, number, number],
  backTintPeak: [1.44, 1.28, 0.42] as readonly [number, number, number],
  normalBias: 0.38,
  backGain: 1.75,
  wrapGain: 0.34,
  thicknessExp: 1.9,
  parallaxDepth: 0.06,
  minBackFaceShade: 0.86,
});

const CANOPY_NORMAL_BLEND = 0.72;
export const CANOPY_RETAINED_CONTACT_LAYERS = 2;
export const CANOPY_MAX_DEPTH = 3;
export const CANOPY_DEPTH_AO_STEP = 0.2;
export const CANOPY_MIN_INTERIOR_AO = 0.4;

/** Layer index of a contact plane between two neighbouring leaf cells (1 = outermost). */
export const canopyContactLayer = (depthA: number, depthB: number): number => {
  const a = depthA < 0 ? CANOPY_MAX_DEPTH : Math.min(depthA, CANOPY_MAX_DEPTH);
  const b = depthB < 0 ? CANOPY_MAX_DEPTH : Math.min(depthB, CANOPY_MAX_DEPTH);
  return 1 + Math.min(a, b);
};

/** True when a neighbouring leaf contact plane lies within the retained LOD0 canopy shell. */
export const retainCanopyContact = (depthA: number, depthB: number): boolean =>
  canopyContactLayer(depthA, depthB) <= CANOPY_RETAINED_CONTACT_LAYERS;

const normVec3 = (x: number, y: number, z: number): readonly [number, number, number] => {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
};

/** Continuous macro sway + micro flutter displacement identical across main/depth/velocity/shadow. */
export const evalCanopyDisp = (
  wx: number,
  wy: number,
  wz: number,
  swayW: number,
  time: number,
  amp: number,
  freq: number,
): readonly [number, number, number] => {
  if (swayW <= 0 || amp <= 0) return [0, 0, 0];
  const s = CANOPY_DEFORM_SPEC;
  const t = time * freq;
  const p1 = wx * s.macroFreqXZ[0] + wz * s.macroFreqXZ[1] + wy * s.macroFreqY;
  const p2 = wx * s.macroSecondaryXZ[0] + wz * s.macroSecondaryXZ[1] + wy * s.macroSecondaryY;
  const gust = Math.sin(t + p1) * (0.68 + 0.32 * Math.sin(t * s.macroSecondarySpeed + p2));
  const fl =
    s.flutterAmp *
    Math.sin(
      t * s.flutterSpeed + wx * s.flutterFreq[0] + wy * s.flutterFreq[1] + wz * s.flutterFreq[2],
    );
  const w = Math.min(Math.max(swayW, 0), s.swayMaxWeight) * amp;
  return [
    (s.gustDirX * gust - s.gustDirZ * fl) * w,
    s.flutterYScale * fl * w,
    (s.gustDirZ * gust + s.gustDirX * fl) * w,
  ];
};

/** Safe outward normal blend: returns normalized `faceN` without NaN when `volN` has zero length. */
export const blendVolumeNormal = (
  faceN: readonly [number, number, number],
  volN: readonly [number, number, number],
  blend: number = CANOPY_NORMAL_BLEND,
): readonly [number, number, number] => {
  const vl = Math.hypot(volN[0], volN[1], volN[2]);
  if (vl <= 1e-5) return normVec3(faceN[0], faceN[1], faceN[2]);
  const w = Math.min(Math.max(blend, 0), 1);
  const [bx, by, bz] = [
    faceN[0] * (1 - w) + (volN[0] / vl) * w,
    faceN[1] * (1 - w) + (volN[1] / vl) * w,
    faceN[2] * (1 - w) + (volN[2] / vl) * w,
  ];
  return Math.hypot(bx, by, bz) <= 1e-5
    ? normVec3(faceN[0], faceN[1], faceN[2])
    : normVec3(bx, by, bz);
};

/** Thickness-attenuated warm backlit transmission shared across Three, Godot and Unity. */
export const evalCanopyTransmission = (
  normal: readonly [number, number, number],
  viewDir: readonly [number, number, number],
  sunDir: readonly [number, number, number],
  sunColor: readonly [number, number, number],
  albedo: readonly [number, number, number],
  thickness: number,
  strength: number,
  power: number,
): readonly [number, number, number] => {
  const spec = CANOPY_TRANSMISSION_SPEC;
  const [sx, sy, sz] = normVec3(sunDir[0], sunDir[1], sunDir[2]);
  const [hx, hy, hz] = normVec3(
    sx + normal[0] * spec.normalBias,
    sy + normal[1] * spec.normalBias,
    sz + normal[2] * spec.normalBias,
  );
  const dotVH = -(viewDir[0] * hx + viewDir[1] * hy + viewDir[2] * hz);
  const backDot = Math.pow(Math.min(Math.max(dotVH, 0), 1), power);
  const dotNS = normal[0] * sx + normal[1] * sy + normal[2] * sz;
  const wrap = Math.min(Math.max(0.45 - 0.55 * dotNS, 0), 1);
  const day = Math.min(Math.max(sy * 1.5 + 0.2, 0), 1);
  const atten = Math.exp(-Math.max(0, thickness) * spec.thicknessExp);
  const k = (backDot * spec.backGain + wrap * spec.wrapGain) * strength * day * atten;
  const tR = spec.backTint[0] + (spec.backTintPeak[0] - spec.backTint[0]) * backDot;
  const tG = spec.backTint[1] + (spec.backTintPeak[1] - spec.backTint[1]) * backDot;
  const tB = spec.backTint[2] + (spec.backTintPeak[2] - spec.backTint[2]) * backDot;
  return [
    albedo[0] * sunColor[0] * tR * k,
    albedo[1] * sunColor[1] * tG * k,
    albedo[2] * sunColor[2] * tB * k,
  ];
};

export interface CanopyVolumeField {
  readonly strideX: number;
  readonly height: number;
  readonly strideZ: number;
  /** Outward volume normal `(nx, ny, nz)` per padded cell (`0,0,0` when gradient is zero). */
  readonly normals: Float32Array;
  /** Bounded BFS depth from genuine exterior air exposure (`-1` for non-leaf, capped at `CANOPY_MAX_DEPTH`). */
  readonly depth: Int16Array;
  /** Monotonic interior distance AO per padded cell derived from `depth`. */
  readonly interiorAo: Float32Array;
  /** Component centroid `(cx, cy, cz)` per padded cell. */
  readonly centroids: Float32Array;
  /** Connected canopy component ID per padded cell (`-1` for non-leaf). */
  readonly componentId: Int32Array;
}

const NEIGHBORS_26: readonly (readonly [number, number, number, number])[] = (() => {
  const out: (readonly [number, number, number, number])[] = [];
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const inv = 1 / Math.hypot(dx, dy, dz);
        out.push([dx, dy, dz, inv]);
      }
    }
  }
  return out;
})();

const decodeCell = (
  cur: number,
  strideX: number,
  height: number,
): readonly [number, number, number] => {
  const py = cur % height;
  const col = (cur - py) / height;
  const px = col % strideX;
  return [px, py, (col - px) / strideX];
};

const computeLocalGradient26 = (
  leafMask: Uint8Array,
  strideX: number,
  height: number,
  strideZ: number,
  px: number,
  py: number,
  pz: number,
): readonly [number, number, number] => {
  let [gx, gy, gz] = [0, 0, 0];
  for (const [dx, dy, dz, w] of NEIGHBORS_26) {
    const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
    const outside = nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ;
    if (outside || !leafMask[(nz * strideX + nx) * height + ny]) {
      gx += dx * w;
      gy += dy * w;
      gz += dz * w;
    }
  }
  return [gx, gy, gz];
};

const isCellExposed = (
  strideX: number,
  height: number,
  strideZ: number,
  px: number,
  py: number,
  pz: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
  haloSafe: boolean,
  isKnown?: (px: number, py: number, pz: number) => boolean,
): boolean =>
  VOXEL_GI_DIRS6.some(([dx, dy, dz]) => {
    const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
    if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) {
      return !haloSafe;
    }
    if (isKnown && !isKnown(nx, ny, nz)) return false;
    return !isLeaf(nx, ny, nz) && !isSolid(nx, ny, nz);
  });

const seedDistanceQueue = (
  strideX: number,
  height: number,
  strideZ: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
  leafMask: Uint8Array,
  dist: Int16Array,
  queue: Int32Array,
  haloSafe: boolean,
  isKnown?: (px: number, py: number, pz: number) => boolean,
): number => {
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  let dTail = 0;
  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        if ((isKnown && !isKnown(px, py, pz)) || !isLeaf(px, py, pz)) continue;
        const idx = idxOf(px, py, pz);
        leafMask[idx] = 1;
        if (
          isCellExposed(strideX, height, strideZ, px, py, pz, isLeaf, isSolid, haloSafe, isKnown)
        ) {
          dist[idx] = 0;
          queue[dTail++] = idx;
        }
      }
    }
  }
  return dTail;
};

const fillComponentCentroids = (
  strideX: number,
  height: number,
  strideZ: number,
  leafMask: Uint8Array,
  queue: Int32Array,
  componentId: Int32Array,
  centroids: Float32Array,
): void => {
  const total = leafMask.length;
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  const members: number[] = [];
  let nextComp = 0;
  for (let start = 0; start < total; start += 1) {
    if (!leafMask[start] || componentId[start]! >= 0) continue;
    let [qT, sumX, sumY, sumZ] = [0, 0, 0, 0];
    members.length = 0;
    componentId[start] = nextComp;
    queue[qT++] = start;
    for (let qH = 0; qH < qT; qH += 1) {
      const cur = queue[qH]!;
      members.push(cur);
      const [px, py, pz] = decodeCell(cur, strideX, height);
      sumX += px;
      sumY += py;
      sumZ += pz;
      for (const [dx, dy, dz] of VOXEL_GI_DIRS6) {
        const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
        if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) continue;
        const nIdx = idxOf(nx, ny, nz);
        if (leafMask[nIdx] && componentId[nIdx]! < 0) {
          componentId[nIdx] = nextComp;
          queue[qT++] = nIdx;
        }
      }
    }
    const inv = 1 / Math.max(1, members.length);
    for (const m of members) {
      centroids[m * 3] = sumX * inv;
      centroids[m * 3 + 1] = sumY * inv;
      centroids[m * 3 + 2] = sumZ * inv;
    }
    nextComp += 1;
  }
};

const writeCellNormal = (
  normals: Float32Array,
  centroids: Float32Array,
  leafMask: Uint8Array,
  strideX: number,
  height: number,
  strideZ: number,
  px: number,
  py: number,
  pz: number,
  idx: number,
  haloSafe: boolean,
): void => {
  const [gx, gy, gz] = computeLocalGradient26(leafMask, strideX, height, strideZ, px, py, pz);
  const gl = Math.hypot(gx, gy, gz);
  const [rx, ry, rz] = haloSafe
    ? [0, 0, 0]
    : [px - centroids[idx * 3]!, py - centroids[idx * 3 + 1]!, pz - centroids[idx * 3 + 2]!];
  const rl = Math.hypot(rx, ry, rz);
  const gw = gl > 1e-5 ? (rl > 1e-5 ? 0.6 / gl : 1 / gl) : 0;
  const rw = rl > 1e-5 ? (gl > 1e-5 ? 0.4 / rl : 1 / rl) : 0;
  const [ox, oy, oz] = [gx * gw + rx * rw, gy * gw + ry * rw, gz * gw + rz * rw];
  const nl = Math.hypot(ox, oy, oz);
  if (nl > 1e-5) {
    normals[idx * 3] = ox / nl;
    normals[idx * 3 + 1] = oy / nl;
    normals[idx * 3 + 2] = oz / nl;
  }
};

const propagateLeafDistances = (
  strideX: number,
  height: number,
  strideZ: number,
  leafMask: Uint8Array,
  dist: Int16Array,
  queue: Int32Array,
  initialTail: number,
): void => {
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  let dTail = initialTail;
  for (let dHead = 0; dHead < dTail; dHead += 1) {
    const cur = queue[dHead]!;
    const [px, py, pz] = decodeCell(cur, strideX, height);
    const nextDist = dist[cur]! + 1;
    for (const [dx, dy, dz] of VOXEL_GI_DIRS6) {
      const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
      if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) continue;
      const nIdx = idxOf(nx, ny, nz);
      if (leafMask[nIdx] && dist[nIdx]! < 0) {
        dist[nIdx] = nextDist;
        queue[dTail++] = nIdx;
      }
    }
  }
};

/**
 * Computes deterministic connected-canopy centroids, outward spherical volume normals, and
 * interior distance AO across the padded voxel volume (including chunk halos).
 * When `haloSafe` is true, normals use the strictly local 26-neighbor distance-weighted gradient
 * and BFS exposure ignores clipped halo boundaries so chunk seams stay continuous.
 */
export const computeCanopyVolumeField = (
  strideX: number,
  height: number,
  strideZ: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
  haloSafe = false,
  isKnown?: (px: number, py: number, pz: number) => boolean,
): CanopyVolumeField => {
  const total = strideX * height * strideZ;
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  const componentId = new Int32Array(total).fill(-1);
  const normals = new Float32Array(total * 3);
  const centroids = new Float32Array(total * 3);
  const depth = new Int16Array(total).fill(-1);
  const interiorAo = new Float32Array(total).fill(1);
  const leafMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  const dist = new Int16Array(total).fill(-1);
  const dTail = seedDistanceQueue(
    strideX,
    height,
    strideZ,
    isLeaf,
    isSolid,
    leafMask,
    dist,
    queue,
    haloSafe,
    isKnown,
  );
  propagateLeafDistances(strideX, height, strideZ, leafMask, dist, queue, dTail);
  if (!haloSafe) {
    fillComponentCentroids(strideX, height, strideZ, leafMask, queue, componentId, centroids);
  }
  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        const idx = idxOf(px, py, pz);
        if (!leafMask[idx]) continue;
        const bounded = dist[idx]! < 0 ? CANOPY_MAX_DEPTH : Math.min(dist[idx]!, CANOPY_MAX_DEPTH);
        depth[idx] = bounded;
        interiorAo[idx] = Math.max(CANOPY_MIN_INTERIOR_AO, 1 - bounded * CANOPY_DEPTH_AO_STEP);
        writeCellNormal(
          normals,
          centroids,
          leafMask,
          strideX,
          height,
          strideZ,
          px,
          py,
          pz,
          idx,
          haloSafe,
        );
      }
    }
  }
  return { strideX, height, strideZ, normals, depth, interiorAo, centroids, componentId };
};
