import * as THREE from 'three';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_VERTEX_GLSL,
} from '@ashfox/engine-core/exports/worldSdk';
import type { WorldWaterEnv } from './worldAtmo';

const WATER_DEFAULTS = DEFAULT_ASHFOX_SETTINGS.water;

interface MountedWorldWater {
  update(
    dt: number,
    env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
  ): void;
  dispose(): void;
}

const isWaterMesh = (obj: THREE.Object3D): obj is THREE.Mesh => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_water')) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m?.name === 'world_water');
};

const readWaterNum = (cfg: Record<string, unknown> | undefined, key: string, fallback: number) =>
  typeof cfg?.[key] === 'number' ? (cfg[key] as number) : fallback;

interface WaterInfo {
  readonly meshes: Set<THREE.Mesh>;
  rippleMap: THREE.Texture | null;
  hasDepth: boolean;
  exportedWater: Record<string, unknown> | undefined;
}

const visitWaterMesh = (mesh: THREE.Mesh, info: WaterInfo): void => {
  info.meshes.add(mesh);
  if (mesh.geometry?.getAttribute('_water_depth')) info.hasDepth = true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const m of mats) {
    const raw = (m?.userData as { ashfoxWater?: Record<string, unknown> } | undefined)?.ashfoxWater;
    if (!info.exportedWater && raw) info.exportedWater = raw;
    if (!info.rippleMap && (m as THREE.MeshStandardMaterial)?.normalMap) {
      info.rippleMap = (m as THREE.MeshStandardMaterial).normalMap;
    }
  }
};

const collectWaterInfo = (root?: THREE.Object3D): WaterInfo => {
  const info: WaterInfo = {
    meshes: new Set<THREE.Mesh>(),
    rippleMap: null,
    hasDepth: false,
    exportedWater: undefined,
  };
  root?.traverse((obj) => {
    if (isWaterMesh(obj)) visitWaterMesh(obj, info);
  });
  return info;
};

const buildWaterMaterial = (
  rippleMap: THREE.Texture | null,
  hasDepth: boolean,
  exported: Record<string, unknown> | undefined,
): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    vertexShader: WORLD_WATER_VERTEX_GLSL,
    fragmentShader: WORLD_WATER_FRAGMENT_GLSL,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uFlowSpeed: { value: readWaterNum(exported, 'flowSpeed', WATER_DEFAULTS.flowSpeed) },
      uClarity: { value: readWaterNum(exported, 'clarity', WATER_DEFAULTS.clarity) },
      uWaveHeight: { value: readWaterNum(exported, 'waveHeight', WATER_DEFAULTS.waveHeight) },
      uRefraction: { value: readWaterNum(exported, 'refraction', WATER_DEFAULTS.refraction) },
      uFoamStrength: { value: readWaterNum(exported, 'foamStrength', WATER_DEFAULTS.foamStrength) },
      uCausticsStrength: {
        value: readWaterNum(exported, 'causticsStrength', WATER_DEFAULTS.causticsStrength),
      },
      uGodRayStrength: {
        value: readWaterNum(exported, 'godRayStrength', WATER_DEFAULTS.godRayStrength),
      },
      uUnderwaterClarity: {
        value: readWaterNum(exported, 'underwaterClarity', WATER_DEFAULTS.underwaterClarity),
      },
      uHasRippleMap: { value: rippleMap ? 1 : 0 },
      uRippleMap: { value: rippleMap },
      uHasEnvMap: { value: 0 },
      uEnvMap: { value: null },
      uHasDepth: { value: hasDepth ? 1 : 0 },
      uSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },
      uSunColor: { value: new THREE.Color(1.0, 0.96, 0.88) },
      uSkyColor: { value: new THREE.Color('#5c93d4') },
      uHorizonColor: { value: new THREE.Color('#c6dff4') },
      uFogColor: { value: new THREE.Color('#cfe4f7') },
      uFogDensity: { value: 0.0012 },
    },
  });

const syncWaterUniformEnv = (
  u: Record<string, THREE.IUniform>,
  env?: Partial<WorldWaterEnv> & { readonly envMap?: THREE.Texture | null },
): void => {
  if (!env) return;
  if (env.sunDir) (u.uSunDir!.value as THREE.Vector3).copy(env.sunDir);
  if (env.sunColor) (u.uSunColor!.value as THREE.Color).copy(env.sunColor);
  if (env.skyColor) (u.uSkyColor!.value as THREE.Color).copy(env.skyColor);
  if (env.horizonColor) (u.uHorizonColor!.value as THREE.Color).copy(env.horizonColor);
  if (env.fogColor) (u.uFogColor!.value as THREE.Color).copy(env.fogColor);
  if (typeof env.fogDensity === 'number') u.uFogDensity!.value = env.fogDensity;
  if ('envMap' in env) {
    const eqEnv =
      env.envMap && env.envMap.mapping === THREE.EquirectangularReflectionMapping
        ? env.envMap
        : null;
    u.uEnvMap!.value = eqEnv;
    u.uHasEnvMap!.value = eqEnv ? 1 : 0;
  }
};

/**
 * Mounts the shared `@ashfox/engine-core` AAA WorldWaterShader onto every `*_water`
 * mesh under `root` with exported continuous water tuning and clean disposal.
 */
export const mountWorldWater = (root?: THREE.Object3D): MountedWorldWater => {
  const { meshes, rippleMap, hasDepth, exportedWater } = collectWaterInfo(root);
  let elapsed = 0;
  let disposed = false;
  const shaderMat = meshes.size > 0 ? buildWaterMaterial(rippleMap, hasDepth, exportedWater) : null;
  if (shaderMat) {
    for (const mesh of meshes) mesh.material = shaderMat;
  }
  return {
    update(dt, env) {
      if (disposed || !shaderMat || !(dt >= 0)) return;
      elapsed += dt;
      shaderMat.uniforms.uTime!.value = elapsed;
      syncWaterUniformEnv(shaderMat.uniforms, env);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      meshes.clear();
      shaderMat?.dispose();
    },
  };
};
