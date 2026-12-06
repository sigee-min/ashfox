import { aoQuadFlip, VOXEL_AO_CURVE, voxelAoLevel } from '../../../../math/voxelAo';
import {
  linearFactor,
  toLinear,
  type LinearRgb,
  type SrgbRgb,
} from '../../../../textures/colorSpace';
import { createVertexColorWriter } from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import type { PropSurfaceRole } from './worldAtlasPbr';
import { emitGreedyConvexEdgeStrips, emitInteriorLatticeQuads } from './worldLeafDetail';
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
  type PropFoliageGeometry,
  type PropMeshDraft,
  type Vec3,
  type VoxelGrid,
} from './worldPropGrid';

const CORE_INSET_M = 0.065;
const CORE_CAVITY_DARKEN = 0.52;

type EdgeFlag = -1 | 0 | 1;

interface CoreFaceCell {
  readonly cu: number;
  readonly cv: number;
  readonly role: PropSurfaceRole;
  readonly albedo: LinearRgb;
  readonly tintKey: number;
  readonly ao: readonly [number, number, number, number];
  readonly uniformAo: boolean;
  readonly uConstAo: boolean;
  readonly vConstAo: boolean;
  readonly uLo: EdgeFlag;
  readonly uHi: EdgeFlag;
  readonly vLo: EdgeFlag;
  readonly vHi: EdgeFlag;
  visited: boolean;
}

const isPropCell = (cell: PropCell | SrgbRgb): cell is PropCell => !Array.isArray(cell);
const occupied = (grid: VoxelGrid, x: number, y: number, z: number): 0 | 1 =>
  grid.cells.has(voxelKey(x, y, z)) ? 1 : 0;

const sortedKeys = (grid: VoxelGrid): Uint32Array => {
  const keys = new Uint32Array(grid.cells.size);
  let idx = 0;
  for (const k of grid.cells.keys()) keys[idx++] = k;
  keys.sort();
  return keys;
};

const cornerAo = (grid: VoxelGrid, x: number, y: number, z: number, d: Vec3, c: Vec3): number => {
  const [a1, a2] = d[0] !== 0 ? [1, 2] : d[1] !== 0 ? [0, 2] : [0, 1];
  const p: [number, number, number] = [x + d[0], y + d[1], z + d[2]];
  const s1: [number, number, number] = [0, 0, 0];
  const s2: [number, number, number] = [0, 0, 0];
  s1[a1] = c[a1] === 1 ? 1 : -1;
  s2[a2] = c[a2] === 1 ? 1 : -1;
  return voxelAoLevel(
    occupied(grid, p[0] + s1[0], p[1] + s1[1], p[2] + s1[2]),
    occupied(grid, p[0] + s2[0], p[1] + s2[1], p[2] + s2[2]),
    occupied(grid, p[0] + s1[0] + s2[0], p[1] + s1[1] + s2[1], p[2] + s1[2] + s2[2]),
  );
};

const computeEdgeFlag = (
  grid: VoxelGrid,
  cell: Vec3,
  axis: 0 | 1 | 2,
  dir: -1 | 1,
  faceD: Vec3,
): EdgeFlag => {
  if (axis === 1 && dir === -1 && cell[1] === 0) return 0;
  const s: [number, number, number] = [cell[0], cell[1], cell[2]];
  s[axis] += dir;
  if (!grid.cells.has(voxelKey(s[0], s[1], s[2]))) return -1;
  const diag = grid.cells.has(voxelKey(s[0] + faceD[0], s[1] + faceD[1], s[2] + faceD[2]));
  return diag ? 1 : 0;
};

