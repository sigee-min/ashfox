import { createMulberry32 } from '../../../../math/rng';
import { srgb, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter } from '../../../../textures/vertexColor';
import { propRoleUvRect } from './worldAtlas';
import type { PropSurfaceRole } from './worldAtlasPbr';
import { appendOpaqueLeafCore, appendOpaqueLod2Blocks, meshLeafCrownShell } from './worldLeafMesh';
import {
  buildCrownSwaySpec,
  trunkSwayWeight,
  type CrownSwaySpec,
  type PropMeshDraft,
} from './worldPropGrid';
import {
  buildSpeciesGrid,
  buildSpeciesLeafGrid,
  classifyPropAsset,
  hashString,
} from './worldPropShapes';
import {
  buildProceduralPropBundle,
  buildVoxelMeshDraft,
  finishPropDraft,
  type PropGeometryBundle,
} from './worldPropVoxels';

const lod1BundleCache = new Map<string, PropGeometryBundle>();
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

const pushLod2PrismTrunkDraft = (
  maxH: number,
  radius: number,
  role: PropSurfaceRole,
  albedo: LinearRgb,
  sway: CrownSwaySpec,
): PropMeshDraft => {
  const [positions, normals, uvs, uv1, indices]: [
    number[],
    number[],
    number[],
    number[],
    number[],
  ] = [[], [], [], [], []];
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
    const pts: readonly (readonly [number, number, number])[] = [
      [c0, 0, s0],
      [c1, 0, s1],
      [c1 * 0.72, maxH, s1 * 0.72],
      [c0 * 0.72, maxH, s0 * 0.72],
    ];
    for (const [px, py, pz] of pts) {
      positions.push(px, py, pz);
      normals.push(nx, 0, nz);
      uv1.push(sway.packedUv1X, trunkSwayWeight(px, py, pz, sway));
    }
    uvs.push(u0, v1, u1, v1, u1, v0, u0, v0);
    colors.corner(albedo, 0.76, 1);
    colors.corner(albedo, 0.76, 1);
    colors.corner(albedo, 0.94, 1);
    colors.corner(albedo, 0.94, 1);
    indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return { positions, normals, uvs, uv1, indices, colors };
};

/** Builds LOD1: trunk + Layer 0 greedy core + Layer 1 greedy 0.00m cutout shell only (4 tris/face). */
export const buildProceduralPropLod1Bundle = (asset: string): PropGeometryBundle => {
  const cached = lod1BundleCache.get(asset);
  if (cached) return cached;
  const lod0 = buildProceduralPropBundle(asset);
  if (!lod0.leafBlocks) {
    lod1BundleCache.set(asset, lod0);
    return lod0;
  }
  const seed = hashString(asset);
  const trunkGrid = buildSpeciesGrid(asset, createMulberry32(seed));
  const leafGrid = buildSpeciesLeafGrid(asset, createMulberry32(seed ^ 0x9e3779b9), 1.0)!;
  const sway = buildCrownSwaySpec(leafGrid, seed);
  const trunkDraft = buildVoxelMeshDraft(trunkGrid, sway);
  appendOpaqueLeafCore(trunkDraft, leafGrid, sway);
  const bundle: PropGeometryBundle = {
    trunk: finishPropDraft(trunkDraft),
    leafBlocks: meshLeafCrownShell(leafGrid, sway, false),
  };
  lod1BundleCache.set(asset, bundle);
  return bundle;
};

/** Builds LOD2: single greedy OPAQUE block hull + 4-sided trunk in 1 OPAQUE draw call (0 cutout draws). */
export const buildProceduralPropLod2Bundle = (asset: string): PropGeometryBundle => {
  const cached = lod2BundleCache.get(asset);
  if (cached) return cached;
  const lod0 = buildProceduralPropBundle(asset);
  if (!lod0.leafBlocks) {
    lod2BundleCache.set(asset, lod0);
    return lod0;
  }
  const tb = measureBounds(lod0.trunk.positions);
  const info = classifyPropAsset(asset);
  const role: PropSurfaceRole = info.variant === 'birch' ? 'prop_bark_pale' : 'prop_bark';
  const seed = hashString(asset);
  const lod2Size = info.species === 'shrub' ? 1.0 : info.species === 'palm' ? 1.5 : 2.0;
  const leafGrid = buildSpeciesLeafGrid(asset, createMulberry32(seed ^ 0x9e3779b9), lod2Size)!;
  const sway = buildCrownSwaySpec(leafGrid, seed);
  const trunkDraft = pushLod2PrismTrunkDraft(
    Math.max(1.2, tb.maxY * 0.72),
    0.28,
    role,
    toLinear(srgb(0.36, 0.25, 0.16)),
    sway,
  );
  appendOpaqueLod2Blocks(trunkDraft, leafGrid, sway);
  const bundle: PropGeometryBundle = { trunk: finishPropDraft(trunkDraft), leafBlocks: null };
  lod2BundleCache.set(asset, bundle);
  return bundle;
};
