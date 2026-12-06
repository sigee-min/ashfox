import * as THREE from 'three';

import { decodeBase64Bytes, reviveTransportBytes } from '@ashfox/internal-contracts';
import {
  PBR_OCCLUSION_STRENGTH,
  decodePngBase64Rgba,
  rasterizeCanonicalTexture,
  resolveAssetTextureFilter,
  resolveMaterialPolicy,
  VFX_RUNTIME_BLEND,
  type MaterialPolicy,
  type ProjectDocument,
  type TextureAsset,
  type TextureFilter,
} from '@ashfox/engine-core';

import { renderTextureRaster } from './renderTextureRaster';

export interface ProjectMaterialLibrary {
  resolve(textureId: string | null, lightEmission?: number): THREE.Material;
  ready: Promise<void>;
  dispose(): void;
}

/**
 * Java block light levels (0..15) map onto emissive intensity in the preview only; glTF targets
 * reject per-cube light emission, so this never describes a shipped material.
 */
const JAVA_LIGHT_LEVELS_PER_INTENSITY = 6;

const materialEmissionIntensity = (policy: MaterialPolicy, lightEmission = 0): number =>
  Math.max(
    policy.emissiveFactor ? 1 : 0,
    Math.min(15, Math.max(0, lightEmission)) / JAVA_LIGHT_LEVELS_PER_INTENSITY,
  );

const THREE_FILTERS = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9987: THREE.LinearMipmapLinearFilter,
} as const;

/** Applies the engine's shared texture filter authority (the same pair glTF samplers carry). */
const applyTextureFilter = (map: THREE.Texture, filter: TextureFilter): void => {
  map.magFilter = THREE_FILTERS[filter.magFilter];
  map.minFilter = THREE_FILTERS[filter.minFilter];
  map.generateMipmaps = filter.minFilter === 9984 || filter.minFilter === 9987;
};

/** Shared policy for a model texture, matching the exporter's model material defaults. */
const modelMaterialPolicy = (texture: TextureAsset): MaterialPolicy =>
  resolveMaterialPolicy(texture, {
    masked: false,
    doubleSided: texture.renderSides === 'double',
  });

const previewColor = (texture: TextureAsset): string => {
  const value = texture.metadata?.previewColor;
  return typeof value === 'string' ? value : '#8e98a3';
};

const configureTextureMap = (map: THREE.Texture, texture: TextureAsset): THREE.Texture => {
  applyTextureFilter(map, resolveAssetTextureFilter(texture));
  map.colorSpace = texture.colorSpace === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  map.needsUpdate = true;
  return map;
};

const createRasterTextureMap = (document: ProjectDocument, texture: TextureAsset): THREE.Texture =>
  configureTextureMap(new THREE.CanvasTexture(renderTextureRaster(document, texture)), texture);

const loadTextureFromBytes = (
  label: string,
  bytes: Uint8Array,
  contentType: string,
  configure: (map: THREE.Texture) => THREE.Texture,
): { map: THREE.Texture; ready: Promise<void> } => {
  const copy = new Uint8Array(bytes);
  const url = URL.createObjectURL(new Blob([copy.buffer], { type: contentType }));
  let map: THREE.Texture;
  const releaseUrl = (): void => {
    URL.revokeObjectURL(url);
    delete map.userData.ashfoxObjectUrl;
  };
  let resolveReady: (() => void) | null = null;
  let rejectReady: ((error: Error) => void) | null = null;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  map = new THREE.TextureLoader().load(
    url,
    () => {
      releaseUrl();
      resolveReady?.();
    },
    undefined,
    () => {
      releaseUrl();
      rejectReady?.(new Error(`Texture "${label}" could not be decoded.`));
    },
  );
  map.userData.ashfoxObjectUrl = url;
  return { map: configure(map), ready };
};

const configurePbrDataMap = (map: THREE.Texture, texture: TextureAsset): THREE.Texture => {
  applyTextureFilter(map, resolveAssetTextureFilter(texture));
  map.colorSpace = THREE.NoColorSpace;
  map.channel = 0;
  map.flipY = true;
  map.needsUpdate = true;
  return map;
};

