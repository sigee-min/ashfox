/**
 * Deterministic voxel-trunk + greedy-meshed voxel leaf-block crowns + rim sprig accents.
 */
import { createMulberry32 } from '../../../../math/rng';
import { voxelAoLevel, aoQuadFlip, VOXEL_AO_CURVE } from '../../../../math/voxelAo';
import { toLinear, type LinearRgb, type SrgbRgb } from '../../../../textures/colorSpace';
import {
  createVertexColorWriter,
  type LinearVertexColors,
  type VertexColorWriter,
} from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import type { PropSurfaceRole } from './worldAtlasPbr';
import {
  buildSpeciesBotanicalShell,
  buildSpeciesGrid,
  buildSpeciesLeafGrid,
  classifyPropAsset,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  hashString,
  voxelKey,
  type PropCell,
  type VoxelGrid,
} from './worldPropShapes';
import {
  buildCrownSwaySpec,
  crownSwayWeight,
  meshBotanicalShellCards,
  type CrownSwaySpec,
  type PropFoliageGeometry,
} from './worldPropSprigs';
import { buildVillagePropGrid } from './worldVillageProps';

export {
  buildCrownSwaySpec,
  classifyPropAsset,
  crownSwayWeight,
  type CrownSwaySpec,
  type PropFoliageGeometry,
};

export interface PropGeometry {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly colors: LinearVertexColors;
  readonly indices: readonly number[];
}

export interface PropGeometryBundle {
  readonly trunk: PropGeometry;
  readonly leafBlocks: PropFoliageGeometry | null;
  readonly foliage: PropFoliageGeometry | null;
}

const DIRECTIONAL_ROLES: ReadonlySet<PropSurfaceRole> = new Set<PropSurfaceRole>([
  'prop_bark',
  'prop_bark_pale',
  'prop_wood_plank',
  'prop_thatch',
  'prop_stone_cut',
]);

const LEAF_ROLES: ReadonlySet<PropSurfaceRole> = new Set<PropSurfaceRole>([
  'prop_leaf_broad',
  'prop_leaf_birch',
  'prop_leaf_needle',
  'prop_leaf_frond',
]);

interface FaceSpec {
  readonly d: readonly [number, number, number];
  readonly sliceAxis: 0 | 1 | 2;
  readonly uAxis: 0 | 1 | 2;
  readonly vAxis: 0 | 1 | 2;
  readonly c: readonly (readonly [number, number, number])[];
}

const faceSpec = (
  d: readonly [number, number, number],
  sliceAxis: 0 | 1 | 2,
  uAxis: 0 | 1 | 2,
  vAxis: 0 | 1 | 2,
  c: readonly (readonly [number, number, number])[],
): FaceSpec => ({ d, sliceAxis, uAxis, vAxis, c });

const FACES: readonly FaceSpec[] = [
  faceSpec([0, 1, 0], 1, 0, 2, [
    [0, 1, 0],
    [0, 1, 1],
    [1, 1, 1],
    [1, 1, 0],
  ]),
  faceSpec([0, -1, 0], 1, 0, 2, [
    [0, 0, 1],
    [0, 0, 0],
    [1, 0, 0],
    [1, 0, 1],
  ]),
  faceSpec([0, 0, 1], 2, 0, 1, [
    [0, 0, 1],
    [1, 0, 1],
    [1, 1, 1],
    [0, 1, 1],
  ]),
  faceSpec([0, 0, -1], 2, 0, 1, [
    [1, 0, 0],
    [0, 0, 0],
    [0, 1, 0],
    [1, 1, 0],
  ]),
  faceSpec([1, 0, 0], 0, 2, 1, [
    [1, 0, 1],
    [1, 0, 0],
    [1, 1, 0],
    [1, 1, 1],
  ]),
  faceSpec([-1, 0, 0], 0, 2, 1, [
    [0, 0, 0],
    [0, 0, 1],
    [0, 1, 1],
    [0, 1, 0],
  ]),
];

const isPropCell = (cell: PropCell | SrgbRgb): cell is PropCell => !Array.isArray(cell);
const occupied = (grid: VoxelGrid, x: number, y: number, z: number): 0 | 1 =>
  grid.cells.has(voxelKey(x, y, z)) ? 1 : 0;

