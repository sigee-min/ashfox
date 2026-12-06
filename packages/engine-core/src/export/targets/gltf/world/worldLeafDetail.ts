import { toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import type { PropSurfaceRole } from './worldAtlasPbr';
import {
  PROP_TEXELS_PER_METER,
  VOXEL_FACES,
  crownSwayWeight,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  modPos,
  normVec,
  packSliceKey,
  packSrgbKey,
  voxelKey,
  type CrownSwaySpec,
  type FaceSpec,
  type PropCell,
  type PropMeshDraft,
  type Vec3,
  type VoxelGrid,
} from './worldPropGrid';

const EDGE_STRIP_HALF_W_M = 0.1;
const EDGE_STRIP_KISS_M = 0.028;
const INTERIOR_D_MIN_M = -0.06;
const INTERIOR_D_MAX_M = 0.015;
const INTERIOR_TILT_HALF_M =
  ((INTERIOR_D_MAX_M - INTERIOR_D_MIN_M) / Math.tan((22 * Math.PI) / 180)) * 0.5;

const isPropCell = (cell: PropCell | SrgbRgb): cell is PropCell => !Array.isArray(cell);

const emitDualWoundQuad = (
  draft: PropMeshDraft,
  p: readonly [Vec3, Vec3, Vec3, Vec3],
  uv: readonly [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
  ],
  role: PropSurfaceRole,
  tint: LinearRgb,
  sway: CrownSwaySpec,
): void => {
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  const [du, dv] = [u1 - u0, v1 - v0];
  const e1: Vec3 = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
  const e2: Vec3 = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
  const fn = normVec(
    e1[1] * e2[2] - e1[2] * e2[1],
    e1[2] * e2[0] - e1[0] * e2[2],
    e1[0] * e2[1] - e1[1] * e2[0],
    [0, 1, 0],
  );
  for (const [order, sign] of [
    [[0, 1, 2, 3], 1],
    [[0, 3, 2, 1], -1],
  ] as const) {
    const base = draft.positions.length / 3;
    for (const idx of order) {
      const pt = p[idx]!;
      const [lu, lv] = uv[idx]!;
      draft.positions.push(pt[0], pt[1], pt[2]);
      draft.normals.push(fn[0] * sign, fn[1] * sign, fn[2] * sign);
      draft.uvs.push(u0 + du * lu, v0 + dv * lv);
      if (draft.uv1) draft.uv1.push(sway.packedUv1X, crownSwayWeight(pt[0], pt[1], pt[2], sway));
      draft.colors.corner(tint, 0.94);
    }
    draft.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
};

interface EdgePair {
  readonly d1: Vec3;
  readonly d2: Vec3;
  readonly d1Axis: 0 | 1 | 2;
  readonly d2Axis: 0 | 1 | 2;
  readonly runAxis: 0 | 1 | 2;
}

const edgeAxisOf = (d: Vec3): 0 | 1 | 2 => (d[0] !== 0 ? 0 : d[1] !== 0 ? 1 : 2);

const buildEdgePairs = (): readonly EdgePair[] => {
  const dirs: readonly Vec3[] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  const pairs: EdgePair[] = [];
  for (let i = 0; i < dirs.length; i += 1) {
    const d1 = dirs[i]!;
    const d1Axis = edgeAxisOf(d1);
    for (let j = i + 1; j < dirs.length; j += 1) {
      const d2 = dirs[j]!;
      const d2Axis = edgeAxisOf(d2);
      if (d1Axis !== d2Axis) {
        pairs.push({ d1, d2, d1Axis, d2Axis, runAxis: (3 - d1Axis - d2Axis) as 0 | 1 | 2 });
      }
    }
  }
  return pairs;
};

const EDGE_PAIRS: readonly EdgePair[] = buildEdgePairs();

interface EdgeRunCell {
  readonly ca: number;
  readonly role: PropSurfaceRole;
  readonly albedo: LinearRgb;
  readonly tintKey: number;
  readonly c1: number;
  readonly c2: number;
}

const isConvexOuterEdge = (
  grid: VoxelGrid,
  x: number,
  y: number,
  z: number,
  ep: EdgePair,
): boolean => {
  if ((ep.d1[1] === -1 || ep.d2[1] === -1) && y === 0) return false;
  if (grid.cells.has(voxelKey(x + ep.d1[0], y + ep.d1[1], z + ep.d1[2]))) return false;
  if (grid.cells.has(voxelKey(x + ep.d2[0], y + ep.d2[1], z + ep.d2[2]))) return false;
  return !grid.cells.has(
    voxelKey(x + ep.d1[0] + ep.d2[0], y + ep.d1[1] + ep.d2[1], z + ep.d1[2] + ep.d2[2]),
  );
};

const collectConvexEdgeRuns = (
  grid: VoxelGrid,
  keys: Uint32Array,
  ep: EdgePair,
): Map<number, EdgeRunCell[]> => {
  const runs = new Map<number, EdgeRunCell[]>();
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    if (!isConvexOuterEdge(grid, x, y, z, ep)) continue;
    const cell = grid.cells.get(k)!;
    const role: PropSurfaceRole = isPropCell(cell) ? cell.role : 'prop_leaf_broad';
    const srgbTint = isPropCell(cell) ? cell.tint : cell;
    const coords = [x, y, z] as const;
    const [c1, c2, ca] = [coords[ep.d1Axis]!, coords[ep.d2Axis]!, coords[ep.runAxis]!];
    const rKey = packSliceKey(c1, c2);
    const list = runs.get(rKey) ?? [];
    list.push({ ca, role, albedo: toLinear(srgbTint), tintKey: packSrgbKey(srgbTint), c1, c2 });
    runs.set(rKey, list);
  }
  return runs;
};

const measureEdgeRunLen = (items: readonly EdgeRunCell[], idx: number, maxLen: number): number => {
  const start = items[idx]!;
  let len = 1;
  while (len < maxLen && idx + len < items.length) {
    const nxt = items[idx + len]!;
    if (nxt.ca !== start.ca + len || nxt.role !== start.role || nxt.tintKey !== start.tintKey) {
      break;
    }
    len += 1;
  }
  return len;
};

const emitSingleEdgeStrip = (
  draft: PropMeshDraft,
  ep: EdgePair,
  start: EdgeRunCell,
  len: number,
  s: number,
  frac: number,
  steps: number,
  nBisect: Vec3,
  tCross: Vec3,
  sway: CrownSwaySpec,
): void => {
  const kScale = Math.min(1, s);
  const [halfW, kiss] = [EDGE_STRIP_HALF_W_M * kScale, EDGE_STRIP_KISS_M * kScale];
  const a0 = (start.ca - (ep.runAxis === 1 ? 0 : 0.5)) * s;
  const a1 = a0 + len * s;
  const basePos: [number, number, number] = [0, 0, 0];
  basePos[ep.d1Axis] =
    (start.c1 + (ep.d1Axis === 1 ? 0.5 : 0) + ep.d1[ep.d1Axis]! * 0.5) * s +
    nBisect[ep.d1Axis]! * kiss;
  basePos[ep.d2Axis] =
    (start.c2 + (ep.d2Axis === 1 ? 0.5 : 0) + ep.d2[ep.d2Axis]! * 0.5) * s +
    nBisect[ep.d2Axis]! * kiss;
  const pAt = (aVal: number, sign: -1 | 1): Vec3 => {
    const out: [number, number, number] = [
      basePos[0] + tCross[0] * halfW * sign,
      basePos[1] + tCross[1] * halfW * sign,
      basePos[2] + tCross[2] * halfW * sign,
    ];
    out[ep.runAxis] = aVal + tCross[ep.runAxis]! * halfW * sign;
    return out;
  };
  const su0 = modPos(start.ca, steps) * frac;
  const su1 = su0 + len * frac;
  emitDualWoundQuad(
    draft,
    [pAt(a0, -1), pAt(a1, -1), pAt(a1, 1), pAt(a0, 1)],
    [
      [su0, 0.35],
      [su1, 0.35],
      [su1, 0.55],
      [su0, 0.55],
    ],
    start.role,
    start.albedo,
    sway,
  );
};

const emitEdgeRunList = (
  draft: PropMeshDraft,
  ep: EdgePair,
  items: EdgeRunCell[],
  s: number,
  nBisect: Vec3,
  tCross: Vec3,
  sway: CrownSwaySpec,
): void => {
  const frac = Math.min(1, (s * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  items.sort((a, b) => a.ca - b.ca);
  let idx = 0;
  while (idx < items.length) {
    const start = items[idx]!;
    const len = measureEdgeRunLen(items, idx, steps - modPos(start.ca, steps));
    emitSingleEdgeStrip(draft, ep, start, len, s, frac, steps, nBisect, tCross, sway);
    idx += len;
  }
};

/** Emits greedy 45-deg convex-edge leaf-tip strips along collinear block runs (LOD0 only). */
export const emitGreedyConvexEdgeStrips = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  keys: Uint32Array,
  sway: CrownSwaySpec,
): void => {
  for (const ep of EDGE_PAIRS) {
    const nBisect = normVec(
      ep.d1[0] + ep.d2[0],
      ep.d1[1] + ep.d2[1],
      ep.d1[2] + ep.d2[2],
      [0, 1, 0],
    );
    const tCross = normVec(
      ep.d2[0] - ep.d1[0],
      ep.d2[1] - ep.d1[1],
      ep.d2[2] - ep.d1[2],
      [1, 0, 0],
    );
    const runs = collectConvexEdgeRuns(grid, keys, ep);
    for (const rKey of [...runs.keys()].sort((a, b) => a - b)) {
      emitEdgeRunList(draft, ep, runs.get(rKey)!, grid.size, nBisect, tCross, sway);
    }
  }
};

const facePointFn = (face: FaceSpec, x: number, y: number, z: number, s: number) => {
  const fc: Vec3 = [
    (x + face.d[0] * 0.5) * s,
    (y + 0.5 + face.d[1] * 0.5) * s,
    (z + face.d[2] * 0.5) * s,
  ];
  const uVec: [number, number, number] = [0, 0, 0];
  const vVec: [number, number, number] = [0, 0, 0];
  uVec[face.uAxis] = 1;
  vVec[face.vAxis] = 1;
  return (u: number, v: number, dOff: number): Vec3 => [
    fc[0] + uVec[0] * u + vVec[0] * v + face.d[0] * dOff,
    fc[1] + uVec[1] * u + vVec[1] * v + face.d[1] * dOff,
    fc[2] + uVec[2] * u + vVec[2] * v + face.d[2] * dOff,
  ];
};

const emitFaceInteriorLattice = (
  draft: PropMeshDraft,
  face: FaceSpec,
  x: number,
  y: number,
  z: number,
  s: number,
  role: PropSurfaceRole,
  albedo: LinearRgb,
  sway: CrownSwaySpec,
): void => {
  const kScale = Math.min(1, s);
  const [dMin, dMax] = [INTERIOR_D_MIN_M * kScale, INTERIOR_D_MAX_M * kScale];
  const [halfTilt, halfLen] = [INTERIOR_TILT_HALF_M * kScale, 0.44 * s];
  const pt = facePointFn(face, x, y, z, s);
  const flip = ((x + y + z) & 1) === 0 ? 1 : -1;
  const [uOff, vOff] = [-0.18 * s * flip, 0.18 * s * flip];
  emitDualWoundQuad(
    draft,
    [
      pt(uOff - halfTilt, -halfLen, dMin),
      pt(uOff + halfTilt, -halfLen, dMax),
      pt(uOff + halfTilt, halfLen, dMax),
      pt(uOff - halfTilt, halfLen, dMin),
    ],
    [
      [0.12, 0.1],
      [0.32, 0.1],
      [0.32, 0.9],
      [0.12, 0.9],
    ],
    role,
    albedo,
    sway,
  );
  emitDualWoundQuad(
    draft,
    [
      pt(-halfLen, vOff - halfTilt, dMax),
      pt(halfLen, vOff - halfTilt, dMax),
      pt(halfLen, vOff + halfTilt, dMin),
      pt(-halfLen, vOff + halfTilt, dMin),
    ],
    [
      [0.1, 0.58],
      [0.9, 0.58],
      [0.9, 0.78],
      [0.1, 0.78],
    ],
    role,
    albedo,
    sway,
  );
};

/** Emits 2 shallow-angled (+-22 deg) interior-stuffed leaf quads strictly inside each exposed face (LOD0 only). */
export const emitInteriorLatticeQuads = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  keys: Uint32Array,
  sway: CrownSwaySpec,
): void => {
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    const raw = grid.cells.get(k)!;
    const role: PropSurfaceRole = isPropCell(raw) ? raw.role : 'prop_leaf_broad';
    const albedo = toLinear(isPropCell(raw) ? raw.tint : raw);
    for (const face of VOXEL_FACES) {
      if (grid.cells.has(voxelKey(x + face.d[0], y + face.d[1], z + face.d[2]))) continue;
      if (face.d[1] === -1 && y === 0) continue;
      emitFaceInteriorLattice(draft, face, x, y, z, grid.size, role, albedo, sway);
    }
  }
};
