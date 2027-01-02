import * as THREE from 'three';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { STOCK_QUALITY, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { type WaterTuningSpec } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_TUNING,
  WetnessController,
  type WetnessTuningSpec,
} from '../../spec/wetness';
import { threeAdapter, type ThreeCsm } from './adapter';
import { getWorldLighting, worldCameraCompensation } from './worldLights';
import {
  getWorldSunVisibilityPass,
  registerWorldSunVisibilityPass,
  SunVisibilityPass,
} from './sunVisibility/index';
import { createSunVisUniforms, syncSunVisUniformValues } from './sunVisibility/uniforms';
import { WorldCascades } from './worldCascades';
import { resolveCameraWorldPosition } from './worldFrame';
import {
  blendRainMistInto,
  cameraScale,
  clamp01,
  computeCsmSplits,
  computeWorldStageParams,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import { roomSchedule } from './worldInteriorLighting';
import {
  type AshfoxWetnessUniforms,
  type AshfoxWorldAtmosphere,
  type AshfoxWorldWaterEnv,
  type AshfoxWorldTimeStage,
} from './worldTypes';
import { syncWorldFloraSunDir } from './worldFlora';
import { createWaterMedium } from './worldUnderwater';
import { createWorldMaterialStore } from './worldAtmoMaterials';
import { createShoreUniforms } from './regionalShore';
import { bindWorldRootPom } from './worldWaterPom';
import { findEntityWetExposureOwner } from './worldWetExposure';
import { collectRootMeshes } from './helpers';
import { createCloudVolumeUniforms } from './cloudVolume';
import { SKY_RADIANCE_UNIT, createSkyDome } from './worldSkyCloud';
import { createLampHazeUniforms } from './lampHaze';
import {
  copySkyInputs,
  uVal,
  SKY_GROUND_SCALE,
  normalizeByLuma,
  updateStageHemiAndSun,
  type WorldAtmoMeta,
  resolveStageLook,
  type SkyBounce,
} from './worldAtmoStage';
import {
  type AshfoxAerialUniforms,
  createAerialUniforms,
  createSkyFrame,
  applySkyFrameUniforms,
  syncSkyPrecomputed,
  syncAerialMeta,
  createSkyUniforms,
} from './worldAtmoUniforms';
import {
  anchorSkyPrograms,
  studioSkyKeys,
  createWorldSkyLut,
  createAtmosphereLighting,
} from './worldSkyBake';
import { CanopyVisibilityOwner, bindCanopyMesh } from './worldCanopy';
import { acquireHostState, restoreHostState } from './worldAtmoHost';

// Keep the synchronous atmosphere API for captures. During regional entry the owner waits
// for the final selected stage after attach, before it publishes the world.
const initialSkyReads = new WeakMap<THREE.Object3D, (signal: AbortSignal) => Promise<void>>();

async function prepareWorldSky(root: THREE.Object3D, mount: () => void, signal: AbortSignal) {
  initialSkyReads.set(root, async () => {
    throw new Error('Missing atmosphere preparation');
  });
  try {
    mount();
    await initialSkyReads.get(root)!(signal);
  } finally {
    initialSkyReads.delete(root);
  }
}

const setSrgbBytes = (c: THREE.Color, rgb: readonly [number, number, number]): THREE.Color =>
  c.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);

const CSM_LIGHT_FAR = 900;
const CSM_LIGHT_MARGIN = 120;
const CSM_SHADOW_BIAS = -0.00035;
const CSM_SHADOW_NORMAL_BIAS = 0.045;
const CSM_SHADOW_RADIUS = 2.0;
function updateWaterLight(
  water: Pick<AshfoxWorldWaterEnv, 'skyColor' | 'horizonColor' | 'skyIrradiance' | 'sunColor'>,
  sky: ReturnType<typeof createSkyUniforms>,
  sun: THREE.Color,
  roomSky: THREE.Color,
  p: ReturnType<typeof computeWorldStageParams>,
): void {
  water.skyColor.copy(sky.uZenith.value);
  water.horizonColor.copy(sky.uHorizon.value);
  // The scatter pass takes Lambertian radiance for unit albedo.
  water.skyIrradiance.copy(roomSky).multiplyScalar(1 / Math.PI);
  water.sunColor.copy(sun).multiplyScalar(p.sun.sunIntensity / Math.PI);
}

