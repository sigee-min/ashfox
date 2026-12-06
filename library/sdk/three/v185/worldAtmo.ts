import * as THREE from 'three';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import worldSkyVertRaw from './shaders/worldSky.vert.glsl';
import worldSkyFragRaw from './shaders/worldSky.frag.glsl';
import worldAerialRaw from './shaders/worldAerial.glsl';
import { parseGlslSections } from './glslSections';
import { buildSkyTuningHeader } from './shaderHeaders';
import {
  SDK_DEFAULT_ATMO_TUNING,
  type AshfoxAtmoTuningSpec,
  type AshfoxWaterTuningSpec,
} from './tuning';
import {
  computeWorldFogDensity,
  computeWorldSunParams,
  resolveWorldAtmoStage,
} from './worldAtmoMath';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldStateMeta,
  AshfoxWorldTimeStage,
} from './worldTypes';
import { syncWorldFloraSunDir } from './worldFlora';
import { createAshfoxCloudLutTexture } from './worldCloudLut';
import { bindWorldRootPom } from './worldWaterPom';

const AERIAL_SECTIONS = parseGlslSections(worldAerialRaw);
const AERIAL_VERT_PARS = AERIAL_SECTIONS.vert_pars!;
const AERIAL_VERT_BODY = AERIAL_SECTIONS.vert_body!;
const AERIAL_FRAG_PARS = AERIAL_SECTIONS.frag_pars!;
const AERIAL_LIGHTS_BODY = AERIAL_SECTIONS.lights_body!;
const AERIAL_FRAG_BODY = AERIAL_SECTIONS.frag_body!;
const SHADOW_EXCLUDE = /water|canopy|vfx|sky|flora|world_leaf_block|horizon|_lod2/i;
const ATMO_PMREM_CACHE = new WeakMap<THREE.WebGLRenderer, THREE.PMREMGenerator>();

function getCachedAtmoPmrem(renderer: THREE.WebGLRenderer): THREE.PMREMGenerator {
  let gen = ATMO_PMREM_CACHE.get(renderer);
  if (!gen) {
    gen = new THREE.PMREMGenerator(renderer);
    ATMO_PMREM_CACHE.set(renderer, gen);
  }
  return gen;
}

export interface AshfoxAtmoOptions {
  readonly fastSoftware?: boolean;
  readonly skyFragmentShader?: string;
  readonly tuning?: AshfoxAtmoTuningSpec;
  readonly waterTuning?: AshfoxWaterTuningSpec;
  readonly isSoftwareRenderer?: (renderer: THREE.WebGLRenderer) => boolean;
}

interface AshfoxAerialUniforms {
  readonly uAerialZenith: { value: THREE.Color };
  readonly uAerialHorizon: { value: THREE.Color };
  readonly uAerialFog: { value: THREE.Color };
  readonly uAerialSunDir: { value: THREE.Vector3 };
  readonly uAerialSunColor: { value: THREE.Color };
  readonly uAerialNear: { value: number };
  readonly uAerialMid: { value: number };
  readonly uAerialFar: { value: number };
  readonly uAerialRayleighGain: { value: number };
  readonly uAerialMieGain: { value: number };
  readonly uAerialFogDensity: { value: number };
  readonly uCameraSubterraneanFactor: { value: number };
}

function createAerialUniforms(tuning: AshfoxAtmoTuningSpec): AshfoxAerialUniforms {
  return {
    uAerialZenith: { value: new THREE.Color(tuning.fallbackSkyColor) },
    uAerialHorizon: { value: new THREE.Color(tuning.fallbackHorizonColor) },
    uAerialFog: { value: new THREE.Color(tuning.fallbackFogColor) },
    uAerialSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },
    uAerialSunColor: { value: new THREE.Color(1, 0.96, 0.88) },
    uAerialNear: { value: tuning.aerialNearMeters },
    uAerialMid: { value: tuning.aerialMidMeters },
    uAerialFar: { value: tuning.aerialFarMeters },
    uAerialRayleighGain: { value: tuning.aerialRayleighGain },
    uAerialMieGain: { value: tuning.aerialMieGain },
    uAerialFogDensity: { value: tuning.fallbackFogDensity },
    uCameraSubterraneanFactor: { value: 0 },
  };
}

function injectAerialShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  au: AshfoxAerialUniforms,
): void {
  Object.assign(shader.uniforms, au);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${AERIAL_VERT_PARS}`)
    .replace('#include <worldpos_vertex>', AERIAL_VERT_BODY);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${AERIAL_FRAG_PARS}`)
    .replace('#include <aomap_fragment>', AERIAL_LIGHTS_BODY)
    .replace('#include <fog_fragment>', AERIAL_FRAG_BODY);
}

function bindAerialWorldMaterial(
  mat: THREE.Material,
  csm: CSM | null,
  au: AshfoxAerialUniforms,
): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std || !std.isMeshStandardMaterial) return;
  if (std.name === 'world_water' || std.name === 'world_water_cascade') return;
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
    `${baseKey ? baseKey.call(std) : ''}|${csm ? 'csm' : ''}|${std.defines?.ASHFOX_HAS_SKY_ACCESS ? 'sky' : 'nosky'}|aerial`;
  std.onBeforeCompile = (shader, r) => {
    if (baseCompile && baseCompile !== csmCompile) baseCompile.call(std, shader, r);
    if (csmCompile) csmCompile.call(std, shader, r);
    injectAerialShader(shader, au);
  };
  ud.__ashfoxAerialBound = true;
  ud.__ashfoxCsm = csm;
  std.needsUpdate = true;
}

function resolveSkyAccessMaterials(
  mesh: THREE.Mesh,
  noSkyMats: Set<THREE.Material>,
  skyMatClones: Map<THREE.Material, THREE.Material>,
): THREE.Material[] {
  const hasSky = Boolean(mesh.geometry?.getAttribute('_sky_access'));
  const raw = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  let replaced = false;
  const out = raw.map((m) => {
    const std = m as THREE.MeshStandardMaterial;
    if (!m || !std.isMeshStandardMaterial) return m;
    const hadSky = Boolean(std.defines?.ASHFOX_HAS_SKY_ACCESS);
    if (hasSky && !hadSky && noSkyMats.has(m)) {
      let clone = skyMatClones.get(m);
      if (!clone) {
        clone = m.clone();
        (clone as THREE.MeshStandardMaterial).defines = { ...(clone as THREE.MeshStandardMaterial).defines, ASHFOX_HAS_SKY_ACCESS: 1 };
        skyMatClones.set(m, clone);
      }
      replaced = true;
      return clone;
    }
    if (hasSky && !hadSky) std.defines = { ...std.defines, ASHFOX_HAS_SKY_ACCESS: 1 };
    else if (!hasSky && hadSky) {
      const clone = m.clone();
      if ((clone as THREE.MeshStandardMaterial).defines) delete (clone as THREE.MeshStandardMaterial).defines!.ASHFOX_HAS_SKY_ACCESS;
      replaced = true;
      noSkyMats.add(clone);
      return clone;
    } else if (!hasSky) noSkyMats.add(m);
    return m;
  });
  if (replaced) mesh.material = Array.isArray(mesh.material) ? out : out[0]!;
  return out;
}

