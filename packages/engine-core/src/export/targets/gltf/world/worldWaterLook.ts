import { clamp01 } from '@ashfox/internal-contracts';
import { createLazyValue } from '../../../../lazy';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxWaterSettings } from '../../../../settings';
import { tangentNormalFromHeightGradient } from '../../../../textures/normalMap';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfImage, GltfMaterial, GltfPrimitive, GltfSampler, GltfTexture } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import type { GreedyMeshBuffers } from './worldBuffer';

/** Index of refraction of fresh and sea water (KHR_materials_ior). */
const WATER_IOR = 1.33;
/** One ripple tile per this many world metres on every water face. */
const WATER_UV_METRES = 8;
const RIPPLE_PX = 32;
/**
 * Linear base colour and coverage. Water carries no vertex colour or baked shade: engines derive
 * depth tint from their own depth buffer, and this factor is only the neutral fallback.
 */
const WATER_BASE_COLOR: [number, number, number, number] = [0.033, 0.171, 0.262, 0.78];

// Integer cycles per tile keep the ripple height field seamless under REPEAT wrapping.
const rippleHeight = (x: number, y: number): number => {
  const t = (2 * Math.PI) / RIPPLE_PX;
  return (
    Math.sin(t * (2 * x + y)) * 0.5 +
    Math.sin(t * (3 * y - x) + 1.3) * 0.3 +
    Math.sin(t * (5 * x + 4 * y) + 2.1) * 0.2
  );
};

/** Seamless 32px glTF tangent-space (+Y up) ripple normal map shared by every water material. */
const waterRippleNormalPng = createLazyValue<Uint8Array>(() => {
  const rgba = new Uint8Array(RIPPLE_PX * RIPPLE_PX * 4);
  for (let y = 0; y < RIPPLE_PX; y += 1) {
    for (let x = 0; x < RIPPLE_PX; x += 1) {
      const du = rippleHeight(x + 1, y) - rippleHeight(x - 1, y);
      const dv = rippleHeight(x, y + 1) - rippleHeight(x, y - 1);
      const [nx, ny, nz] = tangentNormalFromHeightGradient(du, dv, 0.6);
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
 * World-space planar UVs (metres / WATER_UV_METRES) projected along each face's dominant normal
 * axis: surfaces use (x, z), risers and fall sheets use the horizontal axis they span and y.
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
    const [u, v] = ay >= ax && ay >= az ? [x, z] : ax >= az ? [z, -y] : [x, -y];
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
    roughnessFactor: 0.08,
  },
  normalTexture: { index: normalTexture, scale: 0.35 },
  alphaMode: 'BLEND',
  doubleSided: true,
  extensions: { KHR_materials_ior: { ior: WATER_IOR } },
  extras: {
    ashfoxWater: {
      style: water.style,
      flowSpeed: water.flowSpeed,
      clarity: water.clarity,
      foamStrength: water.foamStrength,
      causticsStrength: water.causticsStrength,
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