function syncWetnessUniforms(wu: AshfoxWetnessUniforms, ctrl: WetnessController): void {
  const st = ctrl.getState();
  wu.uAshfoxSnowIntensity.value = ctrl.getSnowIntensity();
  wu.uAshfoxRainIntensity.value = st.rainIntensity;
  wu.uAshfoxSurfaceWetness.value = st.surfaceWetness;
  wu.uAshfoxPuddleCoverage.value = st.puddleCoverage;
  wu.uAshfoxRippleTime.value = ctrl.getRippleTime();
  wu.uAshfoxWetRipple.value.y = ctrl.getRippleRate();
}

/** Independent stills use the same shadow bounds as a newly constructed CSM. */
function setStillCamera(csm: ThreeCsm, camera: THREE.Camera, lastProjection: THREE.Matrix4): void {
  const projectionChanged = !lastProjection.equals(camera.projectionMatrix);
  csm.camera = camera;
  if (!projectionChanged) return;
  csm.updateFrustums();
  // Three's CSM constructs its frusta before fade is enabled. Match that initial capture
  // footprint. Updating the bound shaders without fade would rewrite their defines and program keys.
  const { fade } = csm;
  csm.fade = false;
  (csm as ThreeCsm & { _updateShadowBounds(): void })._updateShadowBounds();
  csm.fade = fade;
  lastProjection.copy(camera.projectionMatrix);
}

const createWetTuningUniforms = (wTune: WetnessTuningSpec) => ({
  uAshfoxWetTuning: uVal(
    new THREE.Vector4(
      wTune.porosityDarkening,
      wTune.roughnessDrop,
      wTune.wetRoughnessFloor,
      wTune.normalFlatten,
    ),
  ),
  uAshfoxWetRipple: uVal(
    new THREE.Vector4(
      wTune.rippleFrequency,
      wTune.rippleSpeed,
      wTune.verticalSheenGain,
      wTune.skyExposureDryCutoff,
    ),
  ),
});

const buildCloudInput = (
  skyU: ReturnType<typeof createSkyUniforms>,
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  camPos: THREE.Vector3,
) => ({
  altitudeM: skyU.uCloudAltitude.value,
  // At night the same light is the moon, which the deck leaves alone.
  coverage: skyU.uSunDir.value.y > 0.004 ? skyU.uCloudCover.value : 0,
  density: skyU.uCloudDensity.value,
  contrast: skyU.uCloudContrast.value,
  storm: skyU.uRainHaze.value,
  clockS: skyU.uTime.value,
  windDirX: cloudVol.uCloudWindDir.value.x,
  windDirZ: cloudVol.uCloudWindDir.value.y,
  windSpeedMps: cloudVol.uCloudWindSpeed.value,
  camPos,
});

const createWaterCloudEnvSync = (
  skyU: ReturnType<typeof createSkyUniforms>,
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  sunVisU: ReturnType<typeof createSunVisUniforms>,
) => {
  const env = {
    cloudCoverage: skyU.uCloudCover.value,
    cloudDensity: skyU.uCloudDensity.value,
    cloudContrast: skyU.uCloudContrast.value,
    cloudAltitude: skyU.uCloudAltitude.value,
    cloudWindDir: cloudVol.uCloudWindDir.value,
    cloudWindSpeed: cloudVol.uCloudWindSpeed.value,
    cloudTime: skyU.uTime.value,
    cloudStorm: skyU.uRainHaze.value,
    cloudFieldTex: sunVisU.uAshfoxCloudFieldTex.value,
    cloudFieldWindow: sunVisU.uAshfoxCloudFieldWindow.value,
    cloudFieldReady: sunVisU.uAshfoxCloudFieldReady.value,
  };
  return () => {
    env.cloudCoverage = skyU.uCloudCover.value;
    env.cloudDensity = skyU.uCloudDensity.value;
    env.cloudContrast = skyU.uCloudContrast.value;
    env.cloudAltitude = skyU.uCloudAltitude.value;
    env.cloudWindSpeed = cloudVol.uCloudWindSpeed.value;
    env.cloudTime = skyU.uTime.value;
    env.cloudStorm = skyU.uRainHaze.value;
    env.cloudFieldReady = sunVisU.uAshfoxCloudFieldReady.value;
    env.cloudFieldTex = env.cloudFieldReady > 0.5 ? sunVisU.uAshfoxCloudFieldTex.value : null;
    return env;
  };
};

