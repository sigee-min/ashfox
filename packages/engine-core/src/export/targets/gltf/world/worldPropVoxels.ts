/**
 * Deterministic voxel-trunk + botanical alpha-cutout canopy builders for world scatter and POI props.
 */
import { createMulberry32 } from '../../../../math/rng';
import { voxelAoLevel, aoQuadFlip, VOXEL_AO_CURVE } from '../../../../math/voxelAo';
import {
  linearFactor,
  toLinear,
  type LinearRgb,
  type SrgbRgb,
} from '../../../../textures/colorSpace';
import {
  createVertexColorWriter,
  type LinearVertexColors,
  type VertexColorWriter,
} from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import { TERRAIN_TILE_PX } from './worldAtlasSpec';
import type { PropSurfaceRole } from './worldAtlasPbr';
import { blockOrientation, orientTileLocal, worldBlockHash } from './worldBlockHash';
import { floraCellHull, floraCellUvRect } from './worldFloraTex';
import {
  buildSpeciesCanopy,
  buildSpeciesGrid,
  classifyPropAsset,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  hashString,
  voxelKey,
  type BotanicalCard,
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

export interface PropFoliageGeometry extends PropGeometry {
  readonly uv1: readonly number[];
}

export interface PropGeometryBundle {
  readonly trunk: PropGeometry;
  readonly foliage: PropFoliageGeometry | null;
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

/** World-scale texel density for scatter props (64 texels/metre inside each 128px tile slot). */
export const PROP_TEXELS_PER_METER = 64;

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
  if (role === 'prop_bark_top') {
    const [oa, ob] = orientTileLocal(lu, lv, orient);
    const pad = 0.5 - frac * 0.5;
    return [pad + frac * oa, pad + frac * ob];
  }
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

const emitVoxelFace = (
  draft: PropMeshDraft,
  grid: VoxelGrid,
  cell: readonly [number, number, number],
  baseRole: PropSurfaceRole,
  albedo: LinearRgb,
  face: (typeof FACES)[number],
  faceIdx: number,
): void => {
  const [x, y, z] = cell;
  const role: PropSurfaceRole =
    face.d[1] === 1 && baseRole === 'prop_bark' ? 'prop_bark_top' : baseRole;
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
    draft.colors.corner(albedo, isLeaf ? 0.68 + 0.32 * rawAo : rawAo);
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
    if (dy === -1 && cell[1] === 0) continue;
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
  const keys = new Uint32Array(grid.cells.size);
  let keyIdx = 0;
  for (const k of grid.cells.keys()) keys[keyIdx++] = k;
  keys.sort();
  const cell: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    cell[0] = decodeVoxelX(k);
    cell[1] = decodeVoxelY(k);
    cell[2] = decodeVoxelZ(k);
    emitCellFaces(draft, grid, cell, grid.cells.get(k)!);
  }
  const { positions, normals, uvs, indices, colors } = draft;
  return { positions, normals, uvs, colors: colors.finish(), indices };
};

const cross3 = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): readonly [number, number, number] => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const norm3 = (v: readonly [number, number, number]): readonly [number, number, number] => {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
};

