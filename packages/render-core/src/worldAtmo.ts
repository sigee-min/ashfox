import * as THREE from 'three';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import {
  WORLD_AERIAL_FRAG_BODY,
  WORLD_AERIAL_FRAG_PARS,
  WORLD_AERIAL_VERT_BODY,
  WORLD_AERIAL_VERT_PARS,
  WORLD_ATMO_TUNING,
  WORLD_SKY_FRAGMENT_GLSL,
  WORLD_SKY_VERTEX_GLSL,
  computeWorldFogDensity,
  computeWorldSunParams,
  resolveWorldAtmoStage,
  type WorldAtmoStageInput,
  type WorldAtmoStateInput,
} from '@ashfox/engine-core/exports/worldSdk';
import { bindWorldRootPom } from './worldWaterPom';

const T = WORLD_ATMO_TUNING;
const SHADOW_EXCLUDE = /water|canopy|vfx|sky|flora/i;

export interface WorldWaterEnv {
  readonly sunDir: THREE.Vector3;
  readonly sunColor: THREE.Color;
  readonly skyColor: THREE.Color;
  readonly horizonColor: THREE.Color;
  readonly fogColor: THREE.Color;
  readonly fogDensity: number;
}

interface WorldAtmosphere {
  attach(root: THREE.Object3D, camera?: THREE.Camera): void;
  prepareRoot(root: THREE.Object3D): void;
  detach(): void;
  setEnabled(next: boolean): boolean;
  update(camera?: THREE.Camera, delta?: number): void;
  isAttached(): boolean;
  isActive(): boolean;
  setStage(plain: WorldAtmoStageInput, opts?: { readonly bake?: boolean }): boolean;
  resetStage(): boolean;
  rebake(): void;
  getWaterEnv(): WorldWaterEnv;
  dispose(): void;
}

interface AerialUniforms {
  uAerialZenith: { value: THREE.Color };
  uAerialHorizon: { value: THREE.Color };
  uAerialFog: { value: THREE.Color };
  uAerialSunDir: { value: THREE.Vector3 };
  uAerialSunColor: { value: THREE.Color };
  uAerialNear: { value: number };
  uAerialMid: { value: number };
  uAerialFar: { value: number };
  uAerialRayleighGain: { value: number };
  uAerialMieGain: { value: number };
}

interface AtmoState {
  readonly scene: THREE.Scene;
  readonly renderer?: THREE.WebGLRenderer;
  readonly skyMat: THREE.ShaderMaterial;
  readonly sky: THREE.Mesh;
  readonly hemi: THREE.HemisphereLight;
  readonly group: THREE.Group;
  readonly aerial: AerialUniforms;
  readonly sunDir: THREE.Vector3;
  readonly lightDir: THREE.Vector3;
  readonly sunColor: THREE.Color;
  csm: CSM | null;
  fallbackSun: THREE.DirectionalLight | null;
  attached: boolean;
  enabled: boolean;
  fog: THREE.FogExp2 | null;
  envRT: THREE.WebGLRenderTarget | null;
  stateSaved: boolean;
  savedEnv: THREE.Texture | null;
  savedEnvIntensity: number;
  savedBg: THREE.Scene['background'];
  savedFog: THREE.Scene['fog'];
  worldRoot: THREE.Object3D | null;
  worldSize: number;
  elapsed: number;
  sunIntensity: number;
}

const createAerialUniforms = (): AerialUniforms => ({
  uAerialZenith: { value: new THREE.Color(T.fallbackSkyColor) },
  uAerialHorizon: { value: new THREE.Color(T.fallbackHorizonColor) },
  uAerialFog: { value: new THREE.Color(T.fallbackFogColor) },
  uAerialSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },
  uAerialSunColor: { value: new THREE.Color(1, 0.96, 0.88) },
  uAerialNear: { value: T.aerialNearMeters },
  uAerialMid: { value: T.aerialMidMeters },
  uAerialFar: { value: T.aerialFarMeters },
  uAerialRayleighGain: { value: T.aerialRayleighGain },
  uAerialMieGain: { value: T.aerialMieGain },
});

