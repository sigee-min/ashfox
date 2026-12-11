import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { createLazyValue } from '../../../../lazy';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_WATER_TUNING,
  type AshfoxWaterSettings,
} from '../../../../settings';
import { tangentNormalFromHeightGradient } from '../../../../textures/normalMap';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfImage, GltfMaterial, GltfPrimitive, GltfSampler, GltfTexture } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import type { GreedyMeshBuffers } from './worldBuffer';
import type { PointExposureSampler } from './worldSkyExposure';
import { hasDistinctWaterLooks, resolveWaterBodyIndexAt } from './worldWaterBody';

/** Allocates empty chunk water mesh buffers (including optional sky-exposure channel). */
export const createWaterMeshBuffers = (withSkyExposure: boolean): GreedyMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  depth: [],
  cascade: [],
  skyAccess: [],
  ...(withSkyExposure ? { skyExposure: [] } : {}),
  colors: [],
  skipColors: true,
  indices: [],
});

/** Populates per-vertex sky exposure on a finalized chunk water buffer from the chunk exposure field. */
export const fillWaterSkyExposure = (
  buf: GreedyMeshBuffers,
  skyExposureSampler: PointExposureSampler | undefined,
): void => {
  if (!skyExposureSampler || !buf.skyExposure) return;
  const vCount = buf.positions.length / 3;
  for (let v = 0; v < vCount; v += 1) {
    const i3 = v * 3;
    const sampled = skyExposureSampler(
      buf.positions[i3]!,
      buf.positions[i3 + 1]! + 0.15,
      buf.positions[i3 + 2]!,
    );
    const sub = buf.skyAccess && buf.skyAccess.length > v && buf.skyAccess[v]! < 0.999;
    buf.skyExposure.push(sub ? 0 : Math.min(1, Math.max(0, sampled)));
  }
};

/** One ripple tile per this many world metres on every water face (128 px / 8 m = 16 px/m). */
const WATER_UV_METRES = WORLD_WATER_TUNING.uvMetres;
const RIPPLE_PX = WORLD_WATER_TUNING.ripplePx;
/**
 * Linear base colour and coverage. Water carries no vertex colour or baked shade: engines derive
 * depth tint from their own depth buffer, and this factor is only the neutral fallback.
 */
const WATER_BASE_COLOR: readonly [number, number, number, number] = [
  ...WORLD_WATER_TUNING.baseColor,
  WORLD_WATER_TUNING.baseAlphaFallback,
];

// Integer cycles per tile keep the multi-octave ripple field 100% seamless under REPEAT wrapping.
const RIPPLE_OCTAVES: readonly (readonly [number, number, number, number])[] = [
  [1, 2, 0.4, 0.34],
  [3, -1, 1.3, 0.26],
  [5, 4, 2.1, 0.19],
  [-7, 6, 0.8, 0.14],
  [11, 9, 2.7, 0.1],
  [-15, 13, 1.9, 0.065],
  [21, -17, 3.4, 0.04],
];

const rippleHeight = (x: number, y: number): number => {
  const t = (2 * Math.PI) / RIPPLE_PX;
  const warpX = Math.sin(t * (2 * y + x) + 0.5) * 0.35;
  const warpY = Math.cos(t * (x - 3 * y) + 1.1) * 0.35;
  let h = 0;
  for (const [kx, ky, phase, amp] of RIPPLE_OCTAVES) {
    h += Math.sin(t * (kx * x + ky * y) + phase + warpX * 0.5 + warpY * 0.5) * amp;
  }
  return h;
};

