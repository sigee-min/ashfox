import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { ResolvedWater } from '../../../../../../../packages/library/sdk/spec/worldManifest';
import { DEFAULT_ASHFOX_SETTINGS, WORLD_WATER_TUNING } from '../../../../settings';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import {
  applyUvTransformMaterial,
  encodeQuantizedUvs,
  normalizePositionsWithBounds,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import type { GreedyMeshBuffers } from './worldBuffer';
import {
  sampleWaterMotion,
  hasDistinctWaterLooks,
  resolveTriangleWaterBody,
} from './worldWaterBody';
import { waterPlanarUvs } from './waterUv';

/**
 * Linear base colour and coverage. Water carries no vertex colour or baked shade: engines derive
 * depth tint from their own depth buffer, and this factor is only the neutral fallback.
 */
const WATER_BASE_COLOR: readonly [number, number, number, number] = [
  ...WORLD_WATER_TUNING.baseColor,
  WORLD_WATER_TUNING.baseAlphaFallback,
];

const emptyWaterSlice = (
  hasCascade: boolean,
  hasSkyAccess: boolean,
  hasSkyExposure: boolean,
): GreedyMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  depth: [],
  ...(hasCascade ? { cascade: [] } : {}),
  ...(hasSkyAccess ? { skyAccess: [] } : {}),
  ...(hasSkyExposure ? { skyExposure: [] } : {}),
  colors: [],
  indices: [],
});

const copyWaterVertex = (
  src: GreedyMeshBuffers,
  dst: GreedyMeshBuffers,
  uvs: readonly number[],
  srcIdx: number,
  remap: Map<number, number>,
): number => {
  const existing = remap.get(srcIdx);
  if (existing !== undefined) return existing;
  const next = dst.positions.length / 3;
  remap.set(srcIdx, next);
  const i3 = srcIdx * 3;
  const i2 = srcIdx * 2;
  dst.positions.push(src.positions[i3]!, src.positions[i3 + 1]!, src.positions[i3 + 2]!);
  dst.normals.push(src.normals[i3]!, src.normals[i3 + 1]!, src.normals[i3 + 2]!);
  dst.uvs.push(uvs[i2]!, uvs[i2 + 1]!);
  if (src.uv1 && src.uv1.length > i2 + 1) dst.uv1!.push(src.uv1[i2]!, src.uv1[i2 + 1]!);
  if (src.depth && src.depth.length > srcIdx) dst.depth!.push(src.depth[srcIdx]!);
  if (dst.cascade && src.cascade && src.cascade.length > i3 + 2) {
    dst.cascade.push(src.cascade[i3]!, src.cascade[i3 + 1]!, src.cascade[i3 + 2]!);
  }
  if (dst.skyAccess) {
    dst.skyAccess.push(
      src.skyAccess && src.skyAccess.length > srcIdx ? src.skyAccess[srcIdx]! : 1.0,
    );
  }
  if (dst.skyExposure) {
    dst.skyExposure.push(
      src.skyExposure && src.skyExposure.length > srcIdx ? src.skyExposure[srcIdx]! : 1.0,
    );
  }
  return next;
};

/** Returns true when a water buffer contains parabolic crest or waterfall manifold triangles. */
const hasWaterCascadeGeometry = (buf: GreedyMeshBuffers | null | undefined): boolean => {
  const cascade = buf?.cascade;
  if (!buf || !cascade || cascade.length < buf.positions.length) return false;
  for (let i = 1; i < cascade.length; i += 3) {
    if (cascade[i]! > 0.05) return true;
  }
  return false;
};

const isCascadeTriangle = (
  cascade: readonly number[],
  a: number,
  b: number,
  c: number,
): boolean => {
  const th = 0.05;
  return cascade[a * 3 + 1]! > th || cascade[b * 3 + 1]! > th || cascade[c * 3 + 1]! > th;
};

/** Compiles a water primitive: POSITION, NORMAL, TEXCOORD_0, TEXCOORD_1, _WATER_DEPTH, _WATER_CASCADE, optional _SKY_EDGE. */
const attenuatedWaterStream = (
  stream: readonly number[] | undefined,
  vCount: number,
): readonly number[] | undefined =>
  stream && stream.length === vCount && stream.some((v) => v < 0.999) ? stream : undefined;

const waterMotionSampler = (product: WorldProduct | undefined, bounds?: PositionBounds) =>
  product
    ? (x: number, y: number, z: number, packed: number) =>
        sampleWaterMotion(
          product,
          bounds ? bounds.center[0] + x * bounds.halfExtent[0] : x,
          bounds ? bounds.center[1] + y * bounds.halfExtent[1] : y,
          bounds ? bounds.center[2] + z * bounds.halfExtent[2] : z,
          packed - Math.floor(packed),
        )
    : undefined;