const createSkyMaterial = (): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    name: 'world_sky',
    uniforms: {
      uZenith: { value: new THREE.Color(T.fallbackSkyColor) },
      uHorizon: { value: new THREE.Color(T.fallbackHorizonColor) },
      uHaze: { value: new THREE.Color(T.fallbackFogColor) },
      uGround: { value: new THREE.Color(T.hemiGroundCoolHex) },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Color('#fff5e4') },
      uTime: { value: 0 },
      uCloudCover: { value: T.cloudCoverage },
    },
    vertexShader: WORLD_SKY_VERTEX_GLSL,
    fragmentShader: WORLD_SKY_FRAGMENT_GLSL,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });

const injectAerialShader = (
  shader: THREE.WebGLProgramParametersWithUniforms,
  aerial: AerialUniforms,
): void => {
  Object.assign(shader.uniforms, aerial);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${WORLD_AERIAL_VERT_PARS}`)
    .replace('#include <worldpos_vertex>', WORLD_AERIAL_VERT_BODY);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${WORLD_AERIAL_FRAG_PARS}`)
    .replace('#include <fog_fragment>', WORLD_AERIAL_FRAG_BODY);
};

const runComposedCompile = (
  std: THREE.MeshStandardMaterial,
  shader: THREE.WebGLProgramParametersWithUniforms,
  r: THREE.WebGLRenderer,
  aerial: AerialUniforms,
  baseCompile: THREE.Material['onBeforeCompile'],
  csmCompile: THREE.Material['onBeforeCompile'] | undefined,
): void => {
  if (baseCompile && baseCompile !== csmCompile) baseCompile.call(std, shader, r);
  if (csmCompile) csmCompile.call(std, shader, r);
  injectAerialShader(shader, aerial);
};

const bindWorldMaterial = (mat: THREE.Material, csm: CSM | null, aerial: AerialUniforms): void => {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water') return;
  const ud = std.userData as Record<string, unknown>;
  if (!ud.__ashfoxBaseCompile) {
    ud.__ashfoxBaseCompile = std.onBeforeCompile;
    ud.__ashfoxBaseKey = std.customProgramCacheKey;
  }
  if (ud.__ashfoxAerialBound && ud.__ashfoxCsm === csm) return;
  const baseCompile = ud.__ashfoxBaseCompile as THREE.Material['onBeforeCompile'];
  const baseKey = ud.__ashfoxBaseKey as THREE.Material['customProgramCacheKey'];
  if (csm) csm.setupMaterial(std);
  const csmCompile = csm ? std.onBeforeCompile : undefined;
  std.customProgramCacheKey = () =>
    `${baseKey ? baseKey.call(std) : ''}|${csm ? 'csm' : ''}|aerial`;
  std.onBeforeCompile = (shader, r) =>
    runComposedCompile(std, shader, r, aerial, baseCompile, csmCompile);
  ud.__ashfoxAerialBound = true;
  ud.__ashfoxCsm = csm;
  std.needsUpdate = true;
};

const prepareMeshMaterials = (mesh: THREE.Mesh, csm: CSM | null, aerial: AerialUniforms): void => {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const names = `${mesh.name} ${mats.map((m) => m?.name || '').join(' ')}`;
  const additive = mats.some((m) => m?.blending === THREE.AdditiveBlending);
  const translucent = mats.some((m) => m?.transparent && m.opacity < 0.95);
  mesh.castShadow = !(additive || translucent || SHADOW_EXCLUDE.test(names));
  mesh.receiveShadow = !additive;
  for (const m of mats) {
    if (!m) continue;
    if ('envMapIntensity' in m) {
      (m as THREE.MeshStandardMaterial).envMapIntensity = /terrain|road/i.test(m.name)
        ? T.envMapIntensityTerrain
        : T.envMapIntensityDefault;
    }
    if (!additive) bindWorldMaterial(m, csm, aerial);
  }
};

const prepareWorldMeshes = (
  root: THREE.Object3D,
  csm: CSM | null,
  aerial: AerialUniforms,
  worldRoot: THREE.Object3D | null = root,
): void => {
  bindWorldRootPom(root, worldRoot);
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) prepareMeshMaterials(obj as THREE.Mesh, csm, aerial);
  });
};