const buildCoreCell = (
  grid: VoxelGrid,
  cell: Vec3,
  rawCell: PropCell | SrgbRgb,
  face: FaceSpec,
  useCoreEdges: boolean,
): CoreFaceCell => {
  const role: PropSurfaceRole = isPropCell(rawCell) ? rawCell.role : 'prop_stone_cut';
  const srgbTint = isPropCell(rawCell) ? rawCell.tint : rawCell;
  const ao0 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[0]!);
  const ao1 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[1]!);
  const ao2 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[2]!);
  const ao3 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[3]!);
  const spanV = face.c[1]![face.uAxis] === face.c[0]![face.uAxis];
  const constC01 = ao0 === ao1 && ao3 === ao2;
  const constC03 = ao0 === ao3 && ao1 === ao2;
  return {
    cu: cell[face.uAxis]!,
    cv: cell[face.vAxis]!,
    role,
    albedo: toLinear(srgbTint),
    tintKey: packSrgbKey(srgbTint),
    ao: [ao0, ao1, ao2, ao3],
    uniformAo: ao0 === ao1 && ao1 === ao2 && ao2 === ao3,
    uConstAo: spanV ? constC03 : constC01,
    vConstAo: spanV ? constC01 : constC03,
    uLo: useCoreEdges ? computeEdgeFlag(grid, cell, face.uAxis, -1, face.d) : 0,
    uHi: useCoreEdges ? computeEdgeFlag(grid, cell, face.uAxis, 1, face.d) : 0,
    vLo: useCoreEdges ? computeEdgeFlag(grid, cell, face.vAxis, -1, face.d) : 0,
    vHi: useCoreEdges ? computeEdgeFlag(grid, cell, face.vAxis, 1, face.d) : 0,
    visited: false,
  };
};

const sameAoQuad = (a: CoreFaceCell, b: CoreFaceCell): boolean =>
  a.ao[0] === b.ao[0] && a.ao[1] === b.ao[1] && a.ao[2] === b.ao[2] && a.ao[3] === b.ao[3];

const canExtendCoreU = (start: CoreFaceCell, prev: CoreFaceCell, cand?: CoreFaceCell): boolean => {
  if (!cand || cand.visited || cand.role !== start.role || cand.tintKey !== start.tintKey) {
    return false;
  }
  if (prev.uHi !== 0 || cand.uLo !== 0 || cand.vLo !== start.vLo || cand.vHi !== start.vHi) {
    return false;
  }
  if (start.uniformAo) return cand.uniformAo && cand.ao[0] === start.ao[0];
  return start.uConstAo && sameAoQuad(cand, start);
};

const coreRowCellMatches = (
  sliceMap: ReadonlyMap<number, CoreFaceCell>,
  start: CoreFaceCell,
  endUHi: EdgeFlag,
  dx: number,
  cvNext: number,
  w: number,
): boolean => {
  const below = sliceMap.get(packSliceKey(start.cu + dx, cvNext - 1))!;
  const cand = sliceMap.get(packSliceKey(start.cu + dx, cvNext));
  if (!cand || cand.visited || cand.role !== start.role || cand.tintKey !== start.tintKey) {
    return false;
  }
  if (below.vHi !== 0 || cand.vLo !== 0) return false;
  if (dx === 0 && cand.uLo !== start.uLo) return false;
  if (dx === w - 1 && cand.uHi !== endUHi) return false;
  return sameAoQuad(cand, start);
};

const canExtendCoreV = (
  sliceMap: ReadonlyMap<number, CoreFaceCell>,
  start: CoreFaceCell,
  endUHi: EdgeFlag,
  cvNext: number,
  w: number,
): boolean => {
  if ((w > 1 && !start.uniformAo) || (w === 1 && !start.uniformAo && !start.vConstAo)) return false;
  for (let dx = 0; dx < w; dx += 1) {
    if (!coreRowCellMatches(sliceMap, start, endUHi, dx, cvNext, w)) return false;
  }
  return true;
};

const pushVertexNormal = (
  draft: PropMeshDraft,
  px: number,
  py: number,
  pz: number,
  faceD: Vec3,
  crownCenter?: Vec3,
): void => {
  if (!crownCenter) {
    draft.normals.push(faceD[0], faceD[1], faceD[2]);
    return;
  }
  const out = normVec(px - crownCenter[0], py - crownCenter[1], pz - crownCenter[2], faceD);
  const n = normVec(
    faceD[0] * 0.62 + out[0] * 0.38,
    faceD[1] * 0.62 + out[1] * 0.38,
    faceD[2] * 0.62 + out[2] * 0.38,
    faceD,
  );
  draft.normals.push(n[0], n[1], n[2]);
};

