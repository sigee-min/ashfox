import * as THREE from 'three';
import {
  PBR_OCCLUSION_STRENGTH,
  resolveMaterialPolicy,
  VFX_RUNTIME_BLEND,
  type MaterialPolicy,
  type TextureAsset,
} from '@ashfox/engine-core';

interface MaterialResourceInput {
  readonly texture: TextureAsset;
  readonly map: THREE.Texture | null;
  readonly mrMap: THREE.Texture | null;
  readonly normalMap?: THREE.Texture | null;
}

const JAVA_LIGHT_LEVELS_PER_INTENSITY = 6;

const modelMaterialPolicy = (texture: TextureAsset): MaterialPolicy =>
  resolveMaterialPolicy(texture, {
    masked: false,
    doubleSided: texture.renderSides === 'double',
  });

const previewColor = (texture: TextureAsset): string => {
  const value = texture.metadata?.previewColor;
  return typeof value === 'string' ? value : '#8e98a3';
};

const materialFlags = (texture: TextureAsset, policy: MaterialPolicy) => {
  const blending = policy.blendMode
    ? THREE[VFX_RUNTIME_BLEND[policy.blendMode].three]
    : THREE.NormalBlending;
  const additive = blending === THREE.AdditiveBlending;
  const softAlpha = texture.raster?.alphaMode === 'soft';
  const binaryCutout = !additive && !softAlpha && texture.raster?.backgroundAlpha === 0;
  return {
    blending,
    unlit: policy.unlit,
    transparent: additive || softAlpha,
    depthWrite: !additive && !softAlpha,
    alphaTest: binaryCutout ? 0.5 : 0,
    side: policy.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  };
};

/** Materializes a Three.js standard or unlit material from the shared engine policy. */
export const buildStandardMaterial = (
  resource: MaterialResourceInput,
  lightEmission: number,
): THREE.Material => {
  const policy = modelMaterialPolicy(resource.texture);
  const flags = materialFlags(resource.texture, policy);
  const baseColor = resource.map ? '#ffffff' : previewColor(resource.texture);
  if (flags.unlit) {
    return new THREE.MeshBasicMaterial({
      color: baseColor,
      map: resource.map,
      transparent: true,
      blending: flags.blending,
      depthWrite: false,
      side: flags.side,
      toneMapped: false,
    });
  }
  const hasMrMap = resource.mrMap !== null;
  const emission = Math.max(
    policy.emissiveFactor ? 1 : 0,
    Math.min(15, Math.max(0, lightEmission)) / JAVA_LIGHT_LEVELS_PER_INTENSITY,
  );
  return new THREE.MeshStandardMaterial({
    color: baseColor,
    map: resource.map,
    alphaTest: flags.alphaTest,
    transparent: flags.transparent,
    blending: flags.blending,
    depthWrite: flags.depthWrite,
    side: flags.side,
    roughness: hasMrMap ? 1.0 : policy.roughness,
    metalness: hasMrMap ? 1.0 : policy.metallic,
    roughnessMap: resource.mrMap,
    metalnessMap: resource.mrMap,
    ...(resource.normalMap
      ? {
          normalMap: resource.normalMap,
          normalScale: new THREE.Vector2(policy.normalScale, -policy.normalScale),
        }
      : {}),
    aoMap: resource.mrMap,
    aoMapIntensity: hasMrMap ? PBR_OCCLUSION_STRENGTH : 0,
    envMapIntensity: 1.15,
    emissive: emission > 0 ? baseColor : '#000000',
    emissiveMap: emission > 0 ? resource.map : null,
    emissiveIntensity: emission,
  });
};