const readWorldMeta = (root: THREE.Object3D | null) => {
  const meta = (
    root?.userData as { worldMeta?: { size?: number; worldState?: WorldAtmoStateInput } }
  )?.worldMeta;
  return { size: meta?.size || 256, worldState: meta?.worldState };
};

const bakeAtmoEnvironment = (st: AtmoState): void => {
  if (!st.renderer) return;
  st.envRT?.dispose();
  const envScene = new THREE.Scene();
  const envSky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), st.skyMat);
  envScene.add(envSky);
  const pmrem = new THREE.PMREMGenerator(st.renderer);
  st.envRT = pmrem.fromScene(envScene, 0, 0.1, 100);
  pmrem.dispose();
  envSky.geometry.dispose();
};

const ensureAtmoCsm = (st: AtmoState, camera?: THREE.Camera): void => {
  if (st.csm || !camera) return;
  if (st.fallbackSun) {
    st.fallbackSun.target.removeFromParent();
    st.fallbackSun.removeFromParent();
    st.fallbackSun = null;
  }
  const csm = new CSM({
    camera,
    parent: st.group,
    cascades: T.csmCascades,
    maxFar: T.csmMaxFar,
    mode: 'practical',
    shadowMapSize: T.csmShadowMapSize,
    shadowBias: T.csmShadowBias,
    lightDirection: st.lightDir.clone().negate(),
    lightIntensity: st.sunIntensity,
    lightFar: T.csmLightFar,
    lightMargin: T.csmLightMargin,
  });
  csm.fade = true;
  for (const l of csm.lights) {
    l.shadow.normalBias = T.csmShadowNormalBias;
    l.shadow.radius = T.csmShadowRadius;
    l.color.copy(st.sunColor);
    l.intensity = st.sunIntensity;
  }
  st.csm = csm;
  if (st.worldRoot) prepareWorldMeshes(st.worldRoot, st.csm, st.aerial);
};

const syncSunLights = (st: AtmoState): void => {
  if (st.csm) {
    st.csm.lightDirection.copy(st.lightDir).negate();
    for (const l of st.csm.lights) {
      l.color.copy(st.sunColor);
      l.intensity = st.sunIntensity;
    }
    return;
  }
  if (!st.fallbackSun) return;
  st.fallbackSun.color.copy(st.sunColor);
  st.fallbackSun.intensity = st.sunIntensity;
  st.fallbackSun.position.copy(st.lightDir).multiplyScalar(280);
};

const applyResolvedAtmoStage = (
  st: AtmoState,
  stage: ReturnType<typeof resolveWorldAtmoStage>,
): void => {
  const p = computeWorldSunParams(stage);
  st.sunDir.set(p.sunDir[0], p.sunDir[1], p.sunDir[2]);
  st.lightDir.set(p.lightDir[0], p.lightDir[1], p.lightDir[2]);
  st.sunColor.set(p.sunHex);
  st.sunIntensity = p.sunIntensity;
  const u = st.skyMat.uniforms;
  const zenith = (u.uZenith!.value as THREE.Color).set(stage.skyColor).multiplyScalar(0.94);
  const horizon = (u.uHorizon!.value as THREE.Color).set(stage.horizonColor);
  const haze = (u.uHaze!.value as THREE.Color).set(stage.fogColor);
  (u.uGround!.value as THREE.Color).copy(haze).multiplyScalar(0.55);
  (u.uSunDir!.value as THREE.Vector3).copy(st.sunDir);
  (u.uSunColor!.value as THREE.Color).copy(st.sunColor).multiplyScalar(0.2 + 0.8 * p.daylight);
  st.aerial.uAerialZenith.value.copy(zenith);
  st.aerial.uAerialHorizon.value.copy(horizon);
  st.aerial.uAerialFog.value.copy(haze);
  st.aerial.uAerialSunDir.value.copy(st.sunDir);
  st.aerial.uAerialSunColor.value.copy(st.sunColor);
  st.hemi.color.copy(zenith).lerp(new THREE.Color('#ffffff'), T.hemiSkyMixWhite);
  st.hemi.groundColor.set(T.hemiGroundCoolHex).lerp(haze.clone().multiplyScalar(0.55), 0.45);
  st.hemi.intensity = p.hemiIntensity;
  syncSunLights(st);
  const density = computeWorldFogDensity(st.worldSize, stage.fogDensity);
  if (st.fog) {
    st.fog.color.copy(haze);
    st.fog.density = density;
  } else {
    st.fog = new THREE.FogExp2(haze.clone(), density);
  }
  if (st.attached && st.enabled && st.renderer) st.renderer.setClearColor(st.fog.color, 1);
};

