/**
 * Deterministic greedy voxel prop mesher for non-terrain custom village/POI props.
 */
import type { WorldPropAsset } from '../../../../compiler/world/village';
import { aoQuadFlip, VOXEL_AO_CURVE, voxelAoLevel } from '../../../../math/voxelAo';
import { toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import type { PropSurfaceRole } from './worldAtlasPbr';
import {
  PROP_TEXELS_PER_METER,
  VOXEL_FACES,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  voxelKey,
  type FaceSpec,
  type PropCell,
  type PropMeshDraft,
  type VoxelGrid,
} from './worldPropGrid';
import { classifyPropAsset } from './worldPropShapes';
import { buildWorldPropGrid } from './worldVillageProps';

export { classifyPropAsset, PROP_TEXELS_PER_METER };

export interface PropGeometry {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly colors: LinearVertexColors;
  readonly indices: readonly number[];
}

/** A prop's opaque faces (`trunk`) and its self-lit `prop_glass_glow` faces (`glow`, maybe empty). */
export interface PropGeometryBundle {
  readonly trunk: PropGeometry;
  readonly glow: PropGeometry;
}

/** The surface role whose faces light themselves and draw as `world_scatter_emissive`. */
const PROP_GLOW_ROLE: PropSurfaceRole = 'prop_glass_glow';

/** Opaque and emissive drafts of one grid; faces route by their cell's role. */
interface PropMeshDrafts {
  readonly trunk: PropMeshDraft;
  readonly glow: PropMeshDraft;
}

const DIRECTIONAL_ROLES: ReadonlySet<PropSurfaceRole> = new Set<PropSurfaceRole>([
  'prop_bark',
  'prop_bark_pale',
  'prop_wood_plank',
  'prop_thatch',
  'prop_stone_cut',
]);

const LEAF_ROLES: ReadonlySet<PropSurfaceRole> = new Set<PropSurfaceRole>(['prop_leaf_broad']);

const isPropCell = (cell: PropCell | SrgbRgb): cell is PropCell => !Array.isArray(cell);
const occupied = (grid: VoxelGrid, x: number, y: number, z: number): 0 | 1 =>
  grid.cells.has(voxelKey(x, y, z)) ? 1 : 0;

/** Edge occlusion only: a cell touching at a bare corner would split every face beside it. */
const cornerAo = (
  grid: VoxelGrid,
  x: number,
  y: number,
  z: number,
  d: readonly [number, number, number],
  c: readonly [number, number, number],
): number => {
  const [a1, a2]: readonly [0 | 1 | 2, 0 | 1 | 2] =
    d[0] !== 0 ? [1, 2] : d[1] !== 0 ? [0, 2] : [0, 1];
  const side = (axis: 0 | 1 | 2): 0 | 1 => {
    const p: [number, number, number] = [x + d[0], y + d[1], z + d[2]];
    p[axis] += c[axis] === 1 ? 1 : -1;
    return occupied(grid, p[0], p[1], p[2]);
  };
  return voxelAoLevel(side(a1), side(a2), 0);
};

const modPos = (v: number, m: number): number => ((v % m) + m) % m;
const packSliceCellKey = (cu: number, cv: number): number => ((cv + 512) << 11) | (cu + 512);
const packSrgbTintKey = (rgb: SrgbRgb): number =>
  (Math.round(rgb[0] * 255) << 16) | (Math.round(rgb[1] * 255) << 8) | Math.round(rgb[2] * 255);

interface FaceCellEntry {
  readonly cu: number;
  readonly cv: number;
  readonly role: PropSurfaceRole;
  readonly albedo: LinearRgb;
  readonly tintKey: number;
  readonly ao: readonly [number, number, number, number];
  readonly uniformAo: boolean;
  readonly uConstAo: boolean;
  readonly vConstAo: boolean;
  visited: boolean;
}

const buildFaceCellEntry = (
  grid: VoxelGrid,
  cell: readonly [number, number, number],
  rawCell: PropCell | SrgbRgb,
  face: FaceSpec,
): FaceCellEntry => {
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
    tintKey: packSrgbTintKey(srgbTint),
    ao: [ao0, ao1, ao2, ao3],
    uniformAo: ao0 === ao1 && ao1 === ao2 && ao2 === ao3,
    uConstAo: spanV ? constC03 : constC01,
    vConstAo: spanV ? constC01 : constC03,
    visited: false,
  };
};

