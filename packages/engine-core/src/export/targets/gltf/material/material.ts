import { isClosedLeaf } from '../../../../textures/surface/materials/shared';
import { FOLIAGE_CUTOFF } from '../../../../../../library/sdk/spec/foliage';
import { PBR_OCCLUSION_STRENGTH, type TextureAsset } from '../../../../model';
import { resolveMaterialPolicy, type MaterialPolicy } from '../../../../model/materialPolicy';
import type { GltfMaterial } from '../contract';
import type { UvTransform } from '../mesh/binary';

const buildUvExt = (uvTransform?: UvTransform) =>
  uvTransform
    ? {
        KHR_texture_transform: {
          offset: [uvTransform.offset[0], uvTransform.offset[1]] as [number, number],
          scale: [uvTransform.scale[0], uvTransform.scale[1]] as [number, number],
        },
      }
    : undefined;

const buildTexInfo = (
  index: number | undefined,
  ext: ReturnType<typeof buildUvExt>,
  scale?: number,
) =>
  index === undefined
    ? undefined
    : {
        index,
        ...(scale !== undefined && scale !== 1 ? { scale } : {}),
        ...(ext ? { extensions: ext } : {}),
      };

interface GltfMaterialTextureIndices {
  readonly base: number;
  readonly mr?: number;
  readonly normal?: number;
}

const buildMaterialExtras = (policy: MaterialPolicy): Record<string, unknown> | undefined => {
  if (policy.emissionOnly) return { ashfoxEmissionOnly: { gain: policy.emissionOnly } };
  if (!policy.blendMode && !policy.pomDepthM) return undefined;
  return {
    ...(policy.blendMode ? { ashfoxBlendMode: policy.blendMode } : {}),
    ...(policy.pomDepthM ? { pomDepthM: policy.pomDepthM } : {}),
  };
};

/** Serialize a shared {@link MaterialPolicy} as a glTF PBR material over encoded textures. */
export const buildGltfMaterial = (
  policy: MaterialPolicy,
  name: string,
  textures: GltfMaterialTextureIndices,
  uvTransform?: UvTransform,
): GltfMaterial => {
  if (policy.color)
    return {
      name,
      extras: { ashfoxPane: true },
      pbrMetallicRoughness: {
        baseColorFactor: [...policy.color, policy.opacity],
        metallicFactor: policy.metallic,
        roughnessFactor: policy.roughness,
      },
      ...(policy.alphaMode !== 'OPAQUE' ? { alphaMode: policy.alphaMode } : {}),
      ...(policy.doubleSided ? { doubleSided: true } : {}),
    };
  const ext = buildUvExt(uvTransform);
  const mrInfo = buildTexInfo(textures.mr, ext);
  const normalInfo = policy.unlit
    ? undefined
    : buildTexInfo(textures.normal, ext, policy.normalScale);
  const extras = buildMaterialExtras(policy);
  const texInfo = { index: textures.base, ...(ext ? { extensions: ext } : {}) };
  const emissive = policy.emissiveFactor;
  return {
    name,
    pbrMetallicRoughness: {
      baseColorTexture: texInfo,
      ...(mrInfo ? { metallicRoughnessTexture: mrInfo } : {}),
      metallicFactor: mrInfo ? 1 : policy.metallic,
      roughnessFactor: mrInfo ? 1 : policy.roughness,
      ...(policy.opacity !== 1 ? { baseColorFactor: [1, 1, 1, policy.opacity] } : {}),
    },
    ...(normalInfo ? { normalTexture: normalInfo } : {}),
    ...(mrInfo ? { occlusionTexture: { ...mrInfo, strength: PBR_OCCLUSION_STRENGTH } } : {}),
    ...(emissive
      ? {
          emissiveTexture: texInfo,
          emissiveFactor: [emissive[0], emissive[1], emissive[2]],
        }
      : {}),
    ...(policy.alphaMode !== 'OPAQUE' ? { alphaMode: policy.alphaMode } : {}),
    ...(policy.alphaCutoff !== undefined ? { alphaCutoff: policy.alphaCutoff } : {}),
    ...(policy.doubleSided ? { doubleSided: true } : {}),
    ...(policy.unlit ? { extensions: { KHR_materials_unlit: {} } } : {}),
    ...(extras ? { extras } : {}),
  };
};