const emitLayerQuad = (
  draft: PropMeshDraft,
  face: FaceSpec,
  slice: number,
  start: CoreFaceCell,
  endUHi: EdgeFlag,
  endVHi: EdgeFlag,
  w: number,
  h: number,
  voxelSizeM: number,
  insetFrac: number,
  sway: CrownSwaySpec,
  darken: number,
  crownCenter?: Vec3,
): void => {
  const base = draft.positions.length / 3;
  const [u0, v0, u1, v1] = propRoleUvRect(start.role);
  const [du, dv] = [u1 - u0, v1 - v0];
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const su0 = modPos(start.cu, steps) * frac;
  const sv0 = modPos(start.cv, steps) * frac;
  const tint = linearFactor(
    start.albedo[0] * darken,
    start.albedo[1] * darken,
    start.albedo[2] * darken,
  );
  for (let i = 0; i < 4; i += 1) {
    const c = face.c[i]!;
    const uLocal = c[face.uAxis]! === 0 ? -start.uLo * insetFrac : w + endUHi * insetFrac;
    const vLocal = c[face.vAxis]! === 0 ? -start.vLo * insetFrac : h + endVHi * insetFrac;
    const coords: [number, number, number] = [0, 0, 0];
    coords[face.sliceAxis] = slice + c[face.sliceAxis]! - face.d[face.sliceAxis]! * insetFrac;
    coords[face.uAxis] = start.cu + uLocal;
    coords[face.vAxis] = start.cv + vLocal;
    const [px, py, pz] = [
      (coords[0] - 0.5) * voxelSizeM,
      coords[1] * voxelSizeM,
      (coords[2] - 0.5) * voxelSizeM,
    ];
    draft.positions.push(px, py, pz);
    pushVertexNormal(draft, px, py, pz, face.d, crownCenter);
    const ra = Math.max(0, Math.min(1, su0 + frac * uLocal));
    const rb = Math.max(0, Math.min(1, sv0 + frac * vLocal));
    draft.uvs.push(u0 + du * ra, v0 + dv * rb);
    if (draft.uv1) draft.uv1.push(sway.packedUv1X, crownSwayWeight(px, py, pz, sway));
    draft.colors.corner(tint, 0.65 + 0.35 * VOXEL_AO_CURVE[start.ao[i]!]!);
  }
  const quad = aoQuadFlip(start.ao[0], start.ao[1], start.ao[2], start.ao[3])
    ? [0, 1, 3, 1, 2, 3]
    : [0, 1, 2, 0, 2, 3];
  for (const corner of quad) draft.indices.push(base + corner);
};

const collectFaceSlices = (
  grid: VoxelGrid,
  keys: Uint32Array,
  face: FaceSpec,
  useCoreEdges: boolean,
): Map<number, Map<number, CoreFaceCell>> => {
  const slices = new Map<number, Map<number, CoreFaceCell>>();
  const [dx, dy, dz] = face.d;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    const cell: Vec3 = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    if (grid.cells.has(voxelKey(cell[0] + dx, cell[1] + dy, cell[2] + dz))) continue;
    if (dy === -1 && cell[1] === 0) continue;
    const entry = buildCoreCell(grid, cell, grid.cells.get(k)!, face, useCoreEdges);
    const sc = cell[face.sliceAxis]!;
    let sliceMap = slices.get(sc);
    if (!sliceMap) {
      sliceMap = new Map<number, CoreFaceCell>();
      slices.set(sc, sliceMap);
    }
    sliceMap.set(packSliceKey(entry.cu, entry.cv), entry);
  }
  return slices;
};

const markCoreSpan = (
  sliceMap: ReadonlyMap<number, CoreFaceCell>,
  u0: number,
  v0: number,
  w: number,
  h: number,
): void => {
  for (let dv = 0; dv < h; dv += 1) {
    for (let du = 0; du < w; du += 1) {
      sliceMap.get(packSliceKey(u0 + du, v0 + dv))!.visited = true;
    }
  }
};

