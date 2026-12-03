import * as THREE from 'three';

import {
  resolveStructureLayerMaterial,
  type MaterialPolicy,
  type StructureProduct,
  type TextureAsset,
} from '@ashfox/engine-core';

import { createStructureTextureMap } from './sceneMaterials';

type BakedMesh = StructureProduct['bakedMesh'];
type BakedBatch = BakedMesh['batches'][number];

const createSunShaftGradientTexture = (): THREE.DataTexture => {
  const [width, height] = [32, 32];
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const vFalloff = Math.pow(1 - y / (height - 1), 1.65);
    for (let x = 0; x < width; x += 1) {
      const uFalloff = Math.pow(Math.sin((Math.PI * (x + 0.5)) / width), 1.35);
      const alpha = Math.round(255 * vFalloff * uFalloff * 0.85);
      const off = (y * width + x) * 4;
      data[off] = 255;
      data[off + 1] = 255;
      data[off + 2] = 255;
      data[off + 3] = alpha;
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
};

/**
 * Twilight renders boost emission to read against the dusk sky. It is a lighting-scene view
 * option layered over the shared descriptor, not material data, so it never reaches export.
 */
const TWILIGHT_EMISSIVE_BOOST = 2.75;

const THREE_BLENDING: Readonly<Record<NonNullable<MaterialPolicy['blendMode']>, THREE.Blending>> = {
  additive: THREE.AdditiveBlending,
  blend: THREE.NormalBlending,
  premul: THREE.NormalBlending,
};

/** Projects the engine structure layer descriptor onto a Three.js material. */
const buildStructureLayerMaterial = (
  policy: MaterialPolicy,
  map: THREE.Texture | null,
  twilight: boolean,
  clipPlanes: THREE.Plane[] | null,
): THREE.Material => {
  const blended = policy.alphaMode === 'BLEND';
  const shared = {
    map,
    vertexColors: true,
    opacity: policy.opacity,
    transparent: blended,
    depthWrite: !blended,
    alphaTest: policy.alphaCutoff ?? 0,
    side: policy.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    blending: policy.blendMode ? THREE_BLENDING[policy.blendMode] : THREE.NormalBlending,
    premultipliedAlpha: policy.blendMode === 'premul',
    ...(clipPlanes ? { clippingPlanes: clipPlanes } : {}),
  };
  if (policy.unlit) return new THREE.MeshBasicMaterial(shared);
  const emissive = policy.emissiveFactor;
  return new THREE.MeshStandardMaterial({
    ...shared,
    roughness: policy.roughness,
    metalness: policy.metallic,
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
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(batch.colors, 3));
  geometry.setIndex(batch.indices as number[]);
  geometry.computeBoundingSphere();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData = { ashfoxLayer: batch.layer };
  mesh.castShadow = batch.layer === 'opaque' || batch.layer === 'cutout';
  mesh.receiveShadow = batch.layer !== 'sun_shaft';
  if (batch.layer === 'sun_shaft' || batch.layer === 'translucent') mesh.renderOrder = 2;
  disposables.push(() => geometry.dispose());
  return mesh;
};

const resolveBatchTex = (
  batch: BakedBatch,
  asset: TextureAsset,
  texCache: Map<string, THREE.Texture>,
): THREE.Texture => {
  const hit = texCache.get(batch.textureId);
  if (hit) return hit;
  if (batch.layer === 'sun_shaft') {
    const tex = createSunShaftGradientTexture();
    texCache.set(batch.textureId, tex);
    return tex;
  }
  const tex = createStructureTextureMap(asset);
  texCache.set(batch.textureId, tex);
  return tex;
};

/** Materializes layered structure baked batches and registers textures/materials for disposal. */
export const appendBakedBatches = (
  root: THREE.Group,
  bakedMesh: BakedMesh,
  twilight: boolean,
  clipPlanes: THREE.Plane[] | null,
  disposables: (() => void)[],
): void => {
  const texCache = new Map<string, THREE.Texture>();
  const matCache = new Map<string, THREE.Material>();
  for (const batch of bakedMesh.batches) {
    if (batch.positions.length === 0 || batch.indices.length === 0) continue;
    const asset = bakedMesh.textures[batch.textureId];
    if (!asset) throw new Error(`Structure batch texture "${batch.textureId}" is missing.`);
    const map = resolveBatchTex(batch, asset, texCache);
    const matKey = `${batch.layer}:${batch.textureId}:${twilight ? 1 : 0}`;
    const material =
      matCache.get(matKey) ??
      buildStructureLayerMaterial(
        resolveStructureLayerMaterial(batch.layer, asset),
        map,
        twilight,
        clipPlanes,
      );
    matCache.set(matKey, material);
    root.add(createBatchMesh(batch, material, disposables));
  }
  disposables.push(() => {
    for (const mat of matCache.values()) mat.dispose();
    for (const tex of texCache.values()) tex.dispose();
  });
};