const saveSceneBaseline = (st: AtmoState): void => {
  if (st.stateSaved) return;
  st.savedEnv = st.scene.environment;
  st.savedEnvIntensity = st.scene.environmentIntensity;
  st.savedBg = st.scene.background;
  st.savedFog = st.scene.fog;
  st.stateSaved = true;
};

const restoreSceneBaseline = (st: AtmoState): void => {
  if (!st.stateSaved) return;
  st.scene.environment = st.savedEnv;
  st.scene.environmentIntensity = st.savedEnvIntensity;
  st.scene.background = st.savedBg;
  st.scene.fog = st.savedFog;
  st.stateSaved = false;
  st.savedEnv = st.savedBg = st.savedFog = null;
};

const syncAtmoEnabled = (st: AtmoState): void => {
  const on = st.attached && st.enabled;
  st.group.visible = on;
  if (!on) {
    restoreSceneBaseline(st);
    return;
  }
  saveSceneBaseline(st);
  if (st.envRT) {
    st.scene.environment = st.envRT.texture;
    st.scene.environmentIntensity = T.sceneEnvIntensity;
  }
  st.scene.background = null;
  st.scene.fog = st.fog;
  if (st.renderer && st.fog) st.renderer.setClearColor(st.fog.color, 1);
};

const attachAtmoRoot = (st: AtmoState, root: THREE.Object3D, camera?: THREE.Camera): void => {
  st.worldRoot = root;
  const meta = readWorldMeta(root);
  st.worldSize = meta.size;
  st.fog = null;
  applyResolvedAtmoStage(st, resolveWorldAtmoStage(meta.worldState));
  if (camera) ensureAtmoCsm(st, camera);
  else if (!st.csm && !st.fallbackSun) {
    st.fallbackSun = new THREE.DirectionalLight(st.sunColor, st.sunIntensity);
    st.fallbackSun.name = 'ashfoxWorldSun';
    st.fallbackSun.position.copy(st.lightDir).multiplyScalar(280);
    st.group.add(st.fallbackSun, st.fallbackSun.target);
  }
  bakeAtmoEnvironment(st);
  prepareWorldMeshes(root, st.csm, st.aerial);
  st.attached = true;
  if (st.enabled) syncAtmoEnabled(st);
};

const updateAtmoFrame = (st: AtmoState, camera?: THREE.Camera, delta = 0): void => {
  if (!st.attached || !st.enabled) return;
  st.elapsed += delta;
  (st.skyMat.uniforms.uTime as { value: number }).value = st.elapsed;
  if (!camera) return;
  st.sky.position.copy(camera.position);
  ensureAtmoCsm(st, camera);
  if (!st.csm) return;
  if (st.csm.camera !== camera) {
    st.csm.camera = camera;
    st.csm.updateFrustums();
  }
  st.csm.update();
};

const rebakeLiveEnv = (st: AtmoState): void => {
  const live = Boolean(st.envRT && st.scene.environment === st.envRT.texture);
  bakeAtmoEnvironment(st);
  if (live && st.envRT) st.scene.environment = st.envRT.texture;
};

const detachAtmoState = (st: AtmoState): void => {
  st.enabled = false;
  syncAtmoEnabled(st);
  st.attached = false;
  st.worldRoot = null;
  st.fog = null;
  st.envRT?.dispose();
  st.envRT = null;
  st.csm?.remove();
  st.csm?.dispose();
  st.csm = null;
};

