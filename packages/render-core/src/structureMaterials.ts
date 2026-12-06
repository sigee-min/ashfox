import * as THREE from 'three';

import {
  PBR_OCCLUSION_STRENGTH,
  resolveStructureLayerMaterial,
  VFX_RUNTIME_BLEND,
  type MaterialPolicy,
  type StructureProduct,
  type TextureAsset,
} from '@ashfox/engine-core';

import { createStructurePbrMap, createStructureTextureMap } from './sceneMaterials';
import { applyVertexColors } from './vertexColor';

type BakedMesh = StructureProduct['bakedMesh'];
type BakedBatch = BakedMesh['batches'][number];

/**
 * Twilight renders boost emission to read against the dusk sky. It is a lighting-scene view
 * option layered over the shared descriptor, not material data, so it never reaches export.
 */
const TWILIGHT_EMISSIVE_BOOST = 2.75;

/** Atlas maps of one batch texture: base color plus the PBR data maps the exporter ships. */
interface StructureBatchMaps {
  readonly map: THREE.Texture;
  /** Linear ORM: contact AO in R, roughness in G, metalness in B. */
  readonly orm: THREE.Texture | null;
  readonly normal: THREE.Texture | null;
}

/**
 * The same PBR projection the glTF material writes: an ORM texture replaces the scalar factors
 * (1/1) and doubles as the occlusion map at PBR_OCCLUSION_STRENGTH; normals scale by (s, -s).
 */
const structurePbrProps = (
  policy: MaterialPolicy,
  maps: StructureBatchMaps,
): THREE.MeshStandardMaterialParameters => ({
  roughness: maps.orm ? 1 : policy.roughness,
  metalness: maps.orm ? 1 : policy.metallic,
  ...(maps.orm
    ? {
        roughnessMap: maps.orm,
        metalnessMap: maps.orm,
        aoMap: maps.orm,
        aoMapIntensity: PBR_OCCLUSION_STRENGTH,
      }
    : {}),
  ...(maps.normal
    ? {
        normalMap: maps.normal,
        normalScale: new THREE.Vector2(policy.normalScale, -policy.normalScale),
      }
    : {}),
});

/** Projects the engine structure layer descriptor onto a Three.js material. */
const buildStructureLayerMaterial = (
  policy: MaterialPolicy,
  maps: StructureBatchMaps,
  twilight: boolean,
  clipPlanes: THREE.Plane[] | null,
): THREE.Material => {
  const { map } = maps;
  const blended = policy.alphaMode === 'BLEND';
  const shared = {
    map,
    vertexColors: true,
    opacity: policy.opacity,
    transparent: blended,
    depthWrite: !blended,
    alphaTest: policy.alphaCutoff ?? 0,
    side: policy.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    // Straight-alpha texels for every blend mode: the shared table, alpha applied once.
    blending: policy.blendMode
      ? THREE[VFX_RUNTIME_BLEND[policy.blendMode].three]
      : THREE.NormalBlending,
    ...(clipPlanes ? { clippingPlanes: clipPlanes } : {}),
  };
  if (policy.unlit) return new THREE.MeshBasicMaterial(shared);
  const emissive = policy.emissiveFactor;
  return new THREE.MeshStandardMaterial({
    ...shared,
    ...structurePbrProps(policy, maps),
    ...(emissive
      ? {
          emissive: new THREE.Color(emissive[0], emissive[1], emissive[2]),
          emissiveMap: map,
          emissiveIntensity: twilight ? TWILIGHT_EMISSIVE_BOOST : 1,
        }
      : {}),
  });
};

const createBatchMesh = (
  batch: BakedBatch,
  material: THREE.Material,
  disposables: (() => void)[],
): THREE.Mesh => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(batch.positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(batch.normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(batch.uvs, 2));
  applyVertexColors(geometry, batch.colors);
  geometry.setIndex(batch.indices as number[]);
  geometry.computeBoundingSphere();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData = { ashfoxLayer: batch.layer };
  mesh.castShadow = batch.layer === 'opaque' || batch.layer === 'cutout';
  mesh.receiveShadow = true;
  if (batch.layer === 'translucent') mesh.renderOrder = 2;
  disposables.push(() => geometry.dispose());
  return mesh;
};

const resolveBatchMaps = (
  batch: BakedBatch,
  asset: TextureAsset,
  texCache: Map<string, StructureBatchMaps>,
): StructureBatchMaps => {
  const hit = texCache.get(batch.textureId);
  if (hit) return hit;
  const mr = asset.pbr?.metallicRoughness ?? asset.pbr?.metallicRoughnessPngBase64;
  const normal = asset.pbr?.normal ?? asset.pbr?.normalPngBase64;
  const maps: StructureBatchMaps = {
    map: createStructureTextureMap(asset),
    orm: mr ? createStructurePbrMap(asset, mr, 'metallic-roughness map') : null,
    normal: normal ? createStructurePbrMap(asset, normal, 'normal map') : null,
  };
  texCache.set(batch.textureId, maps);
  return maps;
};

/** Materializes layered structure baked batches and registers textures/materials for disposal. */
export const appendBakedBatches = (
  root: THREE.Group,
  bakedMesh: BakedMesh,
  twilight: boolean,
  clipPlanes: THREE.Plane[] | null,
  disposables: (() => void)[],
): void => {
  const texCache = new Map<string, StructureBatchMaps>();
  const matCache = new Map<string, THREE.Material>();
  for (const batch of bakedMesh.batches) {
    if (batch.positions.length === 0 || batch.indices.length === 0) continue;
    const asset = bakedMesh.textures[batch.textureId];
    if (!asset) throw new Error(`Structure batch texture "${batch.textureId}" is missing.`);
    const maps = resolveBatchMaps(batch, asset, texCache);
    const matKey = `${batch.layer}:${batch.textureId}:${twilight ? 1 : 0}`;
    const material =
      matCache.get(matKey) ??
      buildStructureLayerMaterial(
        resolveStructureLayerMaterial(batch.layer, asset),
        maps,
        twilight,
        clipPlanes,
      );
    matCache.set(matKey, material);
    root.add(createBatchMesh(batch, material, disposables));
  }
  disposables.push(() => {
    for (const mat of matCache.values()) mat.dispose();
    for (const { map, orm, normal } of texCache.values()) {
      map.dispose();
      orm?.dispose();
      normal?.dispose();
    }
  });
};