export const sceneExposure = (root: THREE.Object3D | null, camera?: THREE.Camera, cut = false) => {
  const base = worldCameraCompensation(root) ?? 0;
  return base + (root && camera ? (getWorldLighting(root)?.rooms.shift(camera, cut) ?? 0) : 0);
};

const applyInitialWeather = (
  initial: ResolvedWorldAtmoStage,
  wetness: WetnessController,
  uniforms: AshfoxWetnessUniforms,
  meta: WorldAtmoMeta | undefined,
): void => {
  const snow = meta?.worldState?.snowMaterial;
  const coating = uniforms.uAshfoxSnowMaterial.value;
  if (snow) coating.fromArray(snow);
  else coating.set(0, 0, 0, 0);
  if (!initial.weather) return;
  wetness.setWetness({
    rainIntensity: initial.weather.rain,
    surfaceWetness: initial.weather.wetness,
    puddleCoverage: initial.weather.puddleLevel,
    rippleRate: initial.weather.rippleRate,
  });
  syncWetnessUniforms(uniforms, wetness);
};

const isStageBreak = (
  applied: {
    readonly stage: string | undefined;
    readonly weatherMult: number;
  } | null,
  stage: string | undefined,
  weatherMult: number,
): boolean => applied?.stage !== stage || applied?.weatherMult !== weatherMult;

interface WorldAtmosphereOptions {
  readonly tuning?: AtmoTuningSpec;
  readonly waterTuning?: WaterTuningSpec;
  readonly wetnessTuning?: WetnessTuningSpec;
  readonly wetnessController?: WetnessController;
  readonly startSky?: (sky: THREE.Mesh, clouds: THREE.Material[], fill: SkyBounce) => void;
  readonly quality?: LookQualityTier;
  readonly clearAirM?: number;
}

function createAtmosphereSun(
  scene: THREE.Scene,
  group: THREE.Group,
  sky: THREE.Mesh,
  tier: LookQualityTier,
  mirror: ReturnType<typeof createSunVisUniforms>,
) {
  let local: SunVisibilityPass | undefined;
  let shared: SunVisibilityPass | undefined;
  return {
    resolve(root: THREE.Object3D | null) {
      if (!root) return;
      const registered = getWorldSunVisibilityPass(root);
      if (registered !== shared) {
        shared?.setUniformMirror(null);
        shared = registered;
        if (shared) {
          local?.dispose();
          local = undefined;
          registerWorldSunVisibilityPass(scene, shared);
          shared.setUniformMirror(mirror);
        }
      }
      if (shared) return shared;
      if (!local) {
        local = new SunVisibilityPass(tier, () => sky.visible);
        local.setUniformMirror(mirror);
        local.attachToGroup(group);
        if (studioSkyKeys.has(root)) registerWorldSunVisibilityPass(scene, local);
      }
      return local;
    },
    detach(csm: ThreeCsm | null) {
      shared?.detachCsm(csm);
      shared?.setUniformMirror(null);
      shared = undefined;
      local?.dispose();
      local = undefined;
    },
  };
}

/** Canopy meshes go to the visibility owner; the others take the sky's material hooks. */
function bindRootMeshes(
  root: THREE.Object3D,
  meshes: readonly THREE.Mesh[],
  stores: {
    readonly materials: ReturnType<typeof createWorldMaterialStore>;
    readonly canopy: CanopyVisibilityOwner;
  },
  csm: ThreeCsm | null,
  usePcss: boolean,
): void {
  const bound = new Set<THREE.Material>();
  const rootCanopy: THREE.Mesh[] = [];
  for (const mesh of meshes) {
    if (bindCanopyMesh(mesh)) {
      rootCanopy.push(mesh);
      continue;
    }
    const owner = findEntityWetExposureOwner(mesh) ?? root;
    stores.materials.prepareMesh(mesh, owner, csm, usePcss, bound);
  }
  stores.canopy.sync(root, rootCanopy);
}

