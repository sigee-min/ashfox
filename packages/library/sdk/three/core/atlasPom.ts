import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { validPomDepth, POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../spec/surface';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import { threeAdapter, type ThreeProgramHook } from './adapter';

const pomBaseHooks = new WeakMap<THREE.Material, ThreeProgramHook>();
const atlasPomTags = new WeakMap<THREE.Material, string>();
export function installPomMaterialHook(
  std: THREE.MeshStandardMaterial,
  tag: string,
  inject: (shader: THREE.WebGLProgramParametersWithUniforms) => void,
): void {
  const hooks = threeAdapter().materialHooks;
  const base = pomBaseHooks.get(std) ?? hooks.read(std);
  pomBaseHooks.set(std, base);
  const { compile: baseCompile, cacheKey: baseKey } = base;
  threeAdapter().materialHooks.install(std, {
    cacheKey: () => `${baseKey ? baseKey.call(std) : ''}|${tag}`,
  });
  threeAdapter().materialHooks.install(std, {
    compile: (shader, r) => {
      if (baseCompile) baseCompile.call(std, shader, r);
      inject(shader);
    },
  });
  std.needsUpdate = true;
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
  const base = pomBaseHooks.get(mat);
  if (!base || !atlasPomTags.delete(mat)) return;
  threeAdapter().materialHooks.install(mat, base);
  pomBaseHooks.delete(mat);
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
  const quality = LOOK_QUALITY_TIERS[options?.quality ?? 'balanced'];
  if (
    !std.isMeshStandardMaterial ||
    !validPomDepth(depth) ||
    !std.roughnessMap ||
    !quality.pomSteps
  ) {
    unbindAtlasPom(mat);
    return;
  }
  const tag = 'atlas|pom:' + quality.pomSteps + ':' + quality.pomShadowSteps;
  if (atlasPomTags.get(mat) === tag) return;
  atlasPomTags.set(mat, tag);
  const water = options?.waterTuning ?? WORLD_WATER_TUNING;
  installPomMaterialHook(std, tag, (shader) => {
    Object.assign(shader.uniforms, {
      uAshfoxAtlasDepth: { value: depth },
      uAshfoxSunElevation: options?.sunElevation ?? { value: 1 },
      uAshfoxPomFadeStart: { value: water.pomFadeStartM },
      uAshfoxPomFadeEnd: { value: water.pomFadeEndM },
    });
    Object.assign(
      shader,
      threeAdapter().shaders.patchAtlasPom(
        shader.vertexShader,
        shader.fragmentShader,
        water,
        quality,
      ),
    );
  });
}