const canExtendU = (start: FaceCellEntry, cand: FaceCellEntry | undefined): boolean => {
  if (!cand || cand.visited || cand.role !== start.role || cand.tintKey !== start.tintKey) {
    return false;
  }
  if (start.uniformAo) return cand.uniformAo && cand.ao[0] === start.ao[0];
  return (
    start.uConstAo &&
    cand.ao[0] === start.ao[0] &&
    cand.ao[1] === start.ao[1] &&
    cand.ao[2] === start.ao[2] &&
    cand.ao[3] === start.ao[3]
  );
};

const canExtendVRow = (
  sliceMap: ReadonlyMap<number, FaceCellEntry>,
  start: FaceCellEntry,
  cu0: number,
  cvNext: number,
  w: number,
): boolean => {
  if (w > 1 && !start.uniformAo) return false;
  if (w === 1 && !start.uniformAo && !start.vConstAo) return false;
  for (let dx = 0; dx < w; dx += 1) {
    const cand = sliceMap.get(packSliceCellKey(cu0 + dx, cvNext));
    if (!cand || cand.visited || cand.role !== start.role || cand.tintKey !== start.tintKey) {
      return false;
    }
    if (
      cand.ao[0] !== start.ao[0] ||
      cand.ao[1] !== start.ao[1] ||
      cand.ao[2] !== start.ao[2] ||
      cand.ao[3] !== start.ao[3]
    ) {
      return false;
    }
  }
  return true;
};

const emitGreedyQuad = (
  draft: PropMeshDraft,
  face: FaceSpec,
  slice: number,
  start: FaceCellEntry,
  w: number,
  h: number,
  voxelSizeM: number,
): void => {
  const base = draft.positions.length / 3;
  const [u0, v0, u1, v1] = propRoleUvRect(start.role);
  // A packed atlas has no gutters. Stay half a texel inside the role tile so
  // bilinear filtering at the edges never reaches another material.
  const inset = 0.51 / TERRAIN_TILE_PX;
  const uvSpanU = (u1 - u0) * (1 - 2 * inset);
  const uvSpanV = (v1 - v0) * (1 - 2 * inset);
  const uvOriginU = u0 + (u1 - u0) * inset;
  const uvOriginV = v0 + (v1 - v0) * inset;
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const su0 = modPos(start.cu, steps) * frac;
  const sv0 = modPos(start.cv, steps) * frac;
  const isLeaf = LEAF_ROLES.has(start.role);
  const isDirectional = face.d[1] === 0 && DIRECTIONAL_ROLES.has(start.role);
  for (let i = 0; i < 4; i += 1) {
    const c = face.c[i]!;
    const coords: [number, number, number] = [0, 0, 0];
    coords[face.sliceAxis] = slice + c[face.sliceAxis]!;
    coords[face.uAxis] = start.cu + c[face.uAxis]! * w;
    coords[face.vAxis] = start.cv + c[face.vAxis]! * h;
    draft.positions.push(
      (coords[0] - 0.5) * voxelSizeM,
      coords[1] * voxelSizeM,
      (coords[2] - 0.5) * voxelSizeM,
    );
    draft.normals.push(face.d[0], face.d[1], face.d[2]);
    const ra = su0 + frac * (c[face.uAxis]! * w);
    const rb = isDirectional
      ? 1 - sv0 - frac * (c[face.vAxis]! * h)
      : sv0 + frac * (c[face.vAxis]! * h);
    draft.uvs.push(uvOriginU + uvSpanU * ra, uvOriginV + uvSpanV * rb);
    const rawAo = VOXEL_AO_CURVE[start.ao[i]!]!;
    draft.colors.corner(start.albedo, isLeaf ? 0.65 + 0.35 * rawAo : rawAo);
  }
  const quad = aoQuadFlip(start.ao[0], start.ao[1], start.ao[2], start.ao[3])
    ? [0, 1, 3, 1, 2, 3]
    : [0, 1, 2, 0, 2, 3];
  for (const corner of quad) draft.indices.push(base + corner);
};

const measureSliceSpan = (
  sliceMap: ReadonlyMap<number, FaceCellEntry>,
  start: FaceCellEntry,
  steps: number,
): readonly [number, number] => {
  const maxW = steps - modPos(start.cu, steps);
  const maxH = steps - modPos(start.cv, steps);
  let w = 1;
  while (w < maxW && canExtendU(start, sliceMap.get(packSliceCellKey(start.cu + w, start.cv)))) {
    w += 1;
  }
  let h = 1;
  while (h < maxH && canExtendVRow(sliceMap, start, start.cu, start.cv + h, w)) h += 1;
  return [w, h];
};