interface TextureResource {
  texture: TextureAsset;
  map: THREE.Texture | null;
  mrMap: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
}

type PbrRasterMap = NonNullable<TextureAsset['pbr']>['metallicRoughness'];

const loadOptionalPbrMap = (
  label: string,
  raster: PbrRasterMap,
  base64: string | undefined,
  texture: TextureAsset,
  readiness: Promise<void>[],
): THREE.Texture | null => {
  if (raster) {
    const rgba = reviveTransportBytes(raster.rgba, raster.width * raster.height * 4);
    const map = new THREE.DataTexture(rgba, raster.width, raster.height);
    configurePbrDataMap(map, texture);
    return map;
  }
  if (!base64) return null;
  const loaded = loadTextureFromBytes(label, decodeBase64Bytes(base64), 'image/png', (m) =>
    configurePbrDataMap(m, texture),
  );
  readiness.push(loaded.ready);
  return loaded.map;
};

const collectTextureResources = (
  document: ProjectDocument,
  showTextures: boolean,
): { resources: Map<string, TextureResource>; readiness: Promise<void>[] } => {
  const readiness: Promise<void>[] = [];
  const resources = new Map<string, TextureResource>();
  for (const texture of showTextures ? Object.values(document.textures) : []) {
    let map: THREE.Texture | null = null;
    if (texture.raster) {
      map = createRasterTextureMap(document, texture);
    } else {
      readiness.push(Promise.reject(new Error(`Texture "${texture.name}" has no local bytes.`)));
    }
    const mrMap = loadOptionalPbrMap(
      `${texture.name}_mr`,
      texture.pbr?.metallicRoughness,
      texture.pbr?.metallicRoughnessPngBase64,
      texture,
      readiness,
    );
    const normalMap = loadOptionalPbrMap(
      `${texture.name}_normal`,
      texture.pbr?.normal,
      texture.pbr?.normalPngBase64,
      texture,
      readiness,
    );
    resources.set(texture.id, { texture, map, mrMap, normalMap });
  }
  return { resources, readiness };
};

const buildUnlitMaterial = (
  baseColor: string,
  map: THREE.Texture | null,
  blending: THREE.Blending,
  side: THREE.Side,
): THREE.MeshBasicMaterial =>
  new THREE.MeshBasicMaterial({
    color: baseColor,
    map,
    transparent: true,
    blending,
    depthWrite: false,
    side,
    toneMapped: false,
  });

/** Blend state from the shared VFX table; textures without a VFX blend mode blend normally. */
const materialFlags = (texture: TextureAsset, policy: MaterialPolicy) => {
  const blending = policy.blendMode
    ? THREE[VFX_RUNTIME_BLEND[policy.blendMode].three]
    : THREE.NormalBlending;
  const additive = blending === THREE.AdditiveBlending;
  const unlit = policy.unlit;
  const softAlpha = texture.raster?.alphaMode === 'soft';
  const binaryCutout = !additive && !softAlpha && texture.raster?.backgroundAlpha === 0;
  return {
    blending,
    unlit,
    transparent: additive || softAlpha,
    depthWrite: !additive && !softAlpha,
    alphaTest: binaryCutout ? 0.5 : 0,
    side: policy.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
  };
};

const normalMapMaterialProps = (
  normalMap: THREE.Texture | null | undefined,
  normalScaleVal: number,
): Partial<THREE.MeshStandardMaterialParameters> =>
  normalMap ? { normalMap, normalScale: new THREE.Vector2(normalScaleVal, -normalScaleVal) } : {};

const standardPbrOptions = (
  resource: TextureResource,
  policy: MaterialPolicy,
  baseColor: string,
  emission: number,
): THREE.MeshStandardMaterialParameters => {
  const hasMrMap = resource.mrMap !== null;
  return {
    roughness: hasMrMap ? 1.0 : policy.roughness,
    metalness: hasMrMap ? 1.0 : policy.metallic,
    roughnessMap: resource.mrMap,
    metalnessMap: resource.mrMap,
    ...normalMapMaterialProps(resource.normalMap, policy.normalScale),
    aoMap: resource.mrMap,
    aoMapIntensity: hasMrMap ? PBR_OCCLUSION_STRENGTH : 0,
    envMapIntensity: 1.15,
    emissive: emission > 0 ? baseColor : '#000000',
    emissiveMap: emission > 0 ? resource.map : null,
    emissiveIntensity: emission,
  };
};