const compileWaterPrimitive = (
  writer: GltfBinaryWriter,
  buf: GreedyMeshBuffers,
  material: number,
  product: WorldProduct | undefined,
  bounds?: PositionBounds,
  materials?: GltfMaterial[],
  matCache?: Map<string, number>,
): GltfPrimitive => {
  const rawUvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const uvResult = bounds ? encodeQuantizedUvs(rawUvs) : undefined;
  const matIdx =
    bounds && materials && uvResult?.transform
      ? (applyUvTransformMaterial(materials, material, uvResult.transform, matCache) ?? material)
      : material;
  const vCount = buf.positions.length / 3;
  const skyAccess = attenuatedWaterStream(buf.skyAccess, vCount);
  const skyExposure = attenuatedWaterStream(buf.skyExposure, vCount) ?? skyAccess;
  return compileGltfPrimitive(
    writer,
    bounds ? normalizePositionsWithBounds(buf.positions, bounds) : buf.positions,
    buf.normals,
    uvResult ? uvResult.normalizedUvs : rawUvs,
    undefined,
    matIdx,
    buf.indices,
    undefined,
    computeOrthogonalTangents(buf.positions, buf.normals, rawUvs, buf.indices),
    buf.uv1?.length ? buf.uv1 : undefined,
    buf.depth?.length ? buf.depth : undefined,
    buf.cascade?.length === buf.positions.length ? buf.cascade : undefined,
    skyAccess,
    skyExposure,
    undefined,
    undefined,
    undefined,
    undefined,
    waterMotionSampler(product, bounds),
  );
};

/** Per-body split of a chunk or horizon water buffer into surface and cascade primitives. */
export interface WaterBodySlice {
  readonly product: WorldProduct | undefined;
  readonly bodyIndex: number;
  readonly isCascade: boolean;
  readonly buf: GreedyMeshBuffers;
}

/** Per-body material presence summary for material slot allocation. */
export interface WaterBodyMaterialPlan {
  readonly bodyIndex: number;
  readonly hasSurface: boolean;
  readonly hasCascade: boolean;
}

/** Allocated glTF material indices for one water body (`-1` when absent). */
export interface WaterBodyMaterialIndices {
  readonly surface: number;
  readonly cascade: number;
}

interface WaterBodyBucket extends Omit<WaterBodySlice, 'product'> {
  readonly map: Map<number, number>;
}

const getOrCreateWaterBucket = (
  buckets: Map<number, WaterBodyBucket>,
  bodyIndex: number,
  isCascade: boolean,
  hasCascadeAttribute: boolean,
  hasSky: boolean,
  hasExp: boolean,
): WaterBodyBucket => {
  const key = bodyIndex * 2 + Number(isCascade);
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {
      bodyIndex,
      isCascade,
      buf: emptyWaterSlice(hasCascadeAttribute, hasSky, hasExp),
      map: new Map(),
    };
    buckets.set(key, bucket);
  }
  return bucket;
};

/**
 * Batches chunk and horizon triangles by canonical look and sidedness so closed cascades
 * keep back-face culling even when they share a look with surface water.
 */
export const splitWaterBuffersByBody = (
  buf: GreedyMeshBuffers | null | undefined,
  product?: WorldProduct,
): readonly WaterBodySlice[] => {
  if (!buf || buf.indices.length === 0) return [];
  const lookProduct = product && hasDistinctWaterLooks(product) ? product : undefined;
  const hasCasc = hasWaterCascadeGeometry(buf);
  if (!lookProduct && !hasCasc) return [{ product, bodyIndex: 0, isCascade: false, buf }];
  const hasCascAttr = Boolean(buf.cascade && buf.cascade.length === buf.positions.length);
  const uvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const vertCount = buf.positions.length / 3;
  const hasSky = Boolean(buf.skyAccess && buf.skyAccess.some((v) => v < 0.999));
  const hasExp = Boolean(buf.skyExposure && buf.skyExposure.some((v) => v < 0.999));
  const buckets = new Map<number, WaterBodyBucket>();
  for (let t = 0; t < buf.indices.length; t += 3) {
    const [a, b, c] = [buf.indices[t]!, buf.indices[t + 1]!, buf.indices[t + 2]!];
    const isCasc = hasCasc && isCascadeTriangle(buf.cascade!, a, b, c);
    const bodyIndex = lookProduct
      ? resolveTriangleWaterBody(buf, lookProduct, a, b, c, isCasc, vertCount)
      : 0;
    const bucket = getOrCreateWaterBucket(buckets, bodyIndex, isCasc, hasCascAttr, hasSky, hasExp);
    bucket.buf.indices.push(
      copyWaterVertex(buf, bucket.buf, uvs, a, bucket.map),
      copyWaterVertex(buf, bucket.buf, uvs, b, bucket.map),
      copyWaterVertex(buf, bucket.buf, uvs, c, bucket.map),
    );
  }
  return [...buckets.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([, v]) => ({
      product,
      bodyIndex: v.bodyIndex,
      isCascade: v.isCascade,
      buf: v.buf,
    }));
};