const cornerAo = (
  grid: VoxelGrid,
  x: number,
  y: number,
  z: number,
  d: readonly [number, number, number],
  c: readonly [number, number, number],
): number => {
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

interface PropMeshDraft {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[] | null;
  readonly indices: number[];
  readonly colors: VertexColorWriter;
}

/** World-scale texel density for scatter props (64 texels/metre inside each 128px tile slot). */
export const PROP_TEXELS_PER_METER = 64;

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
  const baseRole: PropSurfaceRole = isPropCell(rawCell) ? rawCell.role : 'prop_stone_cut';
  const role: PropSurfaceRole =
    face.d[1] === 1 && baseRole === 'prop_bark' ? 'prop_bark_top' : baseRole;
  const srgbTint = isPropCell(rawCell) ? rawCell.tint : rawCell;
  const ao0 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[0]!);
  const ao1 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[1]!);
  const ao2 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[2]!);
  const ao3 = cornerAo(grid, cell[0], cell[1], cell[2], face.d, face.c[3]!);
  const c0u = face.c[0]![face.uAxis]!;
  // If c0 and c1 share uAxis, they span vAxis (ao0===ao1 means constant along vAxis).
  const spanV = face.c[1]![face.uAxis] === c0u;
  const constC01 = ao0 === ao1 && ao3 === ao2;
  const constC03 = ao0 === ao3 && ao1 === ao2;
  const uConstAo = spanV ? constC03 : constC01;
  const vConstAo = spanV ? constC01 : constC03;
  return {
    cu: cell[face.uAxis]!,
    cv: cell[face.vAxis]!,
    role,
    albedo: toLinear(srgbTint),
    tintKey: packSrgbTintKey(srgbTint),
    ao: [ao0, ao1, ao2, ao3],
    uniformAo: ao0 === ao1 && ao1 === ao2 && ao2 === ao3,
    uConstAo,
    vConstAo,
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
    if (!cand || cand.visited || cand.role !== start.role || cand.tintKey !== start.tintKey)
      return false;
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
  sway?: CrownSwaySpec,
): void => {
  const base = draft.positions.length / 3;
  const [u0, v0, u1, v1] = propRoleUvRect(start.role);
  const [du, dv] = [u1 - u0, v1 - v0];
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const su0 = modPos(start.cu, steps) * frac;
  const sv0 = modPos(start.cv, steps) * frac;
  const isLeaf = LEAF_ROLES.has(start.role);
  const isDirectional = face.d[1] === 0 && DIRECTIONAL_ROLES.has(start.role);
  const pad = 0.5 - frac * 0.5;
  for (let i = 0; i < 4; i += 1) {
    const c = face.c[i]!;
    const coords: [number, number, number] = [0, 0, 0];
    coords[face.sliceAxis] = slice + c[face.sliceAxis]!;
    coords[face.uAxis] = start.cu + c[face.uAxis]! * w;
    coords[face.vAxis] = start.cv + c[face.vAxis]! * h;
    const [px, py, pz] = [
      (coords[0] - 0.5) * voxelSizeM,
      coords[1] * voxelSizeM,
      (coords[2] - 0.5) * voxelSizeM,
    ];
    draft.positions.push(px, py, pz);
    draft.normals.push(face.d[0], face.d[1], face.d[2]);
    if (start.role === 'prop_bark_top') {
      draft.uvs.push(
        u0 + du * (pad + frac * c[face.uAxis]!),
        v0 + dv * (pad + frac * c[face.vAxis]!),
      );
    } else {
      const ra = su0 + frac * (c[face.uAxis]! * w);
      const rb = isDirectional
        ? 1 - sv0 - frac * (c[face.vAxis]! * h)
        : sv0 + frac * (c[face.vAxis]! * h);
      draft.uvs.push(u0 + du * ra, v0 + dv * rb);
    }
    if (draft.uv1 && sway) draft.uv1.push(sway.packedUv1X, crownSwayWeight(px, py, pz, sway));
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
  const isSingle = start.role === 'prop_bark_top';
  const maxW = isSingle ? 1 : steps - modPos(start.cu, steps);
  const maxH = isSingle ? 1 : steps - modPos(start.cv, steps);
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
  draft: PropMeshDraft,
  sliceMap: ReadonlyMap<number, FaceCellEntry>,
  face: FaceSpec,
  slice: number,
  voxelSizeM: number,
  sway?: CrownSwaySpec,
): void => {
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const entries = [...sliceMap.values()].sort((a, b) => a.cv - b.cv || a.cu - b.cu);
  for (const start of entries) {
    if (start.visited) continue;
    const [w, h] = measureSliceSpan(sliceMap, start, steps);
    markSliceQuad(sliceMap, start.cu, start.cv, w, h);
    emitGreedyQuad(draft, face, slice, start, w, h, voxelSizeM, sway);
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

const buildGreedyVoxelDraft = (grid: VoxelGrid, sway?: CrownSwaySpec): PropMeshDraft => {
  const draft: PropMeshDraft = {
    positions: [],
    normals: [],
    uvs: [],
    uv1: sway ? [] : null,
    indices: [],
    colors: createVertexColorWriter(4),
  };
  const keys = sortedVoxelKeys(grid);
  for (const face of FACES) {
    const slices = collectFaceSlices(grid, keys, face);
    for (const slice of [...slices.keys()].sort((a, b) => a - b)) {
      greedyMergeSlice(draft, slices.get(slice)!, face, slice, grid.size, sway);
    }
  }
  return draft;
};

/** Meshes exposed voxel faces via AO-preserving 2D coplanar greedy quad merging with 1x1 world UVs. */
export const meshVoxelGrid = (grid: VoxelGrid): PropGeometry => {
  const draft = buildGreedyVoxelDraft(grid);
  return {
    positions: draft.positions,
    normals: draft.normals,
    uvs: draft.uvs,
    colors: draft.colors.finish(),
    indices: draft.indices,
  };
};

/** Greedy-meshes voxel leaf-block crowns with unified cantilever sway `uv1`. */
export const meshLeafVoxelGrid = (grid: VoxelGrid, sway: CrownSwaySpec): PropFoliageGeometry => {
  const draft = buildGreedyVoxelDraft(grid, sway);
  return {
    positions: draft.positions,
    normals: draft.normals,
    uvs: draft.uvs,
    uv1: draft.uv1!,
    colors: draft.colors.finish(),
    indices: draft.indices,
  };
};

const MAX_PROP_CACHE = 512;
const bundleCache = new Map<string, PropGeometryBundle>();

/** Builds (and memoises) grounded voxel trunk + greedy leaf-block crown + rim sprigs for LOD0. */
export const buildProceduralPropBundle = (asset: string): PropGeometryBundle => {
  const cached = bundleCache.get(asset);
  if (cached) return cached;
  if (bundleCache.size >= MAX_PROP_CACHE) bundleCache.clear();
  const villageGrid = buildVillagePropGrid(asset);
  if (villageGrid) {
    const bundle: PropGeometryBundle = {
      trunk: meshVoxelGrid(villageGrid),
      leafBlocks: null,
      foliage: null,
    };
    bundleCache.set(asset, bundle);
    return bundle;
  }
  const seed = hashString(asset);
  const trunk = meshVoxelGrid(buildSpeciesGrid(asset, createMulberry32(seed)));
  const leafGrid = buildSpeciesLeafGrid(asset, createMulberry32(seed ^ 0x9e3779b9), 0.5);
  const shellCards = leafGrid
    ? buildSpeciesBotanicalShell(asset, leafGrid, createMulberry32(seed ^ 0x85ebca6b), 1.0)
    : [];
  const sway = leafGrid ? buildCrownSwaySpec(leafGrid, seed, shellCards) : null;
  const leafBlocks = leafGrid && sway ? meshLeafVoxelGrid(leafGrid, sway) : null;
  const foliage = meshBotanicalShellCards(shellCards, sway);
  const bundle: PropGeometryBundle = { trunk, leafBlocks, foliage };
  bundleCache.set(asset, bundle);
  return bundle;
};
