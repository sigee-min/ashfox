/**
 * Deterministic voxel-cluster proxies for world scatter and POI instances. Each asset
 * id maps to a species silhouette (oak, birch, conifer, palm, dead snag, shrub, mossy
 * boulder, village dressing) built from small voxels with per-cell PropSurfaceRole and
 * sRGB tint, emitting atlas-mapped TEXCOORD_0 UVs and linear albedo * corner AO.
 */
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
import { blockOrientation, orientTileLocal, worldBlockHash } from './worldBlockHash';
import {
  buildSpeciesGrid,
  classifyPropAsset,
  createRng,
  hashString,
  voxelKey,
  type PropCell,
  type VoxelGrid,
} from './worldPropShapes';
import { buildVillagePropGrid } from './worldVillageProps';

export { classifyPropAsset };

export interface PropGeometry {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly colors: LinearVertexColors;
  readonly indices: readonly number[];
}

const DIRECTIONAL_ROLES: ReadonlySet<PropSurfaceRole> = new Set<PropSurfaceRole>([
  'prop_bark',
  'prop_bark_pale',
  'prop_wood_plank',
  'prop_thatch',
  'prop_stone_cut',
]);

const FACES = [
  {
    d: [0, 1, 0],
    c: [
      [0, 1, 0],
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
    ],
    uv: [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 0],
    ],
  },
  {
    d: [0, -1, 0],
    c: [
      [0, 0, 1],
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
    ],
    uv: [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 0],
    ],
  },
  {
    d: [0, 0, 1],
    c: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
    uv: [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ],
  },
  {
    d: [0, 0, -1],
    c: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
    uv: [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ],
  },
  {
    d: [1, 0, 0],
    c: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
    uv: [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ],
  },
  {
    d: [-1, 0, 0],
    c: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
    uv: [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ],
  },
] as const;

const isPropCell = (cell: PropCell | SrgbRgb): cell is PropCell => !Array.isArray(cell);

const occupied = (grid: VoxelGrid, x: number, y: number, z: number): 0 | 1 =>
  grid.cells.has(voxelKey(x, y, z)) ? 1 : 0;

/** AO level at one face corner: occupancy of the two edge and one diagonal cells beyond the face. */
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
  readonly indices: number[];
  readonly colors: VertexColorWriter;
}

const faceUvOrientation = (
  role: PropSurfaceRole,
  dy: number,
  x: number,
  y: number,
  z: number,
  faceIdx: number,
): number => {
  const h = worldBlockHash(x, y, z, faceIdx + 17);
  if (dy === 0 && DIRECTIONAL_ROLES.has(role)) return (h & 1) * 4;
  return blockOrientation(h);
};

const LEAF_ROLES: ReadonlySet<PropSurfaceRole> = new Set<PropSurfaceRole>([
  'prop_leaf_broad',
  'prop_leaf_needle',
  'prop_leaf_frond',
]);

/** World-scale texel density for scatter props (16 texels/metre inside each 32px tile slot). */
export const PROP_TEXELS_PER_METER = 16;

const modPos = (v: number, m: number): number => ((v % m) + m) % m;

const faceSubRectUv = (
  lu: number,
  lv: number,
  cell: readonly [number, number, number],
  d: readonly [number, number, number],
  voxelSizeM: number,
  role: PropSurfaceRole,
  orient: number,
): readonly [number, number] => {
  const frac = Math.min(1, (voxelSizeM * PROP_TEXELS_PER_METER) / TERRAIN_TILE_PX);
  const steps = Math.max(1, Math.floor(1 / frac));
  const [cu, cv] =
    d[1] !== 0 ? [cell[0], cell[2]] : d[2] !== 0 ? [cell[0], cell[1]] : [cell[2], cell[1]];
  const su0 = modPos(cu, steps) * frac;
  const sv0 = modPos(cv, steps) * frac;
  if (d[1] === 0 && DIRECTIONAL_ROLES.has(role)) {
    const mu = orient & 4 ? 1 - lu : lu;
    return [su0 + frac * mu, 1 - sv0 - frac * (1 - lv)];
  }
  const [oa, ob] = orientTileLocal(lu, lv, orient);
  return [su0 + frac * oa, sv0 + frac * ob];
};