function lightCsm(csm: ThreeCsm, color: THREE.Color, intensity: number): void {
  for (const light of csm.lights) {
    light.color.copy(color);
    light.intensity = intensity;
  }
}

function disposeCsm(csm: ThreeCsm | null): void {
  if (!csm) return;
  csm.remove();
  for (const light of csm.lights) light.dispose();
  csm.dispose();
}

export function createAshfoxWorldAtmosphere(
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: WorldAtmosphereOptions,
): AshfoxWorldAtmosphere {
  const tuning = options?.tuning ?? WORLD_ATMO_TUNING;
  const tier: LookQualityTier = options?.quality ?? 'balanced';
  const qualitySpec: LookQualitySpec = STOCK_QUALITY[tier];
  const medium = createWaterMedium();
  const aerial = createAerialUniforms(tuning, medium, options?.clearAirM);
  const sunVisUniforms = createSunVisUniforms(STOCK_QUALITY[tier].sun);
  const lampHazeUniforms = createLampHazeUniforms();
  const cloudVolumeUniforms = createCloudVolumeUniforms(tier);
  const worldMaterialAerial = { ...aerial, ...sunVisUniforms, ...lampHazeUniforms };
  const skyU = createSkyUniforms(tuning, cloudVolumeUniforms, aerial, medium);
  const skyLut = createWorldSkyLut(skyU, aerial, () => lighting.clear());
  const dome = createSkyDome(skyU, tuning.skyRadius, skyLut.acquireMap, skyLut.ensureBaked);
  const { sky } = dome;
  const skyFrame = createSkyFrame(dome, cloudVolumeUniforms, lampHazeUniforms, aerial);
  const hemi = { color: new THREE.Color(), groundColor: new THREE.Color(), intensity: 0 };
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky);
  const visibility = createAtmosphereSun(scene, group, sky, tier, sunVisUniforms);
  group.visible = false;
  scene.add(group);
  const ownsWetness = !options?.wetnessController;
  const wetness = options?.wetnessController ?? new WetnessController(DEFAULT_WETNESS_STATE);
  const shore = createShoreUniforms();
  const wetnessUniforms: AshfoxWetnessUniforms = {
    uAshfoxSnowIntensity: uVal(0),
    uAshfoxSnowMaterial: uVal(new THREE.Vector4()),
    uAshfoxRainIntensity: uVal(0),
    uAshfoxSurfaceWetness: uVal(0),
    uAshfoxPuddleCoverage: uVal(0),
    uAshfoxRippleTime: uVal(0),
    ...shore.uniforms,
    ...createWetTuningUniforms(options?.wetnessTuning ?? WETNESS_TUNING),
  };
  syncWetnessUniforms(wetnessUniforms, wetness);
  const lightBake = { uAshfoxStageLightScale: uVal(1) };
  const materials = createWorldMaterialStore(worldMaterialAerial, wetnessUniforms, lightBake);
  const readMeta = (): WorldAtmoMeta | undefined =>
    (worldRoot?.userData as { worldMeta?: WorldAtmoMeta } | undefined)?.worldMeta;
  const sceneUd = scene.userData as {
    __ashfoxStage?: string;
    __ashfoxStageEv?: number;
    __ashfoxAerial?: AshfoxAerialUniforms;
  };
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  const waterLight = {
    sunDir: lightDir,
    sunColor: new THREE.Color(),
    skyColor: new THREE.Color(tuning.fallbackSkyColor),
    horizonColor: new THREE.Color(tuning.fallbackHorizonColor),
    skyIrradiance: new THREE.Color('#91b9e4'),
  };
  const gradeMie = new THREE.Vector3(1, 1, 1);
  const skyBounceColor = new THREE.Color('#70a0ff');
  const groundBounceColor = lampHazeUniforms.uAshfoxRoomAlbedo.value;
  let stageDaylight = 1;
  let applied: Parameters<typeof isStageBreak>[0] = null;
  const fillColor = new THREE.Color();
  const neutralFill = new THREE.Color(0xffffff);
  const canopy = new CanopyVisibilityOwner();
  let csm: ThreeCsm | null = null;
  const csmProjection = new THREE.Matrix4();
  let sunLight: THREE.DirectionalLight | null = null;
  let attached = false;
  let enabled = false;
  const fog = new THREE.FogExp2(0);
  const lighting = createAtmosphereLighting(
    renderer,
    skyLut,
    dome,
    tuning.skyRadius,
    skyBounceColor,
    groundBounceColor,
  );
  let entering = false;
  let savedState: {
    env: THREE.Texture | null;
    envIntensity: number;
    bg: THREE.Scene['background'];
    fog: THREE.Scene['fog'];
    host: ReturnType<typeof acquireHostState> | null;
  } | null = null;
  const syncExposure = (camera?: THREE.Camera): void => {
    const shift = sceneExposure(worldRoot, camera);
    const gain = cameraScale(sceneUd.__ashfoxStageEv, shift);
    // Native fog and the framebuffer clear both consume output colour.
    fog.color.setRGB(gradeMie.x, gradeMie.y, gradeMie.z).multiplyScalar(gain);
    if (renderer) {
      renderer.toneMappingExposure = gain;
      renderer.setClearColor(fog.color, Number(sky.visible));
    }
  };
  let worldRoot: THREE.Object3D | null = null;
  let sunIntensity = 0;
  let environmentIntensity = 0;
  const cascades = new WorldCascades(renderer);
  const syncSunVisibility = (): void => {
    const sunVis = visibility.resolve(worldRoot);
    if (!sunVis) return;
    const fogExt = aerial.uAerialFogDensity.value + aerial.uAerialMistDensity.value;
    sunVis.uniforms.uAshfoxShaftParams.value.x = Math.max(0, fogExt);
    sunVis.uniforms.uAshfoxShaftClearAirM.value = aerial.uAerialClearAirM.value;
    sunVis.updateFromAtmosphere(
      csm,
      lightDir,
      sunColor,
      sunIntensity,
      buildCloudInput(skyU, cloudVolumeUniforms, skyFrame.cam),
      entering || (worldRoot && studioSkyKeys.has(worldRoot)) ? undefined : renderer,
    );
    syncSunVisUniformValues(sunVisUniforms, sunVis.uniforms);
  };
  const prepareMeshes = (
    root: THREE.Object3D,
    precollected?: readonly THREE.Mesh[],
    owner = worldRoot ?? root,
  ): void => {
    if (root === owner && !('isMesh' in root)) {
      // Direct world children are the unloadable stream roots (or persistent world assets).
      for (const child of root.children) prepareMeshes(child, undefined, owner);
      return;
    }
    const meshes = precollected ?? collectRootMeshes(root);
    bindWorldRootPom(root, owner, { waterTuning: options?.waterTuning, quality: tier }, meshes);
    syncWorldFloraSunDir(root, lightDir, meshes);
    const usePcss = Boolean(csm && qualitySpec.shadowFilter === 'pcss');
    bindRootMeshes(root, meshes, { materials, canopy }, csm, usePcss);
  };

  const disposeUnshadowedSun = (): void => {
    if (!sunLight) return;
    sunLight.target.removeFromParent();
    sunLight.removeFromParent();
    sunLight.dispose?.();
    sunLight = null;
  };

  const ensureUnshadowedSun = (): void => {
    if (!sunLight) {
      sunLight = new THREE.DirectionalLight(sunColor, sunIntensity);
      sunLight.name = 'ashfoxWorldSunLight';
      sunLight.castShadow = false;
      group.add(sunLight, sunLight.target);
    }
    sunLight.color.copy(sunColor);
    sunLight.intensity = sunIntensity;
    sunLight.position.copy(lightDir).multiplyScalar(100);
    sunLight.updateMatrixWorld();
  };

  const ensureCsm = (camera?: THREE.Camera): void => {
    if (renderer && !renderer.shadowMap.enabled) {
      ensureUnshadowedSun();
      return;
    }
    disposeUnshadowedSun();
    if (csm || !camera) return;
    csm = threeAdapter().materialHooks.createCsm({
      camera,
      parent: group,
      cascades: qualitySpec.csmCascades,
      maxFar: qualitySpec.csmMaxFar,
      mode: 'custom',
      customSplitsCallback: computeCsmSplits,
      shadowMapSize: qualitySpec.csmMapSize,
      shadowBias: CSM_SHADOW_BIAS,
      lightDirection: lightDir.clone().negate(),
      lightIntensity: sunIntensity,
      lightFar: CSM_LIGHT_FAR,
      lightMargin: CSM_LIGHT_MARGIN,
    });
    csm.fade = true;
    csmProjection.copy(camera.projectionMatrix);
    csm.lights.forEach((l) => {
      l.shadow.normalBias = CSM_SHADOW_NORMAL_BIAS;
      l.shadow.radius = CSM_SHADOW_RADIUS;
    });
    lightCsm(csm, sunColor, sunIntensity);
    cascades.attach(csm, scene);
    const sunVis = visibility.resolve(worldRoot);
    if (renderer && sunVis) sunVis.ensureAtlas(renderer, csm);
    if (worldRoot && attached) prepareMeshes(worldRoot);
  };

  const applyStage = (at = resolveStageLook(readMeta(), tuning)) => {
    const { meta, resolved, p, sky } = at;
    const { sun } = p;
    applied = { stage: resolved.stage, weatherMult: at.weatherMult };
    sunDir.copy(sky.uSunDir.value);
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    copySkyInputs(skyU, sky);
    skyU.uCloudCover.value = resolved.cloudCoverage;
    skyU.uCloudAltitude.value = resolved.cloudAltitude;
    skyU.uCloudDensity.value = resolved.cloudDensity;
    skyU.uCloudContrast.value = resolved.cloudContrast;
    aerial.uAerialSunDir.value.copy(sunDir);
    stageDaylight = p.horizonDaylight;
    skyBounceColor.setRGB(...p.skyBounceNorm);
    setSrgbBytes(groundBounceColor, resolved.groundBounceRgb);
    sunColor.copy(at.tintedSun);
    sunIntensity = sun.sunIntensity;
    skyU.uDirectNormal.value.copy(sunColor).multiplyScalar(sunIntensity);
    lightBake.uAshfoxStageLightScale.value = sun.stageLightScale;
    // Ground bounce takes the haze tint. Its intensity already carries sky luminance.
    const haze = normalizeByLuma(skyU.uHaze.value.set(resolved.fogColor));
    updateStageHemiAndSun(
      lampHazeUniforms,
      hemi,
      at.zenith,
      haze,
      skyBounceColor,
      neutralFill,
      fillColor,
      resolved,
      p,
      tuning,
    );
    skyU.uGround.value
      .copy(haze)
      .multiplyScalar(SKY_GROUND_SCALE)
      .lerp(groundBounceColor, p.groundBounceMix)
      .multiplyScalar(p.skySunScale);
    haze.multiplyScalar(p.skySunScale);
    environmentIntensity = p.environmentIntensity * SKY_RADIANCE_UNIT;
    if (attached && enabled && lighting.texture) scene.environmentIntensity = environmentIntensity;
    if (csm) {
      csm.lightDirection.copy(lightDir).negate();
      lightCsm(csm, sunColor, sunIntensity);
    }
    if (sunLight) ensureUnshadowedSun();
    updateWaterLight(waterLight, skyU, sunColor, lampHazeUniforms.uAshfoxRoomSky.value, p);
    skyU.uRainHaze.value = p.rainHaze;
    skyU.uAerialFogDensity.value = resolved.fogDensity;
    syncSkyPrecomputed(skyU, resolved.planet, skyFrame.deck);
    skyLut.setFog(p.rainHaze, p.horizonDaylight, entering ? undefined : renderer);
    syncAerialMeta(
      aerial,
      p.fogDensity,
      resolved.fogHeightFalloff,
      meta?.seaLevel,
      resolved.valleyMistAltitude,
      resolved.valleyMistDensity,
      lampHazeUniforms,
      cloudVolumeUniforms,
      wetness.getState().rainIntensity,
      p.horizonDaylight,
      tier,
    );
    sceneUd.__ashfoxStageEv = p.schedule.stageEv;
    sceneUd.__ashfoxStage = resolved.stage;
    fog.density = p.fogDensity;
    gradeMie.set(haze.r, haze.g, haze.b);
    blendRainMistInto(gradeMie, p.rainHaze * (0.48 + 0.34 * (1 - p.horizonDaylight)));
    if (attached && enabled && !entering) syncExposure();
    if (worldRoot) syncWorldFloraSunDir(worldRoot, lightDir);
    return { resolved, schedule: roomSchedule(p, lampHazeUniforms, sunColor, lightDir) };
  };

  const applyEnabled = (): void => {
    const on = attached && enabled;
    group.visible = on;
    canopy.setSuppressed(on);
    if (on) {
      savedState ??= {
        env: scene.environment,
        envIntensity: scene.environmentIntensity,
        bg: scene.background,
        fog: scene.fog,
        host: renderer ? acquireHostState(renderer) : null,
      };
      syncSunVisibility();
      if (!entering && (!lighting.texture || lighting.stale)) lighting.bake();
      if (lighting.texture) {
        scene.environment = lighting.texture;
        scene.environmentIntensity = environmentIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      options?.startSky?.(sky, anchorSkyPrograms(renderer, sky.geometry, scene), hemi);
      sceneUd.__ashfoxAerial = aerial;
      syncExposure();
    } else if (savedState) {
      if (sceneUd.__ashfoxAerial === aerial) delete sceneUd.__ashfoxAerial;
      aerial.uAshfoxUnderwater.value = 0;
      scene.environment = savedState.env;
      scene.environmentIntensity = savedState.envIntensity;
      scene.background = savedState.bg;
      scene.fog = savedState.fog;
      // Restore host exposure, clear color and alpha together once per active interval.
      if (renderer && savedState.host) restoreHostState(renderer, savedState.host);
      savedState = null;
    }
  };

  const scheduleBake = (force = false): void => {
    if (entering) return;
    if (force) skyLut.flush();
    if (enabled) {
      lighting.bake(force);
      applyEnabled();
    } else {
      lighting.clear();
    }
  };

  const commitStage = (
    plain: AshfoxWorldTimeStage | undefined,
    weatherMult: number,
    bake: boolean,
  ): void => {
    const at = resolveStageLook(readMeta(), tuning, plain, weatherMult);
    const commit = (): void => {
      dome.advance(broken);
      const { schedule } = applyStage(at);
      if (worldRoot) getWorldLighting(worldRoot)?.setSchedule(schedule);
      materials.syncEmissive();
      if (bake || !enabled) scheduleBake();
      else syncSunVisibility();
    };
    // A break reads at once: a bake, another stage or weather, or no frames to take the row in.
    const broken = bake || !enabled || isStageBreak(applied, at.resolved.stage, weatherMult);
    skyLut.stage(renderer, { source: at.sky, commit }, broken);
  };

  const syncWaterCloudEnv = createWaterCloudEnvSync(skyU, cloudVolumeUniforms, sunVisUniforms);

  const api: AshfoxWorldAtmosphere = {
    attach(root, camera) {
      if (attached && worldRoot !== root) {
        // A new query root inherits the running sky, exposure and weather.
        worldRoot = root;
        // The live root already owns linked geometry and its point shadow controller.
        // Rebinding that geometry would discard the page vertex hooks.
        return;
      }
      worldRoot = root;
      getWorldLighting(root)?.attachPointShadows(scene);
      lighting.clear();
      skyLut.attach(root);
      entering = initialSkyReads.has(root);
      if (entering && renderer)
        initialSkyReads.set(root, async (signal) => {
          await skyLut.prepare(renderer);
          signal.throwIfAborted();
          if (worldRoot !== root || !enabled) return;
          entering = false;
          applyEnabled();
        });
      skyLut.cancel();
      const { resolved: initial, schedule } = applyStage();
      if (readMeta()?.worldState) getWorldLighting(root)?.setSchedule(schedule);
      applyInitialWeather(initial, wetness, wetnessUniforms, readMeta());
      if (camera) {
        resolveCameraWorldPosition(camera, skyFrame.cam);
        applySkyFrameUniforms(skyFrame, wetness.getState().rainIntensity, stageDaylight);
        ensureCsm(camera);
      }
      dome.advance(true);
      prepareMeshes(root);
      attached = true;
      if (enabled) applyEnabled();
    },
    prepareRoot: (root, meshes, owner) => {
      if (attached) prepareMeshes(root, meshes, owner);
    },
    releaseRoot: (root) => {
      canopy.release(root);
      materials.releaseRoot(root);
    },
    detach() {
      enabled = false;
      applyEnabled();
      canopy.clear();
      attached = false;
      materials.dispose();
      worldRoot = null;
      lighting.clear();
      delete sceneUd.__ashfoxStageEv;
      dome.release();
      skyLut.dispose();
      visibility.detach(csm);
      cascades.dispose();
      disposeCsm(csm);
      csm = null;
      disposeUnshadowedSun();
    },
    setEnabled: (next) => {
      enabled = Boolean(next);
      applyEnabled();
      return attached && enabled;
    },
    update(camera, delta = 0) {
      if (!attached || !enabled) return false;
      const took = skyLut.settle(renderer);
      if (lighting.stale) {
        lighting.bake(true);
        scene.environment = lighting.texture ?? scene.environment;
      }
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta, lampHazeUniforms);
      syncExposure(camera);
      skyU.uTime.advance(delta);
      if (ownsWetness && delta > 0) wetness.update(delta);
      syncWetnessUniforms(wetnessUniforms, wetness);
      if (!camera) return took;
      resolveCameraWorldPosition(camera, skyFrame.cam);
      applySkyFrameUniforms(skyFrame, wetness.getState().rainIntensity, stageDaylight, delta);
      ensureCsm(camera);
      if (csm) {
        cascades.update(csm, camera);
        csmProjection.copy(camera.projectionMatrix);
      }
      syncSunVisibility();
      return took;
    },
    updateStill(camera) {
      if (!attached || !enabled) return;
      skyLut.flush();
      if (worldRoot) getWorldLighting(worldRoot)?.reset();
      if (csm) {
        setStillCamera(csm, camera, csmProjection);
        cascades.still(camera);
      }
      this.update(camera, 0);
    },
    setStage(plain, opts) {
      if (attached && plain) commitStage(plain, opts?.weatherMultiplier ?? 1, Boolean(opts?.bake));
    },
    resetStage() {
      if (!attached) return false;
      commitStage(undefined, 1, true);
      return true;
    },
    rebake: () => {
      if (attached) scheduleBake(true);
    },
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setSubterraneanFactor: (factor) => {
      aerial.uCameraSubterraneanFactor.value = clamp01(factor);
    },
    setWetness: (partial) => {
      const next = wetness.setWetness(partial);
      syncWetnessUniforms(wetnessUniforms, wetness);
      return next;
    },
    getWetness: () => wetness.getState(),
    setShoreMap: shore.set,
    syncWetness: () => syncWetnessUniforms(wetnessUniforms, wetness),
    getWetnessUniforms: () => wetnessUniforms,
    getWaterEnv: () => {
      const wet = wetness.getState();
      return {
        ...waterLight,
        aerial: attached && enabled ? aerial : null,
        daylight: stageDaylight,
        ...syncWaterCloudEnv(),
        readCloudEnv: syncWaterCloudEnv,
        rainIntensity: wet.rainIntensity,
        wetness: wet.surfaceWetness,
        rippleTime: wetness.getRippleTime(),
        rippleRate: wetness.getRippleRate(),
      };
    },
    getSkyColor: () => skyU.uZenith.value,
    getSunDirection: () => sunDir.clone(),
    getSunColor: () => sunColor.clone(),
    dispose() {
      this.detach();
      shore.dispose();
      group.removeFromParent();
      dome.dispose();
    },
  };
  return api;
}

export { prepareWorldSky, anchorSkyPrograms, studioSkyKeys, type SkyBounce };
export { type AshfoxAerialUniforms, createAerialUniforms };
export { registerSkyBakeOwner, startSkyBakes, prepareStudioSky, SKY_SAMPLES } from './worldSkyBake';
export { planetUniform } from './worldAtmoStage';
