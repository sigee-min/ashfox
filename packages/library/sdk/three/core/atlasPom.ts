import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { validPomDepth, POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../spec/surface';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import { threeAdapter, type ThreeProgramHook } from './adapter';

interface AtlasSettings {
  quality: LookQualityTier;
  waterTuning: WaterTuningSpec;
  sunElevation: { value: number };
  depth: number;
}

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
  const binding = pomBindings.get(mat);
  if (!binding?.atlas) return;
  threeAdapter().materialHooks.install(mat, binding.base);
  pomBindings.delete(mat);
  mat.needsUpdate = true;
}

export function bindAtlasPom(
  mat: THREE.Material,
  options?: {
    quality?: LookQualityTier;
    waterTuning?: WaterTuningSpec;
    sunElevation?: { value: number };
  },
): void {
  const std = mat as THREE.MeshStandardMaterial;
  const depth: unknown = std.userData.pomDepthM;
  const tier = options?.quality ?? 'balanced';
  const quality = LOOK_QUALITY_TIERS[tier];
  if (
    !std.isMeshStandardMaterial ||
    !validPomDepth(depth) ||
    !std.roughnessMap ||
    !quality.pomSteps
  ) {
    unbindAtlasPom(mat);
    return;
  }
  const water = options?.waterTuning ?? WORLD_WATER_TUNING;
  const tag = `atlas|pom:${quality.pomSteps}:${quality.pomShadowSteps}:${tier}:${water.pomMidTierMaxM}`;
  const previous = pomBindings.get(mat);
  const settings = {
    quality: tier,
    waterTuning: water,
    sunElevation: options?.sunElevation ?? previous?.atlas?.sunElevation ?? { value: 1 },
    depth,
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
  Object.assign(shader.uniforms, {
    uAshfoxAtlasDepth: {
      get value() {
        return settings.depth;
      },
    },
    uAshfoxSunElevation: {
      get value() {
        return settings.sunElevation.value;
      },
    },
    uAshfoxPomFadeStart: {
      get value() {
        return settings.waterTuning.pomFadeStartM;
      },
    },
    uAshfoxPomFadeEnd: {
      get value() {
        return settings.waterTuning.pomFadeEndM;
      },
    },
  });
  Object.assign(
    shader,
    threeAdapter().shaders.patchAtlasPom(
      shader.vertexShader,
      shader.fragmentShader,
      settings.waterTuning,
      LOOK_QUALITY_TIERS[settings.quality],
    ),
  );
}
