import * as THREE from 'three';

import { reviveTransportBytes } from '@ashfox/internal-contracts';
import {
  PBR_OCCLUSION_STRENGTH,
  decodePngBase64Rgba,
  rasterizeCanonicalTexture,
  resolveAssetTextureFilter,
  resolveStructureLayerMaterial,
  VFX_RUNTIME_BLEND,
  type MaterialPolicy,
  type StructureProduct,
  type TextureAsset,
  type TextureFilter,
} from '@ashfox/engine-core';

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

const THREE_FILTERS = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9987: THREE.LinearMipmapLinearFilter,
} as const;

const applyTextureFilter = (map: THREE.Texture, filter: TextureFilter): void => {
  map.magFilter = THREE_FILTERS[filter.magFilter];
  map.minFilter = THREE_FILTERS[filter.minFilter];
  map.generateMipmaps = filter.minFilter === 9984 || filter.minFilter === 9987;
};

const configureStructureMap = (map: THREE.Texture, texture: TextureAsset): void => {
  applyTextureFilter(map, resolveAssetTextureFilter(texture));
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.flipY = false;
  map.needsUpdate = true;
};

type PbrRasterMap = NonNullable<TextureAsset['pbr']>['metallicRoughness'];

const decodePbrMapSource = (
  texture: TextureAsset,
  source: NonNullable<PbrRasterMap> | string,
  label: string,
): { readonly width: number; readonly height: number; readonly rgba: Uint8Array } => {
  const decoded = typeof source === 'string' ? decodePngBase64Rgba(source) : source;
  if (!decoded)
    throw new Error(`Structure texture "${texture.name}" ${label} could not be decoded.`);
  return {
    width: decoded.width,
    height: decoded.height,
    rgba: reviveTransportBytes(decoded.rgba, decoded.width * decoded.height * 4),
  };
};

const createStructurePbrMap = (
  texture: TextureAsset,
  source: NonNullable<PbrRasterMap> | string,
  label: string,
): THREE.Texture => {
  const decoded = decodePbrMapSource(texture, source, label);
  const map = new THREE.DataTexture(decoded.rgba, decoded.width, decoded.height);
  map.colorSpace = THREE.NoColorSpace;
  configureStructureMap(map, texture);
  return map;
};

const createStructureTextureMap = (texture: TextureAsset): THREE.Texture => {
  const baseSource = texture.pbr?.baseColor ?? texture.pbr?.baseColorPngBase64;
  if (baseSource) {
    const decoded = decodePbrMapSource(texture, baseSource, 'baseColor map');
    const map = new THREE.DataTexture(decoded.rgba, decoded.width, decoded.height);
    map.colorSpace = texture.colorSpace === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    configureStructureMap(map, texture);
    return map;
  }
  const canvas = window.document.createElement('canvas');
  canvas.width = Math.max(1, texture.width);
  canvas.height = Math.max(1, texture.height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Structure texture canvas is unavailable.');
  if (texture.raster) {
    const raster = rasterizeCanonicalTexture(texture.width, texture.height, {
      background: texture.raster.background,
      backgroundAlpha: texture.raster.backgroundAlpha,
      canvasDetails: texture.raster.canvasDetails,
      alphaMasks: texture.raster.alphaMasks ?? [],
    });
    const image = context.createImageData(raster.width, raster.height);
    image.data.set(raster.rgba.copy());
    context.putImageData(image, 0, 0);
  } else {
    const fallback =
      typeof texture.metadata?.previewColor === 'string'
        ? texture.metadata.previewColor
        : '#8e98a3';
    context.fillStyle = fallback;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = texture.colorSpace === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  configureStructureMap(map, texture);
  return map;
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