const markSliceQuad = (
  sliceMap: ReadonlyMap<number, FaceCellEntry>,
  u0: number,
  v0: number,
  w: number,
  h: number,
): void => {
  for (let dv = 0; dv < h; dv += 1) {
    for (let du = 0; du < w; du += 1) {
      sliceMap.get(packSliceCellKey(u0 + du, v0 + dv))!.visited = true;
    }
  }
};

const greedyMergeSlice = (
  drafts: PropMeshDrafts,
  sliceMap: ReadonlyMap<number, FaceCellEntry>,
  face: FaceSpec,
  slice: number,
  voxelSizeM: number,
): void => {
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const entries = [...sliceMap.values()].sort((a, b) => a.cv - b.cv || a.cu - b.cu);
  for (const start of entries) {
    if (start.visited) continue;
    const [w, h] = measureSliceSpan(sliceMap, start, steps);
    markSliceQuad(sliceMap, start.cu, start.cv, w, h);
    const draft = start.role === PROP_GLOW_ROLE ? drafts.glow : drafts.trunk;
    emitGreedyQuad(draft, face, slice, start, w, h, voxelSizeM);
  }
};

const collectFaceSlices = (
  grid: VoxelGrid,
  keys: Uint32Array,
  face: FaceSpec,
): Map<number, Map<number, FaceCellEntry>> => {
  const slices = new Map<number, Map<number, FaceCellEntry>>();
  const cell: [number, number, number] = [0, 0, 0];
  const [dx, dy, dz] = face.d;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    cell[0] = decodeVoxelX(k);
    cell[1] = decodeVoxelY(k);
    cell[2] = decodeVoxelZ(k);
    if (grid.cells.has(voxelKey(cell[0] + dx, cell[1] + dy, cell[2] + dz))) continue;
    if (dy === -1 && cell[1] === 0) continue;
    const entry = buildFaceCellEntry(grid, cell, grid.cells.get(k)!, face);
    const sliceCoord = cell[face.sliceAxis]!;
    let sliceMap = slices.get(sliceCoord);
    if (!sliceMap) {
      sliceMap = new Map<number, FaceCellEntry>();
      slices.set(sliceCoord, sliceMap);
    }
    sliceMap.set(packSliceCellKey(entry.cu, entry.cv), entry);
  }
  return slices;
};

const sortedVoxelKeys = (grid: VoxelGrid): Uint32Array => {
  const keys = new Uint32Array(grid.cells.size);
  let idx = 0;
  for (const k of grid.cells.keys()) keys[idx++] = k;
  keys.sort();
  return keys;
};

const createMeshDraft = (): PropMeshDraft => ({
  positions: [],
  normals: [],
  uvs: [],
  indices: [],
  colors: createVertexColorWriter(4),
});

const buildVoxelMeshDrafts = (grid: VoxelGrid): PropMeshDrafts => {
  const drafts: PropMeshDrafts = { trunk: createMeshDraft(), glow: createMeshDraft() };
  const keys = sortedVoxelKeys(grid);
  for (const face of VOXEL_FACES) {
    const slices = collectFaceSlices(grid, keys, face);
    for (const slice of [...slices.keys()].sort((a, b) => a - b)) {
      greedyMergeSlice(drafts, slices.get(slice)!, face, slice, grid.size);
    }
  }
  return drafts;
};

const finishPropDraft = (draft: PropMeshDraft): PropGeometry => ({
  positions: draft.positions,
  normals: draft.normals,
  uvs: draft.uvs,
  colors: draft.colors.finish(),
  indices: draft.indices,
});

/**
 * Meshes exposed voxel faces via AO-preserving 2D coplanar greedy quad merging, keeping
 * `prop_glass_glow` faces apart so they can draw with the emissive scatter material.
 */
export const meshVoxelGrid = (grid: VoxelGrid): PropGeometryBundle => {
  const drafts = buildVoxelMeshDrafts(grid);
  return { trunk: finishPropDraft(drafts.trunk), glow: finishPropDraft(drafts.glow) };
};

const bundleCache = new Map<string, PropGeometryBundle>();

/** Builds (and memoises) the voxel geometry of a catalog prop. */
export const buildProceduralPropBundle = (
  asset: WorldPropAsset,
  variant = 0,
): PropGeometryBundle => {
  const key = variant === 0 ? asset : `${asset}#${variant}`;
  const cached = bundleCache.get(key);
  if (cached) return cached;
  const bundle = meshVoxelGrid(buildWorldPropGrid(asset, variant));
  bundleCache.set(key, bundle);
  return bundle;
};