export const sphericalCanopyNormal = (
  px: number,
  py: number,
  pz: number,
  lobeCenter: readonly [number, number, number],
): readonly [number, number, number] => {
  const dx = px - lobeCenter[0];
  const dy = py - lobeCenter[1];
  const dz = pz - lobeCenter[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  return norm3([dx / len, dy / len + 0.25, dz / len]);
};

const packCardUv1X = (card: BotanicalCard): number => {
  const cardSpanM = Math.hypot(
    card.tip[0] - card.origin[0],
    card.tip[1] - card.origin[1],
    card.tip[2] - card.origin[2],
  );
  const rawPhase =
    (card.origin[0] * 0.7 + card.tip[0] * 0.3) * 0.37 +
    (card.origin[1] * 0.7 + card.tip[1] * 0.3) * 0.23 +
    (card.origin[2] * 0.7 + card.tip[2] * 0.3) * 0.41;
  const phase01 = 0.001 + 0.998 * (rawPhase - Math.floor(rawPhase));
  const hQ = Math.max(1, Math.round(cardSpanM * card.swayWeight * 64));
  return hQ + phase01;
};

const emitCard = (
  card: BotanicalCard,
  pos: number[],
  nrm: number[],
  uvs: number[],
  uv1: number[],
  cols: VertexColorWriter,
  idx: number[],
): void => {
  const dir = norm3([
    card.tip[0] - card.origin[0],
    card.tip[1] - card.origin[1],
    card.tip[2] - card.origin[2],
  ]);
  const ref: readonly [number, number, number] = Math.abs(dir[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0];
  const r = norm3(cross3(dir, ref));
  const u = norm3(cross3(r, dir));
  const [cr, sr] = [Math.cos(card.rollRad), Math.sin(card.rollRad)];
  const side: readonly [number, number, number] = [
    (r[0] * cr + u[0] * sr) * card.halfWidth,
    (r[1] * cr + u[1] * sr) * card.halfWidth,
    (r[2] * cr + u[2] * sr) * card.halfWidth,
  ];
  const cardN = norm3([
    u[0] * cr - r[0] * sr + dir[0] * 0.35,
    u[1] * cr - r[1] * sr + 0.85,
    u[2] * cr - r[2] * sr + dir[2] * 0.35,
  ]);
  const base = pos.length / 3;
  const [u0, v0, u1, v1] = floraCellUvRect(card.cell);
  const hull = floraCellHull(card.cell);
  const packedUv1X = packCardUv1X(card);
  for (const [lu, lv] of hull) {
    const t = 1 - lv;
    const s = 2 * lu - 1;
    const vx = card.origin[0] + (card.tip[0] - card.origin[0]) * t + side[0] * s;
    const vy = card.origin[1] + (card.tip[1] - card.origin[1]) * t + side[1] * s;
    const vz = card.origin[2] + (card.tip[2] - card.origin[2]) * t + side[2] * s;
    pos.push(vx, vy, vz);
    const vn = card.lobeCenter ? sphericalCanopyNormal(vx, vy, vz, card.lobeCenter) : cardN;
    nrm.push(vn[0], vn[1], vn[2]);
    uvs.push(u0 + (u1 - u0) * lu, v0 + (v1 - v0) * lv);
    uv1.push(packedUv1X, t);
    const tint = linearFactor(
      card.innerTint[0] + (card.outerTint[0] - card.innerTint[0]) * t,
      card.innerTint[1] + (card.outerTint[1] - card.innerTint[1]) * t,
      card.innerTint[2] + (card.outerTint[2] - card.innerTint[2]) * t,
    );
    cols.corner(tint, 1, 1);
  }
  for (let i = 1; i < hull.length - 1; i += 1) idx.push(base, base + i, base + i + 1);
};

/** Meshes alpha-cutout botanical canopy cards with wind sway UV1 and interior core shading. */
const meshBotanicalCards = (cards: readonly BotanicalCard[]): PropFoliageGeometry | null => {
  if (cards.length === 0) return null;
  const [positions, normals, uvs, uv1, indices]: [
    number[],
    number[],
    number[],
    number[],
    number[],
  ] = [[], [], [], [], []];
  const colors = createVertexColorWriter(4);
  for (const card of cards) emitCard(card, positions, normals, uvs, uv1, colors, indices);
  return { positions, normals, uvs, uv1, colors: colors.finish(), indices };
};

const MAX_PROP_CACHE = 512;
const bundleCache = new Map<string, PropGeometryBundle>();

/** Builds (and memoises) grounded voxel trunk + botanical canopy card geometry for a prop asset. */
export const buildProceduralPropBundle = (asset: string): PropGeometryBundle => {
  const cached = bundleCache.get(asset);
  if (cached) return cached;
  if (bundleCache.size >= MAX_PROP_CACHE) bundleCache.clear();
  const villageGrid = buildVillagePropGrid(asset);
  if (villageGrid) {
    const bundle: PropGeometryBundle = { trunk: meshVoxelGrid(villageGrid), foliage: null };
    bundleCache.set(asset, bundle);
    return bundle;
  }
  const seed = hashString(asset);
  const trunk = meshVoxelGrid(buildSpeciesGrid(asset, createMulberry32(seed)));
  const foliage = meshBotanicalCards(
    buildSpeciesCanopy(asset, createMulberry32(seed ^ 0x9e3779b9)),
  );
  const bundle: PropGeometryBundle = { trunk, foliage };
  bundleCache.set(asset, bundle);
  return bundle;
};
