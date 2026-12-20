import { ASHFOX_SURFACE_CLASS_UNIFORMS, packTerrainSurfaceLayerUniforms } from './worldSurface';
import type { AshfoxTerrainSurfaceLayerMeta } from './worldSurface';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { validPomDepth, POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../spec/surface';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import { WETNESS_TUNING } from '../../spec/wetness';
import { threeAdapter, type ThreeProgramHook } from './adapter';
import type { AshfoxAerialMaterialState } from './helpers';

interface AtlasSettings {
  quality: LookQualityTier;
  waterTuning: WaterTuningSpec;
  sunElevation: { value: number };
  wetRoughnessFloor: { value: number };
  depth: number;
  surface: AtlasSurface | undefined;
}

export const worldWetRoughnessFloorRef = (
  world: THREE.Object3D | null | undefined,
): { value: number } | undefined =>
  (world?.userData as { __ashfoxWetRoughnessFloorRef?: { value: number } } | undefined)
    ?.__ashfoxWetRoughnessFloorRef;

interface PomBinding {
  readonly base: ThreeProgramHook;
  readonly tag: () => string;
  readonly atlas?: AtlasSettings;
}

const pomBindings = new WeakMap<THREE.Material, PomBinding>();

export function installPomMaterialHook(
  std: THREE.MeshStandardMaterial,
  tag: () => string,
  inject: (shader: THREE.WebGLProgramParametersWithUniforms) => void,
  atlas?: AtlasSettings,
): void {
  const hooks = threeAdapter().materialHooks;
  const base = pomBindings.get(std)?.base ?? hooks.read(std);
  pomBindings.set(std, { base, tag, atlas });
  hooks.install(std, {
    cacheKey: () => `${base.cacheKey?.call(std) ?? ''}|${tag()}`,
    compile: (shader, r) => {
      base.compile?.call(std, shader, r);
      inject(shader);
    },
  });
  std.needsUpdate = true;
}

// Aerial variants start from the authored hook and own their live atlas uniforms.
export function installVariantHooks(
  source: THREE.MeshStandardMaterial,
  clone: THREE.MeshStandardMaterial,
  inherited: ThreeProgramHook,
): void {
  const binding = pomBindings.get(source);
  const hooks = threeAdapter().materialHooks;
  if (!binding?.atlas) {
    hooks.install(clone, inherited);
    return;
  }
  hooks.install(clone, binding.base);
  bindAtlasPom(clone, binding.atlas);
}

export function hasAtlasBounds(mesh: THREE.Mesh): boolean {
  const attr = mesh.geometry.getAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase());
  return Boolean(
    attr?.normalized &&
    attr.itemSize === POM_BOUNDS_LAYOUT.components &&
    attr.array instanceof Uint16Array &&
    attr.count === mesh.geometry.getAttribute('position')?.count,
  );
}

export function unbindAtlasPom(mat: THREE.Material): void {
  atlasUses.get(mat)?.dispose();
  removeAtlasHook(mat);
}

function removeAtlasHook(mat: THREE.Material): void {
  const binding = pomBindings.get(mat);
  if (!binding?.atlas) return;
  threeAdapter().materialHooks.install(mat, binding.base);
  // Atmosphere reuses the retained base hooks when it clones this source after a tier change.
  const aerial: AshfoxAerialMaterialState = mat.userData;
  if (aerial.__ashfoxAerialBound) {
    aerial.__ashfoxBaseCompile = binding.base.compile;
    aerial.__ashfoxBaseKey = binding.base.cacheKey;
  }
  pomBindings.delete(mat);
  mat.needsUpdate = true;
}

function bindAtlasPom(
  mat: THREE.Material,
  options?: {
    quality?: LookQualityTier;
    waterTuning?: WaterTuningSpec;
    sunElevation?: { value: number };
    wetRoughnessFloor?: { value: number };
  },
): void {
  const std = mat as THREE.MeshStandardMaterial;
  const depth: unknown = std.userData.pomDepthM;
  const tier = options?.quality ?? 'balanced';
  const quality = LOOK_QUALITY_TIERS[tier];
  const surface = atlasSurface(mat);
  if (
    !std.isMeshStandardMaterial ||
    !validPomDepth(depth) ||
    !std.roughnessMap ||
    (!quality.pomSteps && !surface)
  ) {
    removeAtlasHook(mat);
    return;
  }
  const water = options?.waterTuning ?? WORLD_WATER_TUNING;
  const tag = `atlas|layers:${surface?.layers.length ?? 0}|pom:${quality.pomSteps}:${quality.pomShadowSteps}:${tier}:${water.pomMidTierMaxM}`;
  const previous = pomBindings.get(mat);
  const settings = {
    quality: tier,
    waterTuning: water,
    sunElevation: options?.sunElevation ?? previous?.atlas?.sunElevation ?? { value: 1 },
    wetRoughnessFloor: options?.wetRoughnessFloor ??
      previous?.atlas?.wetRoughnessFloor ?? { value: WETNESS_TUNING.wetRoughnessFloor },
    depth,
    surface,
  };
  if (previous?.atlas && previous.tag() === tag) {
    Object.assign(previous.atlas, settings);
    return;
  }
  installPomMaterialHook(
    std,
    () => tag,
    (shader) => patchAtlasShader(shader, settings),
    settings,
  );
}

function patchAtlasShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  settings: AtlasSettings,
) {
  const surface = settings.surface;
  if (surface)
    Object.assign(shader.uniforms, {
      uAshfoxRects: { value: surface.rects.map((r) => new THREE.Vector4(...r)) },
      uAshfoxSurfaceLayers: { value: packTerrainSurfaceLayerUniforms(surface.layers) },
      uAshfoxSurfaceClasses: { value: ASHFOX_SURFACE_CLASS_UNIFORMS },
      uAshfoxHasOrmhArr: { value: 1 },
      uAshfoxHasNormArr: { value: 1 },
    });
  Object.assign(shader.uniforms, {
    uAshfoxAtlasDepth: {
      get value() {
        return settings.depth;
      },
    },
    ...pomUniforms(settings),
  });
  Object.assign(
    shader,
    threeAdapter().shaders.patchAtlasPom(
      shader.vertexShader,
      shader.fragmentShader,
      settings.waterTuning,
      LOOK_QUALITY_TIERS[settings.quality],
      surface?.layers.length,
    ),
  );
}

interface AtlasUse {
  readonly material: THREE.Material;
  readonly world: THREE.Object3D;
  readonly retain: (part: THREE.Object3D) => void;
  readonly dispose: () => void;
  options: NonNullable<Parameters<typeof bindAtlasPom>[1]>;
}

const atlasUses = new WeakMap<THREE.Material, AtlasUse>();
const liveAtlases = new WeakMap<THREE.Object3D, Set<AtlasUse>>();

function trackAtlas(material: THREE.Material, world: THREE.Object3D): AtlasUse {
  const active = liveAtlases.get(world) ?? new Set<AtlasUse>();
  liveAtlases.set(world, active);
  const parts = new Set<THREE.Object3D>();
  function dispose() {
    for (const part of parts) part.removeEventListener('removed', removePart);
    parts.clear();
    material.removeEventListener('dispose', dispose);
    active.delete(use);
    atlasUses.delete(material);
  }
  function removePart(event: { target: THREE.Object3D }) {
    event.target.removeEventListener('removed', removePart);
    parts.delete(event.target);
    if (!parts.size) dispose();
  }
  function retain(part: THREE.Object3D) {
    if (parts.has(part)) return;
    parts.add(part);
    if (part !== world) part.addEventListener('removed', removePart);
  }
  const use = { material, world, options: {}, dispose, retain };
  active.add(use);
  atlasUses.set(material, use);
  material.addEventListener('dispose', dispose);
  return use;
}

export function bindWorldAtlas(
  material: THREE.Material,
  part: THREE.Object3D,
  world: THREE.Object3D | null,
  options: AtlasUse['options'] = {},
): void {
  const std = material as THREE.MeshStandardMaterial;
  const previous = atlasUses.get(material);
  if (!world || !std.isMeshStandardMaterial || !std.roughnessMap) {
    previous?.dispose();
    bindAtlasPom(material, options);
    return;
  }
  if (previous && previous.world !== world) previous.dispose();
  const use = atlasUses.get(material) ?? trackAtlas(material, world);
  use.retain(part);
  const wetRef = worldWetRoughnessFloorRef(world);
  use.options = {
    ...use.options,
    ...options,
    ...(wetRef && !options.wetRoughnessFloor ? { wetRoughnessFloor: wetRef } : {}),
  };
  bindAtlasPom(material, use.options);
}

// Mobile retains atlas eligibility even while the shader hook is disabled.
export function atlasMaterialKey(material: THREE.Material): string {
  const depth: unknown = material.userData.pomDepthM;
  return `${atlasUses.has(material) ? 1 : 0}:${validPomDepth(depth) ? depth : ''}`;
}

// Deduplication can reuse a cached material whose last chunk already left.
export function shareWorldAtlas(
  source: THREE.Material,
  target: THREE.Material,
  part: THREE.Object3D,
): void {
  const use = atlasUses.get(source);
  if (use) bindWorldAtlas(target, part, use.world, use.options);
}

