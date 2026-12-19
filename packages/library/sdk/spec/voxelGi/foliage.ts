/**
 * Canonical connected-canopy volume shading, wind deformation, backlit transmission and
 * deterministic exposed-face fringe rules shared by worldLeafBlocks.ts, foliageBatch.ts,
 * Three.js, Godot 4 and Unity 6 (zero species-name or world-name branches).
 */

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
  const flutter =
    s.flutterAmp *
    Math.sin(
      t * s.flutterSpeed + wx * s.flutterFreq[0] + wy * s.flutterFreq[1] + wz * s.flutterFreq[2],
    );
  const w = Math.min(Math.max(swayW, 0), s.swayMaxWeight) * amp;
  return [
    (s.gustDirX * gust - s.gustDirZ * flutter) * w,
    s.flutterYScale * flutter * w,
    (s.gustDirZ * gust + s.gustDirX * flutter) * w,
  ];
};

/** Safe outward normal blend: returns normalized `faceN` without NaN when `volN` has zero length. */
export const blendVolumeNormal = (
  faceN: readonly [number, number, number],
  volN: readonly [number, number, number],
  blend: number = CANOPY_FRINGE_SPEC.normalBlend,
): readonly [number, number, number] => {
  const vl = Math.hypot(volN[0], volN[1], volN[2]);
  if (vl <= 1e-5) {
    const fl = Math.hypot(faceN[0], faceN[1], faceN[2]) || 1;
    return [faceN[0] / fl, faceN[1] / fl, faceN[2] / fl];
  }
  const w = Math.min(Math.max(blend, 0), 1);
  const bx = faceN[0] * (1 - w) + (volN[0] / vl) * w;
  const by = faceN[1] * (1 - w) + (volN[1] / vl) * w;
  const bz = faceN[2] * (1 - w) + (volN[2] / vl) * w;
  const bl = Math.hypot(bx, by, bz);
  if (bl <= 1e-5) {
    const fl = Math.hypot(faceN[0], faceN[1], faceN[2]) || 1;
    return [faceN[0] / fl, faceN[1] / fl, faceN[2] / fl];
  }
  return [bx / bl, by / bl, bz / bl];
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
  const sLen = Math.hypot(sunDir[0], sunDir[1], sunDir[2]) || 1;
  const sx = sunDir[0] / sLen;
  const sy = sunDir[1] / sLen;
  const sz = sunDir[2] / sLen;
  const hx = sx + normal[0] * spec.normalBias;
  const hy = sy + normal[1] * spec.normalBias;
  const hz = sz + normal[2] * spec.normalBias;
  const hLen = Math.hypot(hx, hy, hz) || 1;
  const dotVH = -(viewDir[0] * (hx / hLen) + viewDir[1] * (hy / hLen) + viewDir[2] * (hz / hLen));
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

const NEIGH6: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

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
  const componentId = new Int32Array(total).fill(-1);
  const normals = new Float32Array(total * 3);
  const centroids = new Float32Array(total * 3);
  const interiorAo = new Float32Array(total).fill(1);
  const leafMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  const dist = new Int16Array(total).fill(-1);
  let dHead = 0;
  let dTail = 0;

  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        if (!isLeaf(px, py, pz)) continue;
        const idx = idxOf(px, py, pz);
        leafMask[idx] = 1;
        let exposed = false;
        for (let n = 0; n < 6; n += 1) {
          const [dx, dy, dz] = NEIGH6[n]!;
          const nx = px + dx;
          const ny = py + dy;
          const nz = pz + dz;
          if (
            nx < 0 ||
            nx >= strideX ||
            ny < 0 ||
            ny >= height ||
            nz < 0 ||
            nz >= strideZ ||
            (!isLeaf(nx, ny, nz) && !isSolid(nx, ny, nz))
          ) {
            exposed = true;
            break;
          }
        }
        if (exposed) {
          dist[idx] = 0;
          queue[dTail] = idx;
          dTail += 1;
        }
      }
    }
  }

  // BFS inward distance from exposed canopy shell -> interior distance AO.
  while (dHead < dTail) {
    const cur = queue[dHead]!;
    dHead += 1;
    const py = cur % height;
    const col = (cur - py) / height;
    const px = col % strideX;
    const pz = (col - px) / strideX;
    const nextDist = dist[cur]! + 1;
    for (let n = 0; n < 6; n += 1) {
      const [dx, dy, dz] = NEIGH6[n]!;
      const nx = px + dx;
      const ny = py + dy;
      const nz = pz + dz;
      if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) continue;
      const nIdx = idxOf(nx, ny, nz);
      if (!leafMask[nIdx] || dist[nIdx]! >= 0) continue;
      dist[nIdx] = nextDist;
      queue[dTail] = nIdx;
      dTail += 1;
    }
  }

  // Connected components + centroids.
  let nextComp = 0;
  const members: number[] = [];
  for (let start = 0; start < total; start += 1) {
    if (!leafMask[start] || componentId[start]! >= 0) continue;
    let qH = 0;
    let qT = 0;
    members.length = 0;
    componentId[start] = nextComp;
    queue[qT] = start;
    qT += 1;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    while (qH < qT) {
      const cur = queue[qH]!;
      qH += 1;
      members.push(cur);
      const py = cur % height;
      const col = (cur - py) / height;
      const px = col % strideX;
      const pz = (col - px) / strideX;
      sumX += px;
      sumY += py;
      sumZ += pz;
      for (let n = 0; n < 6; n += 1) {
        const [dx, dy, dz] = NEIGH6[n]!;
        const nx = px + dx;
        const ny = py + dy;
        const nz = pz + dz;
        if (nx < 0 || nx >= strideX || ny < 0 || ny >= height || nz < 0 || nz >= strideZ) continue;
        const nIdx = idxOf(nx, ny, nz);
        if (!leafMask[nIdx] || componentId[nIdx]! >= 0) continue;
        componentId[nIdx] = nextComp;
        queue[qT] = nIdx;
        qT += 1;
      }
    }
    const inv = 1 / Math.max(1, members.length);
    const cx = sumX * inv;
    const cy = sumY * inv;
    const cz = sumZ * inv;
    for (let i = 0; i < members.length; i += 1) {
      const m = members[i]!;
      centroids[m * 3] = cx;
      centroids[m * 3 + 1] = cy;
      centroids[m * 3 + 2] = cz;
    }
    nextComp += 1;
  }

  // Outward volume normal = occupancy gradient blended with centroid radial vector.
  const minAo = CANOPY_FRINGE_SPEC.minInteriorAo;
  for (let pz = 0; pz < strideZ; pz += 1) {
    for (let px = 0; px < strideX; px += 1) {
      for (let py = 0; py < height; py += 1) {
        const idx = idxOf(px, py, pz);
        if (!leafMask[idx]) continue;
        const depth = dist[idx]! < 0 ? 3 : dist[idx]!;
        interiorAo[idx] = Math.max(minAo, 1 - depth * 0.14);
        let gx = 0;
        let gy = 0;
        let gz = 0;
        for (let n = 0; n < 6; n += 1) {
          const [dx, dy, dz] = NEIGH6[n]!;
          const nx = px + dx;
          const ny = py + dy;
          const nz = pz + dz;
          const occ =
            nx >= 0 &&
            nx < strideX &&
            ny >= 0 &&
            ny < height &&
            nz >= 0 &&
            nz < strideZ &&
            leafMask[idxOf(nx, ny, nz)]
              ? 1
              : 0;
          if (!occ) {
            gx += dx;
            gy += dy;
            gz += dz;
          }
        }
        const rx = px - centroids[idx * 3]!;
        const ry = py - centroids[idx * 3 + 1]!;
        const rz = pz - centroids[idx * 3 + 2]!;
        const rl = Math.hypot(rx, ry, rz);
        const gl = Math.hypot(gx, gy, gz);
        let nxOut = gl > 1e-5 ? gx / gl : 0;
        let nyOut = gl > 1e-5 ? gy / gl : 0;
        let nzOut = gl > 1e-5 ? gz / gl : 0;
        if (rl > 1e-5) {
          nxOut = gl > 1e-5 ? nxOut * 0.6 + (rx / rl) * 0.4 : rx / rl;
          nyOut = gl > 1e-5 ? nyOut * 0.6 + (ry / rl) * 0.4 : ry / rl;
          nzOut = gl > 1e-5 ? nzOut * 0.6 + (rz / rl) * 0.4 : rz / rl;
        }
        const nl = Math.hypot(nxOut, nyOut, nzOut);
        if (nl > 1e-5) {
          normals[idx * 3] = nxOut / nl;
          normals[idx * 3 + 1] = nyOut / nl;
          normals[idx * 3 + 2] = nzOut / nl;
        }
      }
    }
  }
  return { strideX, height, strideZ, normals, interiorAo, centroids, componentId };
};
