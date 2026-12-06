import { linearFactor, srgb, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter } from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import type { PropSurfaceRole } from './worldAtlasPbr';
import { floraCellUvRect } from './worldFloraTex';
import { classifyPropAsset } from './worldPropShapes';
import {
  buildProceduralPropBundle,
  sphericalCanopyNormal,
  type PropFoliageGeometry,
  type PropGeometry,
  type PropGeometryBundle,
} from './worldPropVoxels';

const lod2BundleCache = new Map<string, PropGeometryBundle>();

const measureBounds = (positions: readonly number[]) => {
  let [minX, minY, minZ, maxX, maxY, maxZ] = [
    Infinity,
    Infinity,
    Infinity,
    -Infinity,
    -Infinity,
    -Infinity,
  ];
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
};

const pushLod2PrismTrunk = (
  maxH: number,
  radius: number,
  role: PropSurfaceRole,
  albedo: LinearRgb,
): PropGeometry => {
  const [positions, normals, uvs, indices]: [number[], number[], number[], number[]] = [
    [],
    [],
    [],
    [],
  ];
  const colors = createVertexColorWriter(4);
  const [u0, v0, u1, v1] = propRoleUvRect(role);
  for (let s = 0; s < 4; s += 1) {
    const [a0, a1] = [(s * Math.PI) / 2, ((s + 1) * Math.PI) / 2];
    const [c0, s0, c1, s1] = [
      Math.cos(a0) * radius,
      Math.sin(a0) * radius,
      Math.cos(a1) * radius,
      Math.sin(a1) * radius,
    ];
    const [nx, nz] = [Math.cos(a0 + Math.PI / 4), Math.sin(a0 + Math.PI / 4)];
    const base = positions.length / 3;
    positions.push(c0, 0, s0, c1, 0, s1, c1 * 0.72, maxH, s1 * 0.72, c0 * 0.72, maxH, s0 * 0.72);
    for (let k = 0; k < 4; k += 1) normals.push(nx, 0, nz);
    uvs.push(u0, v1, u1, v1, u1, v0, u0, v0);
    colors.corner(albedo, 0.76, 1);
    colors.corner(albedo, 0.76, 1);
    colors.corner(albedo, 0.94, 1);
    colors.corner(albedo, 0.94, 1);
    indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return { positions, normals, uvs, colors: colors.finish(), indices };
};

const pushLod2CrownOcta = (
  foliage: PropFoliageGeometry,
  cell: Parameters<typeof floraCellUvRect>[0],
): PropFoliageGeometry => {
  const b = measureBounds(foliage.positions);
  const [cx, cy, cz] = [(b.minX + b.maxX) * 0.5, (b.minY + b.maxY) * 0.5, (b.minZ + b.maxZ) * 0.5];
  const [rx, ry, rz] = [
    Math.max(0.5, (b.maxX - b.minX) * 0.46),
    Math.max(0.5, (b.maxY - b.minY) * 0.5),
    Math.max(0.5, (b.maxZ - b.minZ) * 0.46),
  ];
  const [u0, v0, u1, v1] = floraCellUvRect(cell);
  const [uc, vc, du, dv] = [(u0 + u1) * 0.5, (v0 + v1) * 0.5, (u1 - u0) * 0.08, (v1 - v0) * 0.08];
  const [positions, normals, uvs, uv1, indices]: [
    number[],
    number[],
    number[],
    number[],
    number[],
  ] = [[], [], [], [], []];
  const colors = createVertexColorWriter(4);
  const rawPhase = cx * 0.37 + cy * 0.23 + cz * 0.41;
  const packedUv1X =
    Math.max(1, Math.round(ry * 2 * 0.4 * 64)) + 0.001 + 0.998 * (rawPhase - Math.floor(rawPhase));
  const ring = 6;
  const addVert = (
    vx: number,
    vy: number,
    vz: number,
    u: number,
    v: number,
    ao: number,
    tSway: number,
  ) => {
    positions.push(vx, vy, vz);
    const n = sphericalCanopyNormal(vx, vy, vz, [cx, cy, cz]);
    normals.push(n[0], n[1], n[2]);
    uvs.push(u, v);
    uv1.push(packedUv1X, tSway);
    colors.corner(linearFactor(0.14, 0.24, 0.08), ao, 1);
  };
  addVert(cx, cy - ry, cz, uc, vc + dv, 0.62, 0);
  for (let i = 0; i < ring; i += 1) {
    const a = (i * Math.PI * 2) / ring;
    addVert(cx + Math.cos(a) * rx, cy, cz + Math.sin(a) * rz, uc + Math.cos(a) * du, vc, 0.84, 0.5);
  }
  addVert(cx, cy + ry, cz, uc, vc - dv, 1.0, 1);
  const topIdx = ring + 1;
  for (let i = 0; i < ring; i += 1) {
    const [cur, nxt] = [1 + i, 1 + ((i + 1) % ring)];
    indices.push(0, cur, nxt, topIdx, nxt, cur);
  }
  return { positions, normals, uvs, uv1, colors: colors.finish(), indices };
};

/** Builds a merged ultra-low-poly distant LOD2 silhouette (octagonal crown dome + 4-sided trunk). */
export const buildProceduralPropLod2Bundle = (asset: string): PropGeometryBundle => {
  const cached = lod2BundleCache.get(asset);
  if (cached) return cached;
  const lod0 = buildProceduralPropBundle(asset);
  if (!lod0.foliage) {
    lod2BundleCache.set(asset, lod0);
    return lod0;
  }
  const tb = measureBounds(lod0.trunk.positions);
  const info = classifyPropAsset(asset);
  const role: PropSurfaceRole = info.variant === 'birch' ? 'prop_bark_pale' : 'prop_bark';
  const cell =
    info.species === 'conifer'
      ? 'conifer_bough'
      : info.species === 'palm'
        ? 'palm_frond'
        : info.variant === 'birch'
          ? 'birch_spray'
          : 'broadleaf_cluster';
  const trunk = pushLod2PrismTrunk(
    Math.max(1.2, tb.maxY * 0.72),
    0.28,
    role,
    toLinear(srgb(0.36, 0.25, 0.16)),
  );
  const foliage = pushLod2CrownOcta(lod0.foliage, cell);
  const bundle: PropGeometryBundle = { trunk, foliage };
  lod2BundleCache.set(asset, bundle);
  return bundle;
};