export function updateAtlasQuality(world: THREE.Object3D, quality: LookQualityTier): void {
  liveAtlases.get(world)?.forEach((use) => {
    use.options.quality = quality;
    bindAtlasPom(use.material, use.options);
  });
}

const sharedPomProjScale = { value: 0 };

export function setSharedPomProjScale(projScalePx: number): void {
  sharedPomProjScale.value = projScalePx;
}

const DEFAULT_TERRAIN_POM_FADE_START_M = 16;
const DEFAULT_TERRAIN_POM_FADE_END_M = 32;

export function pomUniforms(settings: {
  waterTuning: WaterTuningSpec;
  sunElevation: { value: number };
  wetRoughnessFloor?: { value: number };
}) {
  return {
    uAshfoxSunElevation: {
      get value() {
        return settings.sunElevation.value;
      },
    },
    uAshfoxWetRoughnessFloor: {
      get value() {
        return settings.wetRoughnessFloor?.value ?? WETNESS_TUNING.wetRoughnessFloor;
      },
    },
    uAshfoxPomFadeStart: {
      get value() {
        const waterTuning: WaterTuningSpec = settings.waterTuning;
        return waterTuning.pomFadeStartM === WORLD_WATER_TUNING.pomFadeStartM
          ? DEFAULT_TERRAIN_POM_FADE_START_M
          : waterTuning.pomFadeStartM;
      },
    },
    uAshfoxPomFadeEnd: {
      get value() {
        const waterTuning: WaterTuningSpec = settings.waterTuning;
        return waterTuning.pomFadeEndM === WORLD_WATER_TUNING.pomFadeEndM
          ? DEFAULT_TERRAIN_POM_FADE_END_M
          : waterTuning.pomFadeEndM;
      },
    },
    uAshfoxPomProjScale: sharedPomProjScale,
  };
}

interface AtlasSurface {
  readonly layers: readonly AshfoxTerrainSurfaceLayerMeta[];
  readonly rects: readonly (readonly [number, number, number, number])[];
}
export function atlasSurface(mat: THREE.Material): AtlasSurface | undefined {
  const meta = mat.userData.ashfoxTerrainArray as AtlasSurface | undefined;
  return meta?.rects ? meta : undefined;
}
// Uniform source tiles stay the same size through the shelf pack. Index their
// centres by tile-sized bins so a sub-face never needs to scan the layer table.
function tileIndex(tiles: AtlasSurface['rects']) {
  const [, , w, h] = tiles[0]!;
  const bins = new Map<number, number[]>();
  const key = (x: number, y: number) => Math.floor(x / w) + 65536 * Math.floor(y / h);
  for (const [i, [x, y]] of tiles.entries()) {
    for (const k of new Set([key(x, y), key(x + w, y), key(x, y + h), key(x + w, y + h)])) {
      const list = bins.get(k) ?? [];
      list.push(i);
      bins.set(k, list);
    }
  }
  return (u: number, v: number) =>
    bins.get(key(u, v))?.find((i) => {
      const [x, y] = tiles[i]!;
      return u >= x && v >= y && u <= x + w && v <= y + h;
    }) ?? -1;
}

export function bindAtlasLayers(mesh: THREE.Mesh, surface: AtlasSurface) {
  const geometry = mesh.geometry;
  if (geometry.hasAttribute('ashfoxAtlasLayer')) return;
  const bounds = geometry.getAttribute(POM_BOUNDS_ATTRIBUTE.toLowerCase());
  const index = tileIndex(surface.rects);
  const layers = new Float32Array(bounds.count);
  for (let i = 0; i < bounds.count; i++) {
    layers[i] = index((bounds.getX(i) + bounds.getZ(i)) / 2, (bounds.getY(i) + bounds.getW(i)) / 2);
  }
  geometry.setAttribute('ashfoxAtlasLayer', new THREE.BufferAttribute(layers, 1));
}

export function terrainPhysicalMaterial(
  std: THREE.MeshStandardMaterial,
): THREE.MeshPhysicalMaterial {
  const physical = std as THREE.MeshPhysicalMaterial;
  if (physical.isMeshPhysicalMaterial) {
    physical.clearcoat = 0;
    return physical;
  }
  const next = new THREE.MeshPhysicalMaterial();
  const defines = next.defines;
  // Atlas metadata can hold runtime textures. Copy the standard fields without
  // serializing userData, then retain its runtime references.
  const source = Object.create(std, { userData: { value: {} } }) as THREE.MeshStandardMaterial;
  THREE.MeshStandardMaterial.prototype.copy.call(next, source);
  next.userData = { ...std.userData };
  next.defines = { ...std.defines, ...defines };
  const hooks = threeAdapter().materialHooks;
  hooks.install(next, hooks.read(std));
  return next;
}
