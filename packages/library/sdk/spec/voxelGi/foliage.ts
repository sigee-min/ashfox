/**
 * Canonical connected-canopy volume shading, wind deformation, backlit transmission and
 * deterministic exposed-face fringe rules shared by worldLeafBlocks.ts, foliageBatch.ts,
 * Three.js, Godot 4 and Unity 6 (zero species-name or world-name branches).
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
  backTint: [1.18, 0.96, 0.68] as readonly [number, number, number],
  normalBias: 0.42,
  backGain: 0.78,
  wrapGain: 0.18,
  thicknessExp: 1.15,
  parallaxDepth: 0.06,
  minBackFaceShade: 0.86,
});

export const CANOPY_FRINGE_SPEC = Object.freeze({
  inset: 0.08,
  reach: 0.14,
  droop: 0.04,
  normalBlend: 0.62,
  minInteriorAo: 0.54,
});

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
  blend: number = CANOPY_FRINGE_SPEC.normalBlend,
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
  return [
    albedo[0] * sunColor[0] * spec.backTint[0] * k,
    albedo[1] * sunColor[1] * spec.backTint[1] * k,
    albedo[2] * sunColor[2] * spec.backTint[2] * k,
  ];
};

/** Deterministic rule: fringes appear only on exposed non-internal non-cross-chunk faces. */
export const shouldEmitFaceFringe = (
  exposed: boolean,
  crossChunk: boolean,
  fringeEnabled: boolean,
): boolean => exposed && !crossChunk && fringeEnabled;

export interface CanopyVolumeField {
  readonly strideX: number;
  readonly height: number;
  readonly strideZ: number;
  /** Outward volume normal `(nx, ny, nz)` per padded cell (`0,0,0` when gradient is zero). */
  readonly normals: Float32Array;
  /** Interior distance AO in `[CANOPY_FRINGE_SPEC.minInteriorAo, 1.0]` per padded cell. */
  readonly interiorAo: Float32Array;
  /** Component centroid `(cx, cy, cz)` per padded cell. */
  readonly centroids: Float32Array;
  /** Connected canopy component ID per padded cell (`-1` for non-leaf). */
  readonly componentId: Int32Array;
}

/**
 * Computes deterministic connected-canopy centroids, outward volume normals (gradient blended
 * with centroid radial direction; safe zero vector at equilibrium), and interior distance AO
 * across the entire padded voxel volume (including chunk halos).
 */
export const computeCanopyVolumeField = (
  strideX: number,
  height: number,
  strideZ: number,
  isLeaf: (px: number, py: number, pz: number) => boolean,
  isSolid: (px: number, py: number, pz: number) => boolean,
): CanopyVolumeField => {
  const total = strideX * height * strideZ;
  const idxOf = (px: number, py: number, pz: number): number => (pz * strideX + px) * height + py;
  const inBounds = (x: number, y: number, z: number): boolean =>
    x >= 0 && x < strideX && y >= 0 && y < height && z >= 0 && z < strideZ;
  const componentId = new Int32Array(total).fill(-1);
  const normals = new Float32Array(total * 3);
  const centroids = new Float32Array(total * 3);
  const interiorAo = new Float32Array(total).fill(1);
  const leafMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  const dist = new Int16Array(total).fill(-1);
  const forNeighbors = (cur: number, fn: (nx: number, ny: number, nz: number) => void) => {
    const py = cur % height;
    const col = (cur - py) / height;
    const px = col % strideX;
    const pz = (col - px) / strideX;
    for (const [dx, dy, dz] of VOXEL_GI_DIRS6) {
      const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
      if (inBounds(nx, ny, nz)) fn(nx, ny, nz);
    }
  };
  let dTail = 0;
  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        if (!isLeaf(px, py, pz)) continue;
        const idx = idxOf(px, py, pz);
        leafMask[idx] = 1;
        const exposed = VOXEL_GI_DIRS6.some(
          ([dx, dy, dz]) =>
            !inBounds(px + dx, py + dy, pz + dz) ||
            (!isLeaf(px + dx, py + dy, pz + dz) && !isSolid(px + dx, py + dy, pz + dz)),
        );
        if (exposed) {
          dist[idx] = 0;
          queue[dTail++] = idx;
        }
      }
    }
  }
  for (let dHead = 0; dHead < dTail; dHead += 1) {
    const cur = queue[dHead]!;
    const nextDist = dist[cur]! + 1;
    forNeighbors(cur, (nx, ny, nz) => {
      const nIdx = idxOf(nx, ny, nz);
      if (leafMask[nIdx] && dist[nIdx]! < 0) {
        dist[nIdx] = nextDist;
        queue[dTail++] = nIdx;
      }
    });
  }
  let nextComp = 0;
  const members: number[] = [];
  for (let start = 0; start < total; start += 1) {
    if (!leafMask[start] || componentId[start]! >= 0) continue;
    let [qT, sumX, sumY, sumZ] = [0, 0, 0, 0];
    members.length = 0;
    componentId[start] = nextComp;
    queue[qT++] = start;
    for (let qH = 0; qH < qT; qH += 1) {
      const cur = queue[qH]!;
      members.push(cur);
      const py = cur % height;
      const col = (cur - py) / height;
      const px = col % strideX;
      sumX += px;
      sumY += py;
      sumZ += (col - px) / strideX;
      forNeighbors(cur, (nx, ny, nz) => {
        const nIdx = idxOf(nx, ny, nz);
        if (leafMask[nIdx] && componentId[nIdx]! < 0) {
          componentId[nIdx] = nextComp;
          queue[qT++] = nIdx;
        }
      });
    }
    const inv = 1 / Math.max(1, members.length);
    for (const m of members) {
      centroids[m * 3] = sumX * inv;
      centroids[m * 3 + 1] = sumY * inv;
      centroids[m * 3 + 2] = sumZ * inv;
    }
    nextComp += 1;
  }
  const minAo = CANOPY_FRINGE_SPEC.minInteriorAo;
  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        const idx = idxOf(px, py, pz);
        if (!leafMask[idx]) continue;
        interiorAo[idx] = Math.max(minAo, 1 - (dist[idx]! < 0 ? 3 : dist[idx]!) * 0.14);
        let [gx, gy, gz] = [0, 0, 0];
        for (const [dx, dy, dz] of VOXEL_GI_DIRS6) {
          const [nx, ny, nz] = [px + dx, py + dy, pz + dz];
          if (!inBounds(nx, ny, nz) || !leafMask[idxOf(nx, ny, nz)]) {
            gx += dx;
            gy += dy;
            gz += dz;
          }
        }
        const [rx, ry, rz] = [
          px - centroids[idx * 3]!,
          py - centroids[idx * 3 + 1]!,
          pz - centroids[idx * 3 + 2]!,
        ];
        const [gl, rl] = [Math.hypot(gx, gy, gz), Math.hypot(rx, ry, rz)];
        const gw = gl > 1e-5 ? (rl > 1e-5 ? 0.6 / gl : 1 / gl) : 0;
        const rw = rl > 1e-5 ? (gl > 1e-5 ? 0.4 / rl : 1 / rl) : 0;
        const [ox, oy, oz] = [gx * gw + rx * rw, gy * gw + ry * rw, gz * gw + rz * rw];
        const nl = Math.hypot(ox, oy, oz);
        if (nl > 1e-5) {
          normals[idx * 3] = ox / nl;
          normals[idx * 3 + 1] = oy / nl;
          normals[idx * 3 + 2] = oz / nl;
        }
      }
    }
  }
  return { strideX, height, strideZ, normals, interiorAo, centroids, componentId };
};