/** Seamless 128px glTF tangent-space (+Y up) multi-octave ripple normal map shared by every water material. */
const waterRippleNormalPng = createLazyValue<Uint8Array>(() => {
  const rgba = new Uint8Array(RIPPLE_PX * RIPPLE_PX * 4);
  for (let y = 0; y < RIPPLE_PX; y += 1) {
    for (let x = 0; x < RIPPLE_PX; x += 1) {
      const du = rippleHeight(x + 1, y) - rippleHeight(x - 1, y);
      const dv = rippleHeight(x, y + 1) - rippleHeight(x, y - 1);
      const [nx, ny, nz] = tangentNormalFromHeightGradient(du, dv, 0.75);
      const o = (y * RIPPLE_PX + x) * 4;
      rgba[o] = Math.round((nx * 0.5 + 0.5) * 255);
      rgba[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      rgba[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      rgba[o + 3] = 255;
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(RIPPLE_PX, RIPPLE_PX, rgba));
});

/**
 * World-space planar UVs (metres / WATER_UV_METRES): preserves authored cascade UVs when present,
 * otherwise projects horizontal surfaces as (x, z) and steep faces along span and y.
 */
const waterPlanarUvs = (
  positions: readonly number[],
  normals: readonly number[],
  existingUvs?: readonly number[],
): number[] => {
  const expectedUvLen = (positions.length / 3) * 2;
  if (existingUvs && existingUvs.length === expectedUvLen) return [...existingUvs];
  const uvs: number[] = [];
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
    const [ax, ay, az] = [
      Math.abs(normals[i]!),
      Math.abs(normals[i + 1]!),
      Math.abs(normals[i + 2]!),
    ];
    const [u, v] = ay >= 0.35 ? [x, z] : ax >= az ? [z, -y] : [x, -y];
    uvs.push(u / WATER_UV_METRES, v / WATER_UV_METRES);
  }
  return uvs;
};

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

/**
 * Splits a water buffer into double-sided horizontal surface quads (`world_water`) and
 * closed FrontSide parabolic cascade manifolds (`world_water_cascade`).
 */
const splitWaterBuffersByCascade = (
  buf: GreedyMeshBuffers,
): {
  readonly surface: GreedyMeshBuffers;
  readonly cascade: GreedyMeshBuffers | null;
} => {
  if (!hasWaterCascadeGeometry(buf)) return { surface: buf, cascade: null };
  const cascadeAttr = buf.cascade!;
  const uvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const surfMap = new Map<number, number>();
  const cascMap = new Map<number, number>();
  const hasSky = Boolean(buf.skyAccess && buf.skyAccess.some((v) => v < 0.999));
  const hasExp = Boolean(buf.skyExposure && buf.skyExposure.some((v) => v < 0.999));
  const surface = emptyWaterSlice(true, hasSky, hasExp);
  const cascade = emptyWaterSlice(true, hasSky, hasExp);
  for (let t = 0; t < buf.indices.length; t += 3) {
    const [a, b, c] = [buf.indices[t]!, buf.indices[t + 1]!, buf.indices[t + 2]!];
    const isCasc = isCascadeTriangle(cascadeAttr, a, b, c);
    const dst = isCasc ? cascade : surface;
    const map = isCasc ? cascMap : surfMap;
    dst.indices.push(
      copyWaterVertex(buf, dst, uvs, a, map),
      copyWaterVertex(buf, dst, uvs, b, map),
      copyWaterVertex(buf, dst, uvs, c, map),
    );
  }
  return { surface, cascade: cascade.indices.length > 0 ? cascade : null };
};

/** Compiles a water primitive: POSITION, NORMAL, TEXCOORD_0, TEXCOORD_1, _WATER_DEPTH, _WATER_CASCADE, optional _SKY_ACCESS / _SKY_EXPOSURE. */
export const compileWaterPrimitive = (
  writer: GltfBinaryWriter,
  buf: GreedyMeshBuffers,
  material: number,
): GltfPrimitive => {
  const uvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const uv1 = buf.uv1 && buf.uv1.length > 0 ? buf.uv1 : undefined;
  const depth = buf.depth && buf.depth.length > 0 ? buf.depth : undefined;
  const cascade =
    buf.cascade && buf.cascade.length === buf.positions.length ? buf.cascade : undefined;
  const vCount = buf.positions.length / 3;
  const skyAccess =
    buf.skyAccess && buf.skyAccess.length === vCount && buf.skyAccess.some((v) => v < 0.999)
      ? buf.skyAccess
      : undefined;
  const skyExposure =
    buf.skyExposure && buf.skyExposure.length === vCount && buf.skyExposure.some((v) => v < 0.999)
      ? buf.skyExposure
      : undefined;
  return compileGltfPrimitive(
    writer,
    buf.positions,
    buf.normals,
    uvs,
    undefined,
    material,
    buf.indices,
    undefined,
    computeOrthogonalTangents(buf.positions, buf.normals, uvs, buf.indices),
    uv1,
    depth,
    cascade,
    skyAccess,
    skyExposure,
  );
};

/** Per-body split of a chunk or horizon water buffer into surface and cascade primitives. */
export interface WaterBodySlice {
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

interface WaterBodyBucket {
  readonly bodyIndex: number;
  readonly isCascade: boolean;
  readonly buf: GreedyMeshBuffers;
  readonly map: Map<number, number>;
}

const splitSingleWaterBody = (buf: GreedyMeshBuffers): WaterBodySlice[] => {
  const split = splitWaterBuffersByCascade(buf);
  const out: WaterBodySlice[] = [];
  if (split.surface.indices.length > 0) {
    out.push({ bodyIndex: 0, isCascade: false, buf: split.surface });
  }
  if (split.cascade && split.cascade.indices.length > 0) {
    out.push({ bodyIndex: 0, isCascade: true, buf: split.cascade });
  }
  return out;
};

const triangleMarineFraction = (
  depth: readonly number[] | undefined,
  vertCount: number,
  a: number,
  b: number,
  c: number,
): number => {
  if (!depth || depth.length < vertCount) return 0;
  const frac = (i: number): number => (depth[i]! > 0 ? depth[i]! - Math.floor(depth[i]!) : 0);
  return (frac(a) + frac(b) + frac(c)) / 3;
};

const resolveTriangleWaterBody = (
  buf: GreedyMeshBuffers,
  product: WorldProduct,
  a: number,
  b: number,
  c: number,
  isCasc: boolean,
  vertCount: number,
): number => {
  const cx = (buf.positions[a * 3]! + buf.positions[b * 3]! + buf.positions[c * 3]!) / 3;
  const cy =
    (buf.positions[a * 3 + 1]! + buf.positions[b * 3 + 1]! + buf.positions[c * 3 + 1]!) / 3;
  const cz =
    (buf.positions[a * 3 + 2]! + buf.positions[b * 3 + 2]! + buf.positions[c * 3 + 2]!) / 3;
  const marine = triangleMarineFraction(buf.depth, vertCount, a, b, c);
  return resolveWaterBodyIndexAt(product, cx, cy, cz, isCasc, marine);
};

const getOrCreateWaterBucket = (
  buckets: Map<number, WaterBodyBucket>,
  bodyIndex: number,
  isCasc: boolean,
  hasCasc: boolean,
  hasSky: boolean,
  hasExp: boolean,
): WaterBodyBucket => {
  const key = bodyIndex * 2 + (isCasc ? 1 : 0);
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {
      bodyIndex,
      isCascade: isCasc,
      buf: emptyWaterSlice(hasCasc, hasSky, hasExp),
      map: new Map(),
    };
    buckets.set(key, bucket);
  }
  return bucket;
};

/**
 * Splits a water buffer by `(canonicalLookBodyIndex, isCascade)` into deterministic primitive slices.
 * Bodies sharing one resolved look merge into one draw per chunk LOD; when the world has <= 1
 * distinct look, preserves the single-look fast path.
 */
export const splitWaterBuffersByBody = (
  buf: GreedyMeshBuffers | null | undefined,
  product?: WorldProduct,
): readonly WaterBodySlice[] => {
  if (!buf || buf.indices.length === 0) return [];
  if (!product || !hasDistinctWaterLooks(product)) return splitSingleWaterBody(buf);
  const hasCasc = hasWaterCascadeGeometry(buf);
  const hasCascAttr = Boolean(buf.cascade && buf.cascade.length === buf.positions.length);
  const uvs = waterPlanarUvs(buf.positions, buf.normals, buf.uvs);
  const vertCount = buf.positions.length / 3;
  const hasSky = Boolean(buf.skyAccess && buf.skyAccess.some((v) => v < 0.999));
  const hasExp = Boolean(buf.skyExposure && buf.skyExposure.some((v) => v < 0.999));
  const buckets = new Map<number, WaterBodyBucket>();
  for (let t = 0; t < buf.indices.length; t += 3) {
    const [a, b, c] = [buf.indices[t]!, buf.indices[t + 1]!, buf.indices[t + 2]!];
    const isCasc = hasCasc && isCascadeTriangle(buf.cascade!, a, b, c);
    const bodyIndex = resolveTriangleWaterBody(buf, product, a, b, c, isCasc, vertCount);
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
): GltfPrimitive[] => {
  const prims: GltfPrimitive[] = [];
  for (const s of slices) {
    const mats = bodyMats.get(s.bodyIndex);
    if (!mats) continue;
    const matIdx = s.isCascade ? (mats.cascade >= 0 ? mats.cascade : mats.surface) : mats.surface;
    if (matIdx >= 0) prims.push(compileWaterPrimitive(writer, s.buf, matIdx));
  }
  return prims;
};

/** The water material: dielectric (metallic 0, IOR 1.33), blended, ripple-normal mapped. */
const buildWaterMaterial = (
  normalTexture: number,
  water: AshfoxWaterSettings | undefined,
  doubleSided = true,
  name = 'world_water',
  bodyIndex = 0,
): GltfMaterial => ({
  name,
  pbrMetallicRoughness: {
    baseColorFactor: [
      WATER_BASE_COLOR[0],
      WATER_BASE_COLOR[1],
      WATER_BASE_COLOR[2],
      Math.round(clamp01(0.99 - (water ?? DEFAULT_ASHFOX_SETTINGS.water).clarity * 0.3) * 1000) /
        1000,
    ],
    metallicFactor: 0,
    roughnessFactor: WORLD_WATER_TUNING.roughness,
  },
  normalTexture: {
    index: normalTexture,
    scale: WORLD_WATER_TUNING.normalScale,
  },
  alphaMode: 'BLEND',
  doubleSided,
  extras: {
    ashfoxWater: {
      bodyIndex,
      ...(water ? { flowSpeed: water.flowSpeed } : {}),
    },
  },
});

/** Glb document slots for the water material(s), appended after a document's own slots. */
interface WaterMaterialSlots {
  readonly materials: readonly {
    readonly bodyIndex: number;
    readonly surface?: GltfMaterial;
    readonly cascade?: GltfMaterial;
  }[];
  readonly image: GltfImage;
  readonly texture: GltfTexture;
  readonly sampler: GltfSampler;
}

/** Writes the shared ripple map into `writer` and returns per-body water material slots. */
export const buildWaterMaterialSlots = (
  writer: GltfBinaryWriter,
  textureIndex: number,
  samplerIndex: number,
  imageIndex: number,
  water: AshfoxWaterSettings | undefined,
  bodies: readonly WaterBodyMaterialPlan[],
): WaterMaterialSlots => ({
  materials: bodies.map((b) => ({
    bodyIndex: b.bodyIndex,
    ...(b.hasSurface
      ? {
          surface: buildWaterMaterial(textureIndex, water, true, 'world_water', b.bodyIndex),
        }
      : {}),
    ...(b.hasCascade
      ? {
          cascade: buildWaterMaterial(
            textureIndex,
            water,
            false,
            'world_water_cascade',
            b.bodyIndex,
          ),
        }
      : {}),
  })),
  image: {
    bufferView: writer.addBufferView(waterRippleNormalPng()),
    mimeType: 'image/png',
    name: 'water_ripple_normal',
  },
  texture: {
    sampler: samplerIndex,
    source: imageIndex,
    name: 'water_ripple_normal',
  },
  // The ripple tiles every 8 m, so distant water minifies it heavily: trilinear mipmaps
  // (LINEAR_MIPMAP_LINEAR) keep the normal map from aliasing into shimmer.
  sampler: { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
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