export function createAshfoxWorldAtmosphere(
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: AshfoxAtmoOptions,
): AshfoxWorldAtmosphere {
  const tuning = options?.tuning ?? SDK_DEFAULT_ATMO_TUNING;
  const fastSoftware = Boolean(options?.fastSoftware);
  const skyFragmentShader =
    options?.skyFragmentShader ?? `${buildSkyTuningHeader(tuning)}${worldSkyFragRaw}`;
  const cloudLutTex = createAshfoxCloudLutTexture();
  const skyMat = new THREE.ShaderMaterial({
    name: 'world_sky',
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color(tuning.fallbackSkyColor) },
      uHorizon: { value: new THREE.Color(tuning.fallbackHorizonColor) },
      uHaze: { value: new THREE.Color(tuning.fallbackFogColor) },
      uGround: { value: new THREE.Color(tuning.hemiGroundCoolHex) },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Color('#fff5e4') },
      uTime: { value: 0 },
      uCloudCover: { value: tuning.cloudCoverage },
      uCloudLut: { value: cloudLutTex },
    },
    vertexShader: worldSkyVertRaw,
    fragmentShader: skyFragmentShader,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(tuning.skyRadius, 48, 24), skyMat);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  const hemi = new THREE.HemisphereLight('#bcd6f5', tuning.hemiGroundCoolHex, tuning.hemiDayIntensity);
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  group.visible = false;
  scene.add(group);

  const aerial = createAerialUniforms(tuning);
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  let csm: CSM | null = null;
  let fallbackSun: THREE.DirectionalLight | null = null;
  let attached = false;
  let enabled = false;
  let fog: THREE.FogExp2 | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;
  let stateSaved = false;
  let savedEnv: THREE.Texture | null = null;
  let savedEnvIntensity = 1;
  let savedBg: THREE.Scene['background'] = null;
  let savedFog: THREE.Scene['fog'] = null;
  let worldRoot: THREE.Object3D | null = null;
  let worldSize = 256;
  let elapsed = 0;
  let sunIntensity = tuning.sunDayIntensity;

  const bakeEnvironment = (): void => {
    if (!renderer || fastSoftware) return;
    envRT?.dispose();
    envRT = null;
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), skyMat);
    envScene.add(envSky);
    const pmrem = getCachedAtmoPmrem(renderer);
    envRT = pmrem.fromScene(envScene, 0, 0.1, 100);
    envSky.geometry.dispose();
  };

  const prepareMeshes = (root: THREE.Object3D): void => {
    bindWorldRootPom(root, worldRoot ?? root, {
      waterTuning: options?.waterTuning,
      isSoftwareRenderer: options?.isSoftwareRenderer,
    });
    syncWorldFloraSunDir(root, sunDir);
    const bound = new Set<THREE.Material>();
    const skyMatClones = new Map<THREE.Material, THREE.Material>();
    const noSkyMats = new Set<THREE.Material>();
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = resolveSkyAccessMaterials(mesh, noSkyMats, skyMatClones);
      const names = `${mesh.parent?.name || ''} ${mesh.name} ${mats.map((m) => m?.name || '').join(' ')}`;
      const additive = mats.some((m) => m?.blending === THREE.AdditiveBlending);
      const translucent = mats.some((m) => m?.transparent && m.opacity < 0.95);
      const skip =
        Boolean((mesh.userData as { __ashfoxNoCastShadow?: boolean } | undefined)?.__ashfoxNoCastShadow) ||
        additive ||
        translucent ||
        SHADOW_EXCLUDE.test(names);
      mesh.castShadow = !skip;
      mesh.receiveShadow = !additive;
      for (const m of mats) {
        if (!m) continue;
        const std = m as THREE.MeshStandardMaterial;
        if ('envMapIntensity' in std) {
          std.envMapIntensity = /terrain|road/i.test(std.name)
            ? tuning.envMapIntensityTerrain
            : tuning.envMapIntensityDefault;
        }
        if (m.blending !== THREE.AdditiveBlending && !bound.has(m)) {
          bound.add(m);
          bindAerialWorldMaterial(m, csm, aerial);
        }
      }
    });
  };

  const ensureFallbackSun = (): void => {
    if (csm || fallbackSun) return;
    fallbackSun = new THREE.DirectionalLight(sunColor, sunIntensity);
    fallbackSun.name = 'ashfoxWorldSun';
    fallbackSun.position.copy(lightDir).multiplyScalar(280);
    group.add(fallbackSun, fallbackSun.target);
  };

  const ensureCsm = (camera?: THREE.Camera): void => {
    if (csm || !camera || fastSoftware || (renderer && !renderer.shadowMap.enabled)) {
      if (!csm) ensureFallbackSun();
      return;
    }
    if (fallbackSun) {
      fallbackSun.target.removeFromParent();
      fallbackSun.removeFromParent();
      fallbackSun = null;
    }
    const soft = Boolean(renderer && options?.isSoftwareRenderer?.(renderer));
    csm = new CSM({
      camera,
      parent: group,
      cascades: soft ? 1 : tuning.csmCascades,
      maxFar: tuning.csmMaxFar,
      mode: 'practical',
      shadowMapSize: soft ? Math.min(tuning.csmShadowMapSize, 512) : tuning.csmShadowMapSize,
      shadowBias: tuning.csmShadowBias,
      lightDirection: lightDir.clone().negate(),
      lightIntensity: sunIntensity,
      lightFar: tuning.csmLightFar,
      lightMargin: tuning.csmLightMargin,
    });
    csm.fade = true;
    for (const l of csm.lights) {
      l.shadow.normalBias = tuning.csmShadowNormalBias;
      l.shadow.radius = tuning.csmShadowRadius;
      l.color.copy(sunColor);
      l.intensity = sunIntensity;
    }
    if (worldRoot && attached) prepareMeshes(worldRoot);
  };

  const applyStage = (plain: AshfoxWorldTimeStage, weatherMult = 1): void => {
    const resolved = resolveWorldAtmoStage(
      { timeStages: [plain], defaultStage: plain.stage },
      plain.stage,
      tuning,
    );
    const sun = computeWorldSunParams(resolved, tuning);
    sunDir.set(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]).normalize();
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    sunColor.set(sun.sunHex);
    sunIntensity = sun.sunIntensity;
    const u = skyMat.uniforms;
    (u.uZenith!.value as THREE.Color).set(resolved.skyColor).multiplyScalar(0.94);
    (u.uHorizon!.value as THREE.Color).set(resolved.horizonColor);
    (u.uHaze!.value as THREE.Color).set(resolved.fogColor);
    (u.uGround!.value as THREE.Color).copy(u.uHaze!.value as THREE.Color).multiplyScalar(0.55);
    (u.uSunDir!.value as THREE.Vector3).copy(sunDir);
    (u.uSunColor!.value as THREE.Color).copy(sunColor).multiplyScalar(0.2 + 0.8 * sun.daylight);
    aerial.uAerialZenith.value.copy(u.uZenith!.value as THREE.Color);
    aerial.uAerialHorizon.value.copy(u.uHorizon!.value as THREE.Color);
    aerial.uAerialFog.value.copy(u.uHaze!.value as THREE.Color);
    aerial.uAerialSunDir.value.copy(sunDir);
    aerial.uAerialSunColor.value.copy(sunColor);
    hemi.color.copy(u.uZenith!.value as THREE.Color).lerp(new THREE.Color('#ffffff'), tuning.hemiSkyMixWhite);
    hemi.groundColor
      .set(tuning.hemiGroundCoolHex)
      .lerp((u.uHaze!.value as THREE.Color).clone().multiplyScalar(0.55), 0.45);
    hemi.intensity = sun.hemiIntensity;
    if (csm) {
      csm.lightDirection.copy(lightDir).negate();
      for (const l of csm.lights) {
        l.color.copy(sunColor);
        l.intensity = sunIntensity;
      }
    } else if (fallbackSun) {
      fallbackSun.color.copy(sunColor);
      fallbackSun.intensity = sunIntensity;
      fallbackSun.position.copy(lightDir).multiplyScalar(280);
    }
    const density = computeWorldFogDensity(worldSize, resolved.fogDensity, weatherMult);
    aerial.uAerialFogDensity.value = density;
    if (fog) {
      fog.color.copy(u.uHaze!.value as THREE.Color);
      fog.density = density;
    } else {
      fog = new THREE.FogExp2((u.uHaze!.value as THREE.Color).clone(), density);
    }
    if (attached && enabled && renderer) renderer.setClearColor(fog.color, 1);
    if (worldRoot) syncWorldFloraSunDir(worldRoot, sunDir);
  };

  const applyEnabled = (): void => {
    const on = attached && enabled;
    group.visible = on;
    if (on) {
      if (!stateSaved) {
        savedEnv = scene.environment;
        savedEnvIntensity = scene.environmentIntensity;
        savedBg = scene.background;
        savedFog = scene.fog;
        stateSaved = true;
      }
      if (envRT) {
        scene.environment = envRT.texture;
        scene.environmentIntensity = tuning.sceneEnvIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      if (renderer && fog) renderer.setClearColor(fog.color, 1);
    } else if (stateSaved) {
      scene.environment = savedEnv;
      scene.environmentIntensity = savedEnvIntensity;
      scene.background = savedBg;
      scene.fog = savedFog;
      stateSaved = false;
      savedEnv = null;
      savedBg = null;
      savedFog = null;
    }
  };

  return {
    attach(root, camera) {
      worldRoot = root;
      const meta = (
        root.userData as { worldMeta?: { size?: number; worldState?: AshfoxWorldStateMeta } } | undefined
      )?.worldMeta;
      worldSize = meta?.size || 256;
      fog = null;
      const stage = resolveWorldAtmoStage(meta?.worldState, undefined, tuning);
      applyStage({
        stage: stage.stage,
        sunElevationDeg: stage.sunElevationDeg,
        sunAzimuthDeg: stage.sunAzimuthDeg,
        skyColor: stage.skyColor,
        horizonColor: stage.horizonColor,
        fogColor: stage.fogColor,
        fogDensity: stage.fogDensity,
        ambientRgb: stage.ambientRgb,
      });
      if (camera) ensureCsm(camera);
      else ensureFallbackSun();
      bakeEnvironment();
      prepareMeshes(root);
      attached = true;
      if (enabled) applyEnabled();
    },
    prepareRoot(root) {
      if (attached) prepareMeshes(root);
    },
    detach() {
      enabled = false;
      applyEnabled();
      attached = false;
      worldRoot = null;
      fog = null;
      envRT?.dispose();
      envRT = null;
      csm?.remove();
      csm?.dispose();
      csm = null;
    },
    setEnabled(next) {
      enabled = Boolean(next);
      applyEnabled();
      return attached && enabled;
    },
    update(camera, delta = 0) {
      if (!attached || !enabled) return;
      elapsed += delta;
      (skyMat.uniforms.uTime as { value: number }).value = elapsed;
      if (camera) {
        sky.position.copy(camera.position);
        ensureCsm(camera);
        if (csm) {
          if (csm.camera !== camera) {
            csm.camera = camera;
            csm.updateFrustums();
          }
          csm.update();
        }
      }
    },
    setStage(plain, opts) {
      if (!attached || !plain) return;
      applyStage(plain, opts?.weatherMultiplier ?? 1);
      if (opts?.bake) {
        bakeEnvironment();
        if (enabled) applyEnabled();
      }
    },
    resetStage() {
      if (!attached) return false;
      const meta = (
        worldRoot?.userData as { worldMeta?: { worldState?: AshfoxWorldStateMeta } } | undefined
      )?.worldMeta;
      const stage = resolveWorldAtmoStage(meta?.worldState, undefined, tuning);
      applyStage(stage, 1);
      bakeEnvironment();
      if (enabled) applyEnabled();
      return true;
    },
    rebake() {
      if (!attached) return;
      bakeEnvironment();
      if (enabled) applyEnabled();
    },
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setSkyExposure(exposure) {
      if (renderer) renderer.toneMappingExposure = exposure;
    },
    setSubterraneanFactor(factor) {
      aerial.uCameraSubterraneanFactor.value = Math.max(0, Math.min(1, factor));
    },
    getWaterEnv: () => ({
      sunDir,
      sunColor,
      skyColor: skyMat.uniforms.uZenith!.value as THREE.Color,
      horizonColor: skyMat.uniforms.uHorizon!.value as THREE.Color,
      fogColor: fog?.color ?? (skyMat.uniforms.uHorizon!.value as THREE.Color),
      fogDensity: attached && enabled && fog ? fog.density : 0,
    }),
    getSunDirection: () => sunDir.clone(),
    getSunColor: () => sunColor.clone(),
    dispose() {
      this.detach();
      group.removeFromParent();
      sky.geometry.dispose();
      skyMat.dispose();
      cloudLutTex.dispose();
    },
  };
}