/** Summarizes unique water bodies and surface/cascade usage across LOD slices in sorted order. */
export const collectWaterBodyMaterialPlans = (
  sliceGroups: readonly (readonly WaterBodySlice[])[],
): readonly WaterBodyMaterialPlan[] => {
  const map = new Map<number, { hasSurface: boolean; hasCascade: boolean }>();
  for (const slices of sliceGroups) {
    for (const s of slices) {
      const cur = map.get(s.bodyIndex) ?? {
        hasSurface: false,
        hasCascade: false,
      };
      if (s.isCascade) cur.hasCascade = true;
      else cur.hasSurface = true;
      map.set(s.bodyIndex, cur);
    }
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bodyIndex, flags]) => ({ bodyIndex, ...flags }));
};

/** Compiles per-body surface and cascade primitives using each body's allocated material indices. */
export const compileWaterBodyPrimitives = (
  writer: GltfBinaryWriter,
  slices: readonly WaterBodySlice[],
  bodyMats: ReadonlyMap<number, WaterBodyMaterialIndices>,
  bounds?: PositionBounds,
  materials?: GltfMaterial[],
  matCache?: Map<string, number>,
): GltfPrimitive[] => {
  const prims: GltfPrimitive[] = [];
  for (const s of slices) {
    const mats = bodyMats.get(s.bodyIndex);
    if (!mats) continue;
    const matIdx = s.isCascade ? (mats.cascade >= 0 ? mats.cascade : mats.surface) : mats.surface;
    if (matIdx >= 0) {
      prims.push(
        compileWaterPrimitive(writer, s.buf, matIdx, s.product, bounds, materials, matCache),
      );
    }
  }
  return prims;
};

/** The water material: dielectric (metallic 0, IOR 1.333), blended; ripples are analytic in shaders. */
const buildWaterMaterial = (
  body: ResolvedWater | undefined,
  flowSpeed: number | undefined,
  useBodyClarityAlpha: boolean,
  doubleSided = true,
  name = 'world_water',
  bodyIndex = 0,
): GltfMaterial => {
  const alphaClarity =
    useBodyClarityAlpha && body ? body.clarity : DEFAULT_ASHFOX_SETTINGS.water.clarity;
  return {
    name,
    pbrMetallicRoughness: {
      baseColorFactor: [
        WATER_BASE_COLOR[0],
        WATER_BASE_COLOR[1],
        WATER_BASE_COLOR[2],
        Math.round(clamp01(0.99 - alphaClarity * 0.3) * 1000) / 1000,
      ],
      metallicFactor: 0,
      roughnessFactor: WORLD_WATER_TUNING.roughness,
    },
    alphaMode: 'BLEND',
    doubleSided,
    extras: {
      ashfoxWater: {
        bodyIndex,
        ...(flowSpeed !== undefined ? { flowSpeed } : {}),
      },
    },
  };
};

/** Glb document slots for the water material(s), appended after a document's own slots. */
interface WaterMaterialSlots {
  readonly materials: readonly {
    readonly bodyIndex: number;
    readonly surface?: GltfMaterial;
    readonly cascade?: GltfMaterial;
  }[];
}

/** Returns per-body analytic water material slots without any baked ripple texture. */
export const buildWaterMaterialSlots = (
  flowSpeed: number | undefined,
  useBodyClarityAlpha: boolean,
  resolvedBodies: readonly ResolvedWater[],
  bodies: readonly WaterBodyMaterialPlan[],
): WaterMaterialSlots => ({
  materials: bodies.map((b) => {
    const body = resolvedBodies[b.bodyIndex];
    return {
      bodyIndex: b.bodyIndex,
      ...(b.hasSurface
        ? {
            surface: buildWaterMaterial(
              body,
              flowSpeed,
              useBodyClarityAlpha,
              true,
              'world_water',
              b.bodyIndex,
            ),
          }
        : {}),
      ...(b.hasCascade
        ? {
            cascade: buildWaterMaterial(
              body,
              flowSpeed,
              useBodyClarityAlpha,
              false,
              'world_water_cascade',
              b.bodyIndex,
            ),
          }
        : {}),
    };
  }),
});

/** Appends the shared water slots to a document and records its primitive material indices. */
export const appendWaterMaterialIndices = (
  materials: GltfMaterial[],
  water: WaterMaterialSlots | null,
): ReadonlyMap<number, WaterBodyMaterialIndices> => {
  const indices = new Map<number, WaterBodyMaterialIndices>();
  for (const entry of water?.materials ?? []) {
    const surface = entry.surface ? materials.push(entry.surface) - 1 : -1;
    const cascade = entry.cascade ? materials.push(entry.cascade) - 1 : -1;
    indices.set(entry.bodyIndex, { surface, cascade });
  }
  return indices;
};