/** Emits one exposed voxel face: 16px/m sub-rected atlas UVs, non-muddy linear albedo x AO, and AO-split quad. */
const emitVoxelFace = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  cell: readonly [number, number, number],
  role: PropSurfaceRole,
  albedo: LinearRgb,
  face: (typeof FACES)[number],
  faceIdx: number,
): void => {
  const [x, y, z] = cell;
  const base = draft.positions.length / 3;
  const ao = face.c.map((c) => cornerAo(grid, x, y, z, face.d, c));
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  const [du, dv] = [u1 - u0, v1 - v0];
  const orient = faceUvOrientation(role, face.d[1], x, y, z, faceIdx);
  const isLeaf = LEAF_ROLES.has(role);
  face.c.forEach((c, i) => {
    draft.positions.push(
      (x + c[0] - 0.5) * grid.size,
      (y + c[1]) * grid.size,
      (z + c[2] - 0.5) * grid.size,
    );
    draft.normals.push(face.d[0], face.d[1], face.d[2]);
    const [lu, lv] = face.uv[i]!;
    const [ra, rb] = faceSubRectUv(lu, lv, cell, face.d, grid.size, role, orient);
    draft.uvs.push(u0 + du * ra, v0 + dv * rb);
    const rawAo = VOXEL_AO_CURVE[ao[i]!]!;
    const aoFactor = isLeaf ? 0.65 + 0.35 * rawAo : 0.5 + 0.5 * rawAo;
    draft.colors.corner(albedo, aoFactor);
  });
  const quad = aoQuadFlip(ao[0]!, ao[1]!, ao[2]!, ao[3]!) ? [0, 1, 3, 1, 2, 3] : [0, 1, 2, 0, 2, 3];
  for (const corner of quad) draft.indices.push(base + corner);
};

const emitCellFaces = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  cell: readonly [number, number, number],
  rawCell: PropCell | SrgbRgb,
): void => {
  const role: PropSurfaceRole = isPropCell(rawCell) ? rawCell.role : 'prop_stone_cut';
  const albedo = toLinear(isPropCell(rawCell) ? rawCell.tint : rawCell);
  for (let f = 0; f < FACES.length; f += 1) {
    const face = FACES[f]!;
    const [dx, dy, dz] = face.d;
    if (grid.cells.has(voxelKey(cell[0] + dx, cell[1] + dy, cell[2] + dz))) continue;
    if (dy === -1 && cell[1] === 0) continue; // ground contact face is never visible
    emitVoxelFace(draft, grid, cell, role, albedo, face, f);
  }
};

/** Meshes exposed voxel faces with atlas-mapped UVs and linear albedo x corner AO vertex colors. */
export const meshVoxelGrid = (grid: VoxelGrid): PropGeometry => {
  const draft: PropMeshDraft = {
    positions: [],
    normals: [],
    uvs: [],
    indices: [],
    colors: createVertexColorWriter(4),
  };
  const sorted = [...grid.cells.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [k, rawCell] of sorted) {
    emitCellFaces(draft, grid, k.split(',').map(Number) as [number, number, number], rawCell);
  }
  const { positions, normals, uvs, indices, colors } = draft;
  return { positions, normals, uvs, colors: colors.finish(), indices };
};

const geometryCache = new Map<string, PropGeometry>();

/** Builds (and memoises) the instanced proxy geometry for a scatter or POI asset id. */
export const buildProceduralPropGeometry = (asset: string): PropGeometry => {
  const cached = geometryCache.get(asset);
  if (cached) return cached;
  const grid = buildVillagePropGrid(asset) ?? buildSpeciesGrid(asset, createRng(hashString(asset)));
  const geom = meshVoxelGrid(grid);
  geometryCache.set(asset, geom);
  return geom;
};