const mergeCoreSlice = (
  draft: PropMeshDraft,
  sliceMap: ReadonlyMap<number, CoreFaceCell>,
  face: FaceSpec,
  slice: number,
  voxelSizeM: number,
  insetFrac: number,
  sway: CrownSwaySpec,
  darken: number,
  crownCenter?: Vec3,
): void => {
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const entries = [...sliceMap.values()].sort((a, b) => a.cv - b.cv || a.cu - b.cu);
  for (const start of entries) {
    if (start.visited) continue;
    const maxW = steps - modPos(start.cu, steps);
    const maxH = steps - modPos(start.cv, steps);
    let [w, h, prev] = [1, 1, start];
    while (w < maxW) {
      const cand = sliceMap.get(packSliceKey(start.cu + w, start.cv));
      if (!canExtendCoreU(start, prev, cand)) break;
      prev = cand!;
      w += 1;
    }
    while (h < maxH && canExtendCoreV(sliceMap, start, prev.uHi, start.cv + h, w)) h += 1;
    markCoreSpan(sliceMap, start.cu, start.cv, w, h);
    const endTop = sliceMap.get(packSliceKey(start.cu, start.cv + h - 1))!;
    emitLayerQuad(
      draft,
      face,
      slice,
      start,
      prev.uHi,
      endTop.vHi,
      w,
      h,
      voxelSizeM,
      insetFrac,
      sway,
      darken,
      crownCenter,
    );
  }
};

const greedyMeshLayer = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  keys: Uint32Array,
  sway: CrownSwaySpec,
  insetFrac: number,
  darken: number,
  crownCenter?: Vec3,
): void => {
  const useCoreEdges = insetFrac > 0;
  for (const face of VOXEL_FACES) {
    const slices = collectFaceSlices(grid, keys, face, useCoreEdges);
    for (const slice of [...slices.keys()].sort((a, b) => a - b)) {
      mergeCoreSlice(
        draft,
        slices.get(slice)!,
        face,
        slice,
        grid.size,
        insetFrac,
        sway,
        darken,
        crownCenter,
      );
    }
  }
};

const computeCrownCenter = (grid: VoxelGrid): Vec3 => {
  let [sx, sy, sz, n] = [0, 0, 0, 0];
  for (const k of grid.cells.keys()) {
    sx += decodeVoxelX(k) * grid.size;
    sy += (decodeVoxelY(k) + 0.5) * grid.size;
    sz += decodeVoxelZ(k) * grid.size;
    n += 1;
  }
  const d = Math.max(1, n);
  return [sx / d, sy / d, sz / d];
};

/** Appends Layer 0 (greedy watertight 0.065m-recessed OPAQUE inner leaf core) into trunk draft. */
export const appendOpaqueLeafCore = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  sway: CrownSwaySpec,
): void => {
  const keys = sortedKeys(grid);
  const insetFrac = (CORE_INSET_M * Math.min(1, grid.size)) / grid.size;
  greedyMeshLayer(draft, grid, keys, sway, insetFrac, CORE_CAVITY_DARKEN);
};

/** Appends LOD2 single greedy OPAQUE leaf blocks directly into the trunk draft (0 cutout draws). */
export const appendOpaqueLod2Blocks = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  sway: CrownSwaySpec,
): void => {
  greedyMeshLayer(draft, grid, sortedKeys(grid), sway, 0, 0.92);
};

/** Meshes Layer 1 (greedy 0.00m flush outer cutout shell) + optional LOD0 Layer 2 edge/interior lattice. */
export const meshLeafCrownShell = (
  grid: VoxelGrid,
  sway: CrownSwaySpec,
  includeLod0Detail: boolean,
): PropFoliageGeometry => {
  const draft: PropMeshDraft = {
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    indices: [],
    colors: createVertexColorWriter(4),
  };
  const keys = sortedKeys(grid);
  greedyMeshLayer(draft, grid, keys, sway, 0, 1.0, computeCrownCenter(grid));
  if (includeLod0Detail) {
    emitGreedyConvexEdgeStrips(draft, grid, keys, sway);
    emitInteriorLatticeQuads(draft, grid, keys, sway);
  }
  return {
    positions: draft.positions,
    normals: draft.normals,
    uvs: draft.uvs,
    uv1: draft.uv1!,
    colors: draft.colors.finish(),
    indices: draft.indices,
  };
};