/** Build a glTF PBR material payload with optional metallic-roughness and normal maps. */
export const createGltfMaterial = (
  texture: TextureAsset,
  texIndex: number,
  masked: boolean,
  doubleSided: boolean,
  isEmissive = texture.renderMode === 'emissive',
  uvTransform?: UvTransform,
  name = texture.name,
  mrTexIndex?: number,
  normalTexIndex?: number,
): GltfMaterial =>
  buildGltfMaterial(
    resolveMaterialPolicy(texture, {
      masked,
      doubleSided,
      emissive: isEmissive,
    }),
    name,
    { base: texIndex, mr: mrTexIndex, normal: normalTexIndex },
    uvTransform,
  );

/** Build an unlit glTF material payload for VFX elements and particle bursts. */
export const createUnlitMaterial = (
  name: string,
  imageIndex: number | undefined,
  blendMode: 'additive' | 'blend',
  doubleSided: boolean,
  baseColorFactor?: readonly [number, number, number, number],
): GltfMaterial => ({
  name,
  pbrMetallicRoughness: {
    ...(imageIndex !== undefined ? { baseColorTexture: { index: imageIndex } } : {}),
    ...(baseColorFactor
      ? {
          baseColorFactor: [
            baseColorFactor[0],
            baseColorFactor[1],
            baseColorFactor[2],
            baseColorFactor[3],
          ],
        }
      : {}),
    metallicFactor: 0,
    roughnessFactor: 1,
  },
  alphaMode: 'BLEND',
  ...(doubleSided ? { doubleSided: true } : {}),
  extensions: { KHR_materials_unlit: {} },
  extras: { ashfoxBlendMode: blendMode },
});

const foliageMotion = (swayAmplitude: number, swayFrequency: number) => ({
  windSway: true,
  swayAmplitude,
  swayFrequency,
});

// A coherent grazing reflection on a shared normal would light entire bands
// of shaded blades. Isolated open sprays keep a small surface reflection.
export const crownSpecular = (closed: boolean) => ({
  KHR_materials_specular: { specularFactor: closed ? 0 : 0.32 },
});

/**
 * Alpha-cutout voxel leaf material shared by streamed
 * chunks and standalone structures. Omits `normalTexture` so porous 1 m leaf blocks shade via
 * geometric normals, canopy occlusion and backlit transmission without tangent streams.
 */
export const buildTreeLeafBlockMaterial = (
  leafBaseTexIdx: number,
  mrTexIdx?: number,
  tiles?: TextureAsset['surfaceTiles'],
): GltfMaterial => ({
  name: 'world_leaf_block',
  extensions: crownSpecular(tiles?.some(({ surface }) => isClosedLeaf(surface)) ?? false),
  pbrMetallicRoughness: {
    baseColorTexture: { index: leafBaseTexIdx },
    ...(mrTexIdx !== undefined ? { metallicRoughnessTexture: { index: mrTexIdx } } : {}),
    metallicFactor: 0,
    roughnessFactor: mrTexIdx !== undefined ? 1 : 0.86,
  },
  alphaMode: 'MASK',
  alphaCutoff: FOLIAGE_CUTOFF,
  ...(mrTexIdx !== undefined
    ? {
        occlusionTexture: { index: mrTexIdx, strength: PBR_OCCLUSION_STRENGTH },
      }
    : {}),
  doubleSided: true,
  extras: {
    ashfoxRole: 'leaf_block',
    ashfoxFlora: foliageMotion(0.032, 1.05),
    ashfoxSss: {
      power: 2.2,
      ...(tiles?.[0]?.layer.translucency !== undefined
        ? { strength: tiles[0].layer.translucency }
        : {}),
    },
  },
});
