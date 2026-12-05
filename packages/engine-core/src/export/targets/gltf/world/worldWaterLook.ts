import { clamp01 } from '@ashfox/internal-contracts';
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

/** Index of refraction of fresh and sea water (KHR_materials_ior). */
const WATER_IOR = WORLD_WATER_TUNING.ior;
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
 * World-space planar UVs (metres / WATER_UV_METRES): surfaces (including sloped river ribbons)
 * project (x, z), while steep vertical risers and waterfall sheets project their horizontal span and y.
 */
const waterPlanarUvs = (positions: readonly number[], normals: readonly number[]): number[] => {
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

/** Compiles a water primitive: POSITION, NORMAL, TEXCOORD_0, optional TEXCOORD_1 flow, and TANGENT, never COLOR_0. */
export const compileWaterPrimitive = (
  writer: GltfBinaryWriter,
  buf: GreedyMeshBuffers,
  material: number,
): GltfPrimitive => {
  const uvs = waterPlanarUvs(buf.positions, buf.normals);
  const uv1 = buf.uv1 && buf.uv1.length > 0 ? buf.uv1 : undefined;
  const depth = buf.depth && buf.depth.length > 0 ? buf.depth : undefined;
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
  );
};

/** The water material: dielectric (metallic 0, IOR 1.33), blended, ripple-normal mapped. */
const buildWaterMaterial = (
  normalTexture: number,
  water: AshfoxWaterSettings = DEFAULT_ASHFOX_SETTINGS.water,
): GltfMaterial => ({
  name: 'world_water',
  pbrMetallicRoughness: {
    baseColorFactor: [
      WATER_BASE_COLOR[0],
      WATER_BASE_COLOR[1],
      WATER_BASE_COLOR[2],
      Math.round(clamp01(0.99 - water.clarity * 0.3) * 1000) / 1000,
    ],
    metallicFactor: 0,
    roughnessFactor: WORLD_WATER_TUNING.roughness,
  },
  normalTexture: { index: normalTexture, scale: WORLD_WATER_TUNING.normalScale },
  alphaMode: 'BLEND',
  doubleSided: true,
  extensions: { KHR_materials_ior: { ior: WATER_IOR } },
  extras: {
    ashfoxWater: {
      flowSpeed: water.flowSpeed,
      clarity: water.clarity,
      waveHeight: water.waveHeight,
      refraction: water.refraction,
      foamStrength: water.foamStrength,
      causticsStrength: water.causticsStrength,
      godRayStrength: water.godRayStrength,
      underwaterClarity: water.underwaterClarity,
    },
  },
});

/** Glb document slots for the water material, appended after a document's own slots. */
interface WaterMaterialSlots {
  readonly material: GltfMaterial;
  readonly image: GltfImage;
  readonly texture: GltfTexture;
  readonly sampler: GltfSampler;
}

/** Writes the ripple map into `writer` and returns the slots referencing texture/sampler indices. */
export const buildWaterMaterialSlots = (
  writer: GltfBinaryWriter,
  textureIndex: number,
  samplerIndex: number,
  imageIndex: number,
  water: AshfoxWaterSettings = DEFAULT_ASHFOX_SETTINGS.water,
): WaterMaterialSlots => ({
  material: buildWaterMaterial(textureIndex, water),
  image: {
    bufferView: writer.addBufferView(waterRippleNormalPng()),
    mimeType: 'image/png',
    name: 'water_ripple_normal',
  },
  texture: { sampler: samplerIndex, source: imageIndex, name: 'water_ripple_normal' },
  // The ripple tiles every 8 m, so distant water minifies it heavily: trilinear mipmaps
  // (LINEAR_MIPMAP_LINEAR) keep the normal map from aliasing into shimmer.
  sampler: { magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 },
});