export const buildStandardMaterial = (
  resource: TextureResource,
  emission: number,
): THREE.Material => {
  const policy = modelMaterialPolicy(resource.texture);
  const flags = materialFlags(resource.texture, policy);
  const baseColor = resource.map ? '#ffffff' : previewColor(resource.texture);
  if (flags.unlit) {
    return buildUnlitMaterial(baseColor, resource.map, flags.blending, flags.side);
  }
  return new THREE.MeshStandardMaterial({
    color: baseColor,
    map: resource.map,
    alphaTest: flags.alphaTest,
    transparent: flags.transparent,
    blending: flags.blending,
    depthWrite: flags.depthWrite,
    side: flags.side,
    ...standardPbrOptions(resource, policy, baseColor, emission),
  });
};

const disposeTextureMap = (map: THREE.Texture | null | undefined): void => {
  if (!map) return;
  const url = map.userData.ashfoxObjectUrl;
  if (typeof url === 'string') URL.revokeObjectURL(url);
  map.dispose();
};

const disposeProjectResources = (
  materials: Map<string, THREE.Material>,
  fallback: THREE.Material,
  resources: Map<string, TextureResource>,
): void => {
  for (const material of materials.values()) material.dispose();
  fallback.dispose();
  for (const { map, mrMap, normalMap } of resources.values()) {
    disposeTextureMap(map);
    disposeTextureMap(mrMap);
    disposeTextureMap(normalMap);
  }
};

export const createProjectMaterials = (
  document: ProjectDocument,
  untexturedColor = '#808892',
  showTextures = true,
): ProjectMaterialLibrary => {
  const { resources, readiness } = collectTextureResources(document, showTextures);
  const materials = new Map<string, THREE.Material>();
  const fallback = new THREE.MeshStandardMaterial({ color: untexturedColor, roughness: 0.9 });

  const resolve = (textureId: string | null, lightEmission = 0): THREE.Material => {
    const resource = textureId === null ? undefined : resources.get(textureId);
    if (!resource) return fallback;
    const emission = materialEmissionIntensity(
      modelMaterialPolicy(resource.texture),
      lightEmission,
    );
    const key = `${textureId}:${emission}`;
    const existing = materials.get(key);
    if (existing) return existing;
    const material = buildStandardMaterial(resource, emission);
    materials.set(key, material);
    return material;
  };

  return {
    resolve,
    ready: Promise.all(readiness).then(() => undefined),
    dispose: () => disposeProjectResources(materials, fallback, resources),
  };
};

const disposeMaterialSlot = (
  material: THREE.Material,
  key: 'map' | 'roughnessMap' | 'metalnessMap' | 'normalMap' | 'aoMap',
): void => {
  if (!(key in material)) return;
  const candidate = Reflect.get(material, key);
  if (candidate instanceof THREE.Texture) disposeTextureMap(candidate);
};

export const disposeMaterial = (material: THREE.Material): void => {
  for (const key of ['map', 'roughnessMap', 'metalnessMap', 'normalMap', 'aoMap'] as const) {
    disposeMaterialSlot(material, key);
  }
  material.dispose();
};

/** Applies the structure atlas sampling (shared filter, repeat wrap, glTF UV origin). */
const configureStructureMap = (map: THREE.Texture, texture: TextureAsset): void => {
  applyTextureFilter(map, resolveAssetTextureFilter(texture));
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.flipY = false;
  map.needsUpdate = true;
};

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

/**
 * Resolves one structure atlas PBR data map (binary raster or legacy PNG base64) into a linear
 * texture sampled like the atlas, so the preview reads the same maps the exporter ships for the batch.
 */
export const createStructurePbrMap = (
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

/** Materializes a repeatable nearest-filtered texture for StructureBakedMesh batches. */
export const createStructureTextureMap = (texture: TextureAsset): THREE.Texture => {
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
    context.fillStyle = previewColor(texture);
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = texture.colorSpace === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  configureStructureMap(map, texture);
  return map;
};
