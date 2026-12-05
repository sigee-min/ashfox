import * as THREE from 'three';
import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_WATER_FRAGMENT_GLSL,
  WORLD_WATER_VERTEX_GLSL,
} from '../../../packages/engine-core/src/index.ts';

const WATER_DEFAULTS = DEFAULT_ASHFOX_SETTINGS.water;

const isWaterMesh = (obj) => {
  if (!obj.isMesh) return false;
  if (obj.name.endsWith('_water')) return true;
  const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
  return mats.some((m) => m?.name === 'world_water');
};

/**
 * Mounts the shared AAA WorldWaterShader onto every `*_water` mesh under `root`
 * with exported continuous water tuning and clean disposal.
 */
export const mountWorldWater = (root) => {
  const meshes = new Set();
  let rippleMap = null;
  let hasDepth = false;
  let exportedWater = null;
  if (root) {
    root.traverse((obj) => {
      if (!isWaterMesh(obj)) return;
      meshes.add(obj);
      if (obj.geometry?.getAttribute('_water_depth')) hasDepth = true;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!exportedWater && m?.userData?.ashfoxWater) exportedWater = m.userData.ashfoxWater;
        if (!rippleMap && m?.normalMap) rippleMap = m.normalMap;
      }
    });
  }

  let elapsed = 0;
  let disposed = false;

  const shaderMat =
    meshes.size > 0
      ? new THREE.ShaderMaterial({
          vertexShader: WORLD_WATER_VERTEX_GLSL,
          fragmentShader: WORLD_WATER_FRAGMENT_GLSL,
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
          uniforms: {
            uTime: { value: 0 },
            uFlowSpeed: {
              value:
                typeof exportedWater?.flowSpeed === 'number'
                  ? exportedWater.flowSpeed
                  : WATER_DEFAULTS.flowSpeed,
            },
            uClarity: {
              value:
                typeof exportedWater?.clarity === 'number'
                  ? exportedWater.clarity
                  : WATER_DEFAULTS.clarity,
            },
            uWaveHeight: {
              value:
                typeof exportedWater?.waveHeight === 'number'
                  ? exportedWater.waveHeight
                  : WATER_DEFAULTS.waveHeight,
            },
            uRefraction: {
              value:
                typeof exportedWater?.refraction === 'number'
                  ? exportedWater.refraction
                  : WATER_DEFAULTS.refraction,
            },
            uFoamStrength: {
              value:
                typeof exportedWater?.foamStrength === 'number'
                  ? exportedWater.foamStrength
                  : WATER_DEFAULTS.foamStrength,
            },
            uCausticsStrength: {
              value:
                typeof exportedWater?.causticsStrength === 'number'
                  ? exportedWater.causticsStrength
                  : WATER_DEFAULTS.causticsStrength,
            },
            uGodRayStrength: {
              value:
                typeof exportedWater?.godRayStrength === 'number'
                  ? exportedWater.godRayStrength
                  : WATER_DEFAULTS.godRayStrength,
            },
            uUnderwaterClarity: {
              value:
                typeof exportedWater?.underwaterClarity === 'number'
                  ? exportedWater.underwaterClarity
                  : WATER_DEFAULTS.underwaterClarity,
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
        })
      : null;

  if (shaderMat) {
    for (const mesh of meshes) mesh.material = shaderMat;
  }

  return {
    update: (dt, env) => {
      if (disposed || !shaderMat || !(dt >= 0)) return;
      elapsed += dt;
      const u = shaderMat.uniforms;
      u.uTime.value = elapsed;
      if (!env) return;
      if (env.sunDir) u.uSunDir.value.copy(env.sunDir);
      if (env.sunColor) u.uSunColor.value.copy(env.sunColor);
      if (env.skyColor) u.uSkyColor.value.copy(env.skyColor);
      if (env.horizonColor) u.uHorizonColor.value.copy(env.horizonColor);
      if (env.fogColor) u.uFogColor.value.copy(env.fogColor);
      if (typeof env.fogDensity === 'number') u.uFogDensity.value = env.fogDensity;
      if ('envMap' in env) {
        const eqEnv =
          env.envMap && env.envMap.mapping === THREE.EquirectangularReflectionMapping
            ? env.envMap
            : null;
        u.uEnvMap.value = eqEnv;
        u.uHasEnvMap.value = eqEnv ? 1 : 0;
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      meshes.clear();
      shaderMat?.dispose();
    },
  };
};