const disposeAtmoState = (st: AtmoState): void => {
  detachAtmoState(st);
  st.group.removeFromParent();
  st.sky.geometry.dispose();
  st.skyMat.dispose();
};

const createAtmoState = (scene: THREE.Scene, renderer?: THREE.WebGLRenderer): AtmoState => {
  const skyMat = createSkyMaterial();
  const sky = new THREE.Mesh(new THREE.SphereGeometry(T.skyRadius, 48, 24), skyMat);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = -1000;
  const hemi = new THREE.HemisphereLight('#bcd6f5', T.hemiGroundCoolHex, T.hemiDayIntensity);
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  group.visible = false;
  scene.add(group);
  return {
    scene,
    renderer,
    skyMat,
    sky,
    hemi,
    group,
    aerial: createAerialUniforms(),
    sunDir: new THREE.Vector3(0, 1, 0),
    lightDir: new THREE.Vector3(0, 1, 0),
    sunColor: new THREE.Color('#fff5e4'),
    csm: null,
    fallbackSun: null,
    attached: false,
    enabled: false,
    fog: null,
    envRT: null,
    stateSaved: false,
    savedEnv: null,
    savedEnvIntensity: 1,
    savedBg: null,
    savedFog: null,
    worldRoot: null,
    worldSize: 256,
    elapsed: 0,
    sunIntensity: T.sunDayIntensity,
  };
};

const readWaterEnvFromAtmo = (st: AtmoState): WorldWaterEnv => ({
  sunDir: st.sunDir,
  sunColor: st.sunColor,
  skyColor: st.skyMat.uniforms.uZenith!.value as THREE.Color,
  horizonColor: st.skyMat.uniforms.uHorizon!.value as THREE.Color,
  fogColor: st.fog?.color ?? (st.skyMat.uniforms.uHorizon!.value as THREE.Color),
  fogDensity: st.attached && st.enabled && st.fog ? st.fog.density : 0,
});

const setAtmoStage = (
  st: AtmoState,
  plain: WorldAtmoStageInput,
  opts?: { readonly bake?: boolean },
): boolean => {
  if (!st.attached || !plain) return false;
  applyResolvedAtmoStage(st, resolveWorldAtmoStage({ timeStages: [plain] }, plain.stage));
  if (opts?.bake) rebakeLiveEnv(st);
  return true;
};

const resetAtmoStage = (st: AtmoState): boolean => {
  if (!st.attached) return false;
  applyResolvedAtmoStage(st, resolveWorldAtmoStage(readWorldMeta(st.worldRoot).worldState));
  rebakeLiveEnv(st);
  return true;
};

/**
 * Mounts the canonical `@ashfox/engine-core` Three.js world atmosphere: Rayleigh/Mie
 * sky dome, multi-layered sunlit cumulus clouds, CSM directional sun, cool skylight
 * GI bounce, PMREM sky reflections, and distance-layered aerial perspective.
 */
export const createWorldAtmosphere = (
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
): WorldAtmosphere => {
  const st = createAtmoState(scene, renderer);
  return {
    attach: (root, camera) => attachAtmoRoot(st, root, camera),
    prepareRoot: (root) => {
      if (st.attached) prepareWorldMeshes(root, st.csm, st.aerial, st.worldRoot ?? root);
    },
    detach: () => detachAtmoState(st),
    setEnabled: (next) => {
      st.enabled = Boolean(next);
      syncAtmoEnabled(st);
      return st.attached && st.enabled;
    },
    update: (camera, delta = 0) => updateAtmoFrame(st, camera, delta),
    isAttached: () => st.attached,
    isActive: () => st.attached && st.enabled,
    setStage: (plain, opts) => setAtmoStage(st, plain, opts),
    resetStage: () => resetAtmoStage(st),
    rebake: () => {
      if (!st.attached) return;
      bakeAtmoEnvironment(st);
      syncAtmoEnabled(st);
    },
    getWaterEnv: () => readWaterEnvFromAtmo(st),
    dispose: () => disposeAtmoState(st),
  };
};
