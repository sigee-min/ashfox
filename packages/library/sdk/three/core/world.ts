import * as THREE from 'three';
import { ASHFOX_WATER_COMPOSITE_LAYER, WORLD_WATER_DEFAULT_SETTINGS } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_DYNAMICS,
  WetnessController,
  weatherRainTarget,
  weatherSnowTarget,
  type WorldPrecipKind,
} from '../../spec/wetness';
import { cloneAshfoxScene, type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import { threeAdapter } from './adapter';
import { applyWorldLens, setWorldCamera, setWorldQuality } from './worldIntent';
import type { ResolvedCamera } from '../../spec/camera';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { readWorldManifest } from '../../spec/worldManifest';
import { resolveRelUrl } from './helpers';
import type { AshfoxManifest } from './types';
import { createAshfoxWorldAtmosphere } from './worldAtmo';
import {
  bindChunkWaterMeshes,
  floraCoverage,
  readMeshWaterConfig,
  registerWaterPostEntries,
  resolveWaterBody,
  unregisterWaterPostEntries,
} from './worldFlora';
import { worldLifeModels } from '../../spec/lifeModels';
import { createWorldLifeController } from './worldLife';
import { createWorldParticleBudget } from './worldParticles';
import { WorldFrameClock } from './worldFrame';
import { loadWorldNpcKit, type AshfoxWorldNpcKit } from './worldLifeNpcs';
import { createWorldLighting } from './worldLights';
import { createAshfoxWorldPost } from './worldPost';
import { bindHorizonTiles, rollWorldEncounterFromManifest } from './worldQuery';
import {
  computeSubterraneanCameraFactor,
  findWorldPathMultiLayer,
  queryChunkHeightAt,
  queryChunkWalkableAt,
  sampleSubVerticalSpanAt,
} from './worldSubQuery';
import {
  prepareDynamicEntityWetExposure,
  prepareDynamicLifeWetExposure,
  syncDynamicEntityWetExposure,
  syncDynamicLifeWetExposure,
} from './worldWetExposure';
import { createWorldStreamer } from './worldStream';
import { createWorldWeatherController } from './worldWeather';
import type {
  AshfoxExportedWaterConfig,
  AshfoxWorldAtmosphere,
  AshfoxWorldHandle,
  AshfoxWorldLoadOptions,
  AshfoxWorldManifest,
  AshfoxWorldPost,
} from './worldTypes';
import {
  applyWaterUniformConfig,
  createAshfoxWaterMaterial,
  waterMaterialForGeometry,
  extractWaterRippleMap,
} from './worldWater';
import { createAshfoxUnderwaterController, type AshfoxWaterHeightBins } from './worldUnderwater';
import { updateWorldPomQuality } from './worldPomTier';
import { bindWorldRootPom } from './worldWaterPom';
import { createWorldAmbience } from './worldAmbience';
import type { AmbiencePool } from './soundPool';

const ENTITY_WORLD_OWNERS = new WeakMap<THREE.Object3D, AshfoxWorldHandle>();

function computeWeatherHeightRange(manifest: AshfoxWorldManifest): readonly [number, number] {
  let minY = manifest.heightMin;
  let maxY = manifest.heightMax;
  for (let i = 0; i < manifest.chunks.length; i += 1) {
    const chunk = manifest.chunks[i]!;
    if (chunk.boundsMin && Number.isFinite(chunk.boundsMin[1]) && chunk.boundsMin[1] < minY) {
      minY = chunk.boundsMin[1];
    }
    if (chunk.boundsMax && Number.isFinite(chunk.boundsMax[1]) && chunk.boundsMax[1] > maxY) {
      maxY = chunk.boundsMax[1];
    }
    const colliders = chunk.boxColliders;
    if (!colliders) continue;
    for (let j = 0; j < colliders.length; j += 1) {
      const c = colliders[j]!;
      if (c.kind !== 'structure' && c.kind !== 'overhang' && c.kind !== 'bridge') continue;
      if (Number.isFinite(c.min[1]) && c.min[1] < minY) minY = c.min[1];
      if (Number.isFinite(c.max[1]) && c.max[1] > maxY) maxY = c.max[1];
    }
  }
  return [minY, Math.max(minY + 1, maxY)];
}

function createWorldHandle(
  ambience: Awaited<ReturnType<typeof createWorldAmbience>>,
  manifest: AshfoxWorldManifest,
  worldBaseUrl: string | undefined,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
  scene: THREE.Scene,
  parent: THREE.Object3D,
  horizonTpl: AshfoxTemplate,
  canopyTpl: AshfoxTemplate | undefined,
  npcs: AshfoxWorldNpcKit | undefined,
  streamSidecars: boolean,
  worldOpts: AshfoxWorldLoadOptions | undefined,
  runtimeRenderer: THREE.WebGLRenderer | undefined,
  runtimeCamera: THREE.Camera | undefined,
  rollback: (() => void)[],
  releaseTemplates: () => void,
  onDispose: () => void,
): AshfoxWorldHandle {
  const root = new THREE.Group();
  root.name = `world_${manifest.id}`;
  if (!(typeof manifest.size === 'number' && manifest.size > 0)) {
    throw new Error(`World manifest "${manifest.id}" missing positive size`);
  }
  const half = manifest.size * 0.5;
  root.userData.worldMeta = {
    size: manifest.size,
    heightMin: manifest.heightMin,
    heightMax: manifest.heightMax,
    playableBounds: manifest.playableBounds ?? {
      min: [-half, manifest.heightMin, -half],
      max: [half, manifest.heightMax, half],
    },
    ...(manifest.cameraSpawn ? { cameraSpawn: manifest.cameraSpawn } : {}),
    ...(manifest.atmosphere ? { atmosphere: manifest.atmosphere } : {}),
    ...(manifest.water ? { water: manifest.water } : {}),
    waterFlowSpeed: manifest.waterFlowSpeed,
    seaLevel: manifest.seaLevel,
    worldState: manifest.worldState,
  };
  let quality = worldOpts?.quality ?? 'balanced';
  let activeCamera: ResolvedCamera | undefined;
  let attachedCamera = worldOpts?.camera ?? runtimeCamera;
  const particleBudget = createWorldParticleBudget(quality);
  const life = createWorldLifeController(root, manifest.worldState?.life, {
    npcs,
    quality,
    particleBudget,
  });
  rollback.push(() => life.dispose());
  prepareDynamicLifeWetExposure(life.group);
  const wetness = new WetnessController(DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS);
  const horizon = cloneAshfoxScene(horizonTpl.scene);
  horizon.name = 'world_horizon';
  horizon.userData.ashfoxRole = 'horizon';
  const horizonTiles = bindHorizonTiles(horizon, manifest);
  rollback.push(() => horizonTiles.dispose());
  horizonTiles.refresh(new Set());
  root.add(horizon);
  const canopy = canopyTpl ? cloneAshfoxScene(canopyTpl.scene) : undefined;
  if (canopy) {
    canopy.name = 'world_canopy';
    root.add(canopy);
  }
  const lighting = createWorldLighting(root, manifest.worldState, {
    quality,
    maxLights: worldOpts?.lighting?.maxLights,
    shadowLights: worldOpts?.lighting?.shadowLights,
  });
  rollback.push(() => lighting.dispose());
  const weatherVfx = createWorldWeatherController(root, {
    quality,
    wetness,
    particleBudget,
    presets: manifest.worldState?.life?.ambientPresets,
    heightRange: computeWeatherHeightRange(manifest),
  });
  rollback.push(() => weatherVfx.dispose());

  const waterMeshes = new Set<THREE.Mesh>();
  let exportedWaterCfg: AshfoxExportedWaterConfig | undefined;
  let underwaterClarity =
    manifest.water?.[0]?.underwaterClarity ?? WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity;
  const adoptExportedConfig = (cfg: AshfoxExportedWaterConfig): void => {
    exportedWaterCfg = cfg;
    const resolved = resolveWaterBody(manifest.water, cfg);
    underwaterClarity =
      resolved?.underwaterClarity ??
      cfg.underwaterClarity ??
      WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity;
  };
  const ownedWaterMats = new Map<
    number,
    { readonly surface: THREE.ShaderMaterial; readonly variants: Map<string, THREE.ShaderMaterial> }
  >();
  let customWaterMat: THREE.Material | null = null;
  const waterTime = new WorldFrameClock();
  const dynamicEntities = new Set<THREE.Object3D>();
  const underwater = createAshfoxUnderwaterController();
  rollback.push(() => underwater.dispose(scene));
  const activeWaterMats = new Set<THREE.ShaderMaterial>();
  const floraTimeUniform = new WorldFrameClock();
  const floraSunDirUniform = {
    value: new THREE.Vector3(0.45, 0.78, -0.42).normalize(),
  };
  const floraClones = new Map<THREE.Material, THREE.Material>();

  const syncWaterBinding = (): void => {
    if (waterMeshes.size === 0 && !customWaterMat) return;
    if (customWaterMat) {
      for (const mesh of waterMeshes) {
        mesh.material = customWaterMat;
        mesh.layers.enable(0);
        mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
      }
      unregisterWaterPostEntries(scene, waterMeshes, activeWaterMats);
      activeWaterMats.clear();
      if (
        (customWaterMat as THREE.ShaderMaterial).isShaderMaterial &&
        (customWaterMat as THREE.ShaderMaterial).uniforms?.uIsUnderwater
      ) {
        activeWaterMats.add(customWaterMat as THREE.ShaderMaterial);
      }
      registerWaterPostEntries(scene, waterMeshes, activeWaterMats);
      const heightBins = (root.userData as { heightBins?: AshfoxWaterHeightBins }).heightBins;
      underwater.refreshMeshes(waterMeshes, manifest.seaLevel, heightBins);
      return;
    }
    const groups = new Map<
      number,
      { readonly meshes: Set<THREE.Mesh>; cfg?: AshfoxExportedWaterConfig }
    >();
    for (const mesh of waterMeshes) {
      const cfg = readMeshWaterConfig(mesh) ?? exportedWaterCfg;
      const bodyIndex = cfg?.bodyIndex ?? 0;
      let group = groups.get(bodyIndex);
      if (!group) {
        group = { meshes: new Set<THREE.Mesh>(), cfg };
        groups.set(bodyIndex, group);
      }
      group.meshes.add(mesh);
      group.cfg ??= cfg;
    }
    const sharedRipple = extractWaterRippleMap(waterMeshes);
    unregisterWaterPostEntries(scene, waterMeshes, activeWaterMats);
    activeWaterMats.clear();
    for (const [bodyIndex, group] of groups) {
      const cfg = group.cfg ?? { bodyIndex };
      const resolved = resolveWaterBody(manifest.water, cfg);
      let entry = ownedWaterMats.get(bodyIndex);
      if (!entry) {
        const surface = createAshfoxWaterMaterial(group.meshes, cfg, {
          hasSkyExposure: false,
          hasSkyAccess: false,
          hasDepth: false,
          resolved,
          quality,
          worldFlowSpeed: manifest.waterFlowSpeed,
        });
        entry = { surface, variants: new Map() };
        ownedWaterMats.set(bodyIndex, entry);
      }
      const { surface, variants } = entry;
      applyWaterUniformConfig(surface.uniforms, cfg, resolved, manifest.waterFlowSpeed);
      if (!surface.uniforms.uRippleMap!.value) {
        const tex = extractWaterRippleMap(group.meshes) ?? sharedRipple;
        if (tex) {
          surface.uniforms.uRippleMap!.value = tex;
          surface.uniforms.uHasRippleMap!.value = 1;
        }
      }
      for (const mesh of group.meshes) {
        const isCascade = Boolean(
          (mesh.userData as { ashfoxIsCascadeWater?: boolean }).ashfoxIsCascadeWater,
        );
        const variant = waterMaterialForGeometry(surface, variants, mesh, isCascade);
        mesh.material = variant;
        activeWaterMats.add(variant);
        mesh.layers.enable(0);
        mesh.layers.enable(ASHFOX_WATER_COMPOSITE_LAYER);
      }
    }
    registerWaterPostEntries(scene, waterMeshes, activeWaterMats);
    const heightBins = (root.userData as { heightBins?: AshfoxWaterHeightBins }).heightBins;
    underwater.refreshMeshes(waterMeshes, manifest.seaLevel, heightBins);
    atmosphere?.setShoreGrid(waterMeshes.size > 0 ? underwater.getWaterGrid() : null);
  };

  let activeTime = manifest.worldState?.defaultStage ?? '';
  let activeWeather = manifest.worldState?.weatherPresets[0]?.preset ?? 'clear';
  let activePrecipKind: WorldPrecipKind =
    manifest.worldState?.weatherPresets[0]?.precipKind ??
    (activeWeather === 'rain' ? 'rain' : activeWeather === 'snowstorm' ? 'snow' : 'none');
  const maxWind = Math.max(
    1,
    ...(manifest.worldState?.weatherPresets.map((w) => w.windSpeed) ?? []),
  );
  const floraEnvironment = {
    windSpeed: manifest.worldState?.weatherPresets[0]?.windSpeed ?? 0,
    sunColor: { value: new THREE.Color(1, 1, 1) },
    alphaToCoverage: false,
  };
  const sunElevation = { value: activeTime === 'night' ? 0 : floraSunDirUniform.value.y };
  const windVec = {
    x: floraEnvironment.windSpeed * 0.82,
    z: floraEnvironment.windSpeed * 0.57,
  };
  let disposed = false;
  let atmosphere: AshfoxWorldAtmosphere | undefined;
  let post: AshfoxWorldPost | undefined;
  const syncWaterWetness = (): void => {
    if (ownedWaterMats.size === 0) return;
    const wet = wetness.getState();
    const rippleTime = wetness.getRippleTime();
    for (const entry of ownedWaterMats.values()) {
      const u = entry.surface.uniforms;
      u.uRainIntensity!.value = wet.rainIntensity;
      u.uWetness!.value = wet.surfaceWetness;
      u.uAshfoxRippleTime!.value = rippleTime;
    }
  };
  const syncWaterAtmo = (): void => {
    syncWaterWetness();
    if (!atmosphere) return;
    floraSunDirUniform.value.copy(atmosphere.getSunDirection());
    sunElevation.value = activeTime === 'night' ? 0 : floraSunDirUniform.value.y;
    floraEnvironment.sunColor.value.copy(atmosphere.getSunColor());
    if (ownedWaterMats.size === 0) return;
    const env = atmosphere.getWaterEnv();
    for (const entry of ownedWaterMats.values()) {
      const u = entry.surface.uniforms;
      (u.uSunDir!.value as THREE.Vector3).copy(env.sunDir);
      (u.uSunColor!.value as THREE.Color).copy(env.sunColor);
      (u.uSkyColor!.value as THREE.Color).copy(env.skyColor);
      (u.uHorizonColor!.value as THREE.Color).copy(env.horizonColor);
      (u.uFogColor!.value as THREE.Color).copy(env.fogColor);
      u.uFogDensity!.value = env.fogDensity;
      (u.uSkyIrradiance!.value as THREE.Color).copy(env.skyIrradiance);
      u.uDaylight!.value = env.daylight;
      if (typeof env.cloudCoverage === 'number') u.uCloudCoverage!.value = env.cloudCoverage;
    }
  };
  let initRenderer = worldOpts?.renderer ?? runtimeRenderer;
  const attachPost = (renderer: THREE.WebGLRenderer, enabled: boolean): void => {
    post = createAshfoxWorldPost(renderer, scene, { quality });
    post.setEnabled(enabled);
    const spec = LOOK_QUALITY_TIERS[quality];
    floraEnvironment.alphaToCoverage = floraCoverage(
      spec,
      threeAdapter().renderer.selectHdrSamples(renderer, spec.msaaSamples),
    );
    for (const mat of floraClones.values()) {
      if (mat.name === 'world_scatter' || mat.alphaTest <= 0) continue;
      mat.alphaToCoverage = floraEnvironment.alphaToCoverage;
      mat.needsUpdate = true;
    }
  };
  const attachAtmosphere = (
    renderer?: THREE.WebGLRenderer,
    camera?: THREE.Camera,
    atmosphereEnabled = true,
  ): AshfoxWorldAtmosphere => {
    if (renderer) initRenderer = renderer;
    if (camera) attachedCamera = camera;
    if (activeCamera) applyWorldLens(attachedCamera, activeCamera);
    if (!atmosphere) {
      atmosphere = createAshfoxWorldAtmosphere(scene, renderer, {
        quality,
        wetnessController: wetness,
      });
      atmosphere.attach(root, camera);
      atmosphere.setEnabled(atmosphereEnabled);
      atmosphere.setShoreGrid(waterMeshes.size > 0 ? underwater.getWaterGrid() : null);
      for (const entity of dynamicEntities) {
        prepareDynamicEntityWetExposure(entity);
        atmosphere.prepareRoot(entity);
      }
      const st = manifest.worldState?.timeStages.find((s) => s.stage === activeTime);
      const weather = manifest.worldState?.weatherPresets.find((w) => w.preset === activeWeather);
      if (
        st &&
        (activeTime !== manifest.worldState?.defaultStage || (weather?.fogMultiplier ?? 1) !== 1)
      ) {
        atmosphere.setStage(st, {
          weatherMultiplier: weather?.fogMultiplier ?? 1,
          bake: true,
        });
      }
    }
    syncWaterAtmo();
    return atmosphere;
  };
  const beforeRenderHook = (r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera): void => {
    if (disposed) return;
    lighting.renderPointShadows(r, s, c);
    const uw = underwater.updateUnderwater(s, c, activeWaterMats, underwaterClarity);
    const ud = s.userData as {
      __ashfoxUnderwater?: number;
      __ashfoxUnderwaterTime?: number;
    };
    ud.__ashfoxUnderwater = uw;
    ud.__ashfoxUnderwaterTime = waterTime.value;
  };
  const sceneUd = scene.userData as {
    __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void>;
  };

  const applyAtmo = (bake = false): void => {
    const st = manifest.worldState?.timeStages.find((s) => s.stage === activeTime);
    const wt = manifest.worldState?.weatherPresets.find((w) => w.preset === activeWeather);
    if (!st) return;
    const mult = wt?.fogMultiplier ?? 1;
    const density = st.fogDensity * mult;
    if (atmosphere) {
      atmosphere.setStage(st, { weatherMultiplier: mult, bake });
      syncWaterAtmo();
      return;
    }
    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.set(st.fogColor);
      scene.fog.density = density;
    } else {
      scene.fog = new THREE.FogExp2(st.fogColor, density);
    }
  };

  let hasLoadedChunks = false;
  const streamer = createWorldStreamer({
    manifest,
    worldBaseUrl,
    templates,
    fetchFn,
    scene,
    root,
    waterMeshes,
    underwater,
    floraTimeUniform,
    floraSunDirUniform,
    floraClones,
    floraEnvironment,
    sunElevation,
    streamSidecars,
    getRenderer: () => initRenderer,
    getAtmosphere: () => atmosphere,
    adoptExportedConfig,
    onCommitBatch: (loadedKeys) => {
      hasLoadedChunks = loadedKeys.size > 0;
      syncWaterBinding();
      syncWaterAtmo();
      horizonTiles.refresh(loadedKeys);
      weatherVfx.markOcclusionDirty();
    },
    isDisposed: () => disposed,
    bindWindowMaterials: lighting.bindWindows,
    unbindWindowMaterials: lighting.unbindWindows,
    get quality() {
      return quality;
    },
  });

  const defaultWaterSpeed = 0.08 * WORLD_WATER_DEFAULT_SETTINGS.flowSpeed;
  const updateWater = (dt: number, speed = defaultWaterSpeed): void => {
    if (disposed || !(dt > 0)) return;
    waterTime.advance(dt);
    floraTimeUniform.advance(dt);
    if (!customWaterMat && ownedWaterMats.size > 0) {
      const t = waterTime.value * (speed / 0.08);
      for (const entry of ownedWaterMats.values()) entry.surface.uniforms.uTime!.value = t;
      return;
    }
    // Binding owns one custom material for every water mesh; it needs only one uniform write.
    const customTime = (customWaterMat as THREE.ShaderMaterial | null)?.uniforms?.uTime;
    if (customTime && waterMeshes.size > 0) customTime.value = waterTime.value;
  };

  // Reuse the streamer's string keys rather than constructing one in every camera update.
  const cameraChunkKeys = new Map<number, Map<number, string>>();
  for (const { cx, cz } of manifest.chunks) {
    let column = cameraChunkKeys.get(cx);
    if (!column) {
      column = new Map();
      cameraChunkKeys.set(cx, column);
    }
    column.set(cz, `${cx}_${cz}`);
  }

  const wetQueryPosition = new THREE.Vector3();
  const handle: AshfoxWorldHandle = {
    id: manifest.id,
    manifest,
    root,
    horizon,
    ...(canopy ? { canopy } : {}),
    get activeTimeStage() {
      return activeTime;
    },
    get activeWeather() {
      return activeWeather;
    },
    get atmosphere() {
      return atmosphere;
    },
    get post() {
      return post;
    },
    get weather() {
      return weatherVfx;
    },
    loadChunk: streamer.loadChunk,
    unloadChunk: streamer.unloadChunk,
    streamAround: streamer.streamAround,
    getLoadedChunks: () => [...streamer.loaded.values()].map((e) => e.handle),
    setCamera(intent) {
      if (disposed) return;
      setWorldCamera(root, intent, attachedCamera);
      activeCamera = intent;
    },
    setQuality(tier) {
      if (disposed || quality === tier) return;
      quality = setWorldQuality(tier, (next) => next);
      weatherVfx.setQuality(quality);
      lighting.setQuality(quality, scene);
      updateWorldPomQuality(root, quality);
      ambience?.setQuality(quality);
      const attached = atmosphere?.isAttached();
      const atmosphereEnabled = atmosphere?.isActive();
      const postEnabled = post?.isEnabled();
      post?.dispose();
      post = undefined;
      atmosphere?.dispose();
      atmosphere = undefined;
      // Geometry variants share the surface uniforms, including each body's authored ripple map.
      for (const { surface } of ownedWaterMats.values()) {
        surface.uniforms.uWaterCausticOctaves!.value =
          LOOK_QUALITY_TIERS[quality].waterCausticOctaves;
      }
      if (attached) {
        attachAtmosphere(initRenderer, attachedCamera, atmosphereEnabled);
      }
      if (initRenderer && postEnabled !== undefined) attachPost(initRenderer, postEnabled);
    },
    setTimeStage(stage) {
      const hit = manifest.worldState?.timeStages.find((s) => s.stage === stage);
      if (!hit) return undefined;
      if (activeTime === stage) return hit;
      activeTime = stage;
      sunElevation.value = stage === 'night' ? 0 : floraSunDirUniform.value.y;
      lighting.setStage(stage);
      applyAtmo(true);
      return hit;
    },
    setWeather(preset) {
      const hit = manifest.worldState?.weatherPresets.find((w) => w.preset === preset);
      if (!hit) return undefined;
      activeWeather = preset;
      activePrecipKind =
        hit.precipKind ?? (preset === 'rain' ? 'rain' : preset === 'snowstorm' ? 'snow' : 'none');
      floraEnvironment.windSpeed = hit.windSpeed;
      wetness.setTargetRain(weatherRainTarget(hit.preset, hit.precipIntensity, hit.precipKind));
      wetness.setTargetSnow(weatherSnowTarget(hit.preset, hit.precipIntensity, hit.precipKind));
      windVec.x = floraEnvironment.windSpeed * 0.82;
      windVec.z = floraEnvironment.windSpeed * 0.57;
      atmosphere?.syncWetness();
      applyAtmo();
      syncWaterWetness();
      return hit;
    },
    setWetness(partial) {
      const next = wetness.setWetness(partial);
      atmosphere?.syncWetness();
      syncWaterWetness();
      return next;
    },
    getWetness: () => wetness.getState(),
    queryWetExposureAt(wx, wy, wz) {
      const pos = root.worldToLocal(wetQueryPosition.set(wx, wy, wz));
      return streamer.queryWetExposure(pos.x, pos.y, pos.z);
    },
    bindDynamicEntity(entityRoot) {
      if (disposed) throw new Error('Owning world is disposed');
      if (ENTITY_WORLD_OWNERS.has(entityRoot))
        throw new Error('Entity already has an owning world');
      ENTITY_WORLD_OWNERS.set(entityRoot, handle);
      try {
        prepareDynamicEntityWetExposure(entityRoot);
        dynamicEntities.add(entityRoot);
        atmosphere?.prepareRoot(entityRoot);
        syncDynamicEntityWetExposure(entityRoot, handle.queryWetExposureAt);
      } catch (err) {
        ENTITY_WORLD_OWNERS.delete(entityRoot);
        dynamicEntities.delete(entityRoot);
        atmosphere?.releaseRoot(entityRoot);
        throw err;
      }
      let unbound = false;
      return () => {
        if (unbound) return;
        unbound = true;
        dynamicEntities.delete(entityRoot);
        if (ENTITY_WORLD_OWNERS.get(entityRoot) === handle) ENTITY_WORLD_OWNERS.delete(entityRoot);
        atmosphere?.releaseRoot(entityRoot);
      };
    },
    getActiveNightLights: () =>
      activeTime === 'night' ? (manifest.worldState?.nightLights ?? []) : [],
    getActiveSubterraneanLights: () => manifest.worldState?.subterraneanLights ?? [],
    setWaterMaterial(material) {
      customWaterMat = material;
      syncWaterBinding();
    },
    updateWater,
    updateFlora(dt) {
      if (!disposed && dt > 0) floraTimeUniform.advance(dt);
    },
    attachAtmosphere(renderer, camera) {
      const effect = attachAtmosphere(renderer, camera);
      if (renderer && !post && worldOpts?.enablePost !== false) attachPost(renderer, true);
      return effect;
    },
    render: (camera) => {
      if (activeCamera) applyWorldLens(camera, activeCamera);
      if (post && post.render(camera)) return true;
      if (initRenderer) beforeRenderHook(initRenderer, scene, camera);
      return false;
    },
    update(dt, camera) {
      if (disposed) return;
      if (activeCamera) applyWorldLens(camera, activeCamera);
      updateWater(dt);
      const uw = underwater.updateUnderwater(scene, camera, activeWaterMats, underwaterClarity);
      const ud = scene.userData as { __ashfoxUnderwater?: number };
      ud.__ashfoxUnderwater = uw;
      if (camera) {
        let subFactor = 0;
        if (hasLoadedChunks) {
          const halfSz = manifest.size * 0.5;
          const cx = Math.floor((camera.position.x + halfSz) / manifest.chunkSize);
          const cz = Math.floor((camera.position.z + halfSz) / manifest.chunkSize);
          const chunkKey = cameraChunkKeys.get(cx)?.get(cz);
          const camChunk =
            chunkKey === undefined ? undefined : streamer.loaded.get(chunkKey)?.handle;
          subFactor = computeSubterraneanCameraFactor(
            camChunk,
            manifest,
            camera.position.x,
            camera.position.y,
            camera.position.z,
          );
        }
        atmosphere?.setSubterraneanFactor(subFactor);
        for (const entry of ownedWaterMats.values()) {
          if (entry.surface.uniforms.uCameraSubterraneanFactor) {
            entry.surface.uniforms.uCameraSubterraneanFactor.value = subFactor;
          }
        }
      }
      if (atmosphere?.isActive()) atmosphere.update(camera, dt);
      else {
        wetness.update(dt);
        atmosphere?.syncWetness();
        lighting.update(camera, dt);
      }
      weatherVfx.update(
        dt,
        activeTime,
        windVec,
        camera,
        atmosphere?.getSkyColor(),
        activePrecipKind,
      );
      life.update(
        dt,
        activeTime,
        windVec,
        camera?.position,
        camera,
        atmosphere?.getSkyColor(),
        activeWeather,
      );
      syncWaterWetness();
      const wetState = wetness.getState();
      ambience?.update(
        camera ?? worldOpts?.camera ?? runtimeCamera,
        activeTime,
        wetState.rainIntensity,
        floraEnvironment.windSpeed / maxWind,
      );
      if (wetState.surfaceWetness > 0 || wetState.rainIntensity > 0) {
        syncDynamicLifeWetExposure(life.group, handle.queryWetExposureAt);
      }
      for (const entity of dynamicEntities) {
        syncDynamicEntityWetExposure(entity, handle.queryWetExposureAt);
      }
    },
    findPath: (fromPt, toPt) => findWorldPathMultiLayer(manifest.navGraph, fromPt, toPt),
    heightAt(wx, wz, refY) {
      const halfSz = manifest.size * 0.5;
      const cx = Math.floor((wx + halfSz) / manifest.chunkSize);
      const cz = Math.floor((wz + halfSz) / manifest.chunkSize);
      const chunk = streamer.loaded.get(`${cx}_${cz}`)?.handle;
      return queryChunkHeightAt(chunk, manifest, wx, wz, refY);
    },
    sampleVerticalSpanAt(wx, wz, refY) {
      const halfSz = manifest.size * 0.5;
      const cx = Math.floor((wx + halfSz) / manifest.chunkSize);
      const cz = Math.floor((wz + halfSz) / manifest.chunkSize);
      const chunk = streamer.loaded.get(`${cx}_${cz}`)?.handle;
      return sampleSubVerticalSpanAt(chunk, manifest, wx, wz, refY);
    },
    isWalkableAt(wx, wz, refY) {
      const halfSz = manifest.size * 0.5;
      const cx = Math.floor((wx + halfSz) / manifest.chunkSize);
      const cz = Math.floor((wz + halfSz) / manifest.chunkSize);
      const chunk = streamer.loaded.get(`${cx}_${cz}`)?.handle;
      return queryChunkWalkableAt(chunk, manifest, wx, wz, refY);
    },
    zonesAt: (wx, wz) =>
      (manifest.zones ?? []).filter(
        (z) =>
          wx >= z.bounds.minX && wx <= z.bounds.maxX && wz >= z.bounds.minZ && wz <= z.bounds.maxZ,
      ),
    rollEncounter: (zoneName, seed, timeOfDay = 'any') =>
      rollWorldEncounterFromManifest(manifest, zoneName, seed, timeOfDay),
    dispose() {
      if (disposed) return;
      disposed = true;
      ambience?.dispose();
      streamer.dispose();
      lighting.dispose();
      weatherVfx.dispose();
      life.dispose();
      const hooks = (scene.userData as { __ashfoxBeforeRender?: Array<unknown> })
        .__ashfoxBeforeRender;
      if (hooks) {
        const idx = hooks.indexOf(beforeRenderHook);
        if (idx >= 0) hooks.splice(idx, 1);
      }
      underwater.dispose(scene);
      unregisterWaterPostEntries(scene, waterMeshes, activeWaterMats);
      activeWaterMats.clear();
      const arrCache = (root.userData as { __ashfoxArrCache?: Map<string, THREE.Texture> })
        .__ashfoxArrCache;
      if (arrCache) {
        for (const t of arrCache.values()) t.dispose();
        arrCache.clear();
      }
      const sharedMats = (
        root.userData as {
          __ashfoxSharedWorldMats?: Map<string, THREE.Material>;
        }
      ).__ashfoxSharedWorldMats;
      if (sharedMats) {
        for (const m of sharedMats.values()) m.dispose();
        sharedMats.clear();
      }
      post?.dispose();
      post = undefined;
      for (const entity of dynamicEntities) ENTITY_WORLD_OWNERS.delete(entity);
      dynamicEntities.clear();
      atmosphere?.dispose();
      atmosphere = undefined;
      waterMeshes.clear();
      for (const entry of ownedWaterMats.values()) {
        entry.surface.dispose();
        for (const variant of entry.variants.values()) variant.dispose();
        entry.variants.clear();
      }
      ownedWaterMats.clear();
      for (const m of floraClones.values()) m.dispose();
      floraClones.clear();
      horizon.removeFromParent();
      horizonTiles.dispose();
      canopy?.removeFromParent();
      releaseTemplates();
      root.removeFromParent();
      onDispose();
    },
  };
  // The completed handle now owns teardown, including failure during scene attachment.
  weatherVfx.setOcclusionQuery((wx, wz) => {
    const roofY = streamer.queryOccluderTop(wx, wz);
    const groundY = handle.heightAt(wx, wz);
    if (groundY === undefined) return roofY;
    return roofY > groundY ? roofY : groundY;
  });
  rollback.length = 0;
  try {
    parent.add(root);
    lighting.attachPointShadows(scene);
    bindWorldRootPom(root, root, { quality, sunElevation });
    bindChunkWaterMeshes(horizon, waterMeshes, null, adoptExportedConfig);
    syncWaterBinding();
    (sceneUd.__ashfoxBeforeRender ??= []).push(beforeRenderHook);
    if (worldOpts?.enableAtmosphere ?? Boolean(initRenderer)) {
      handle.attachAtmosphere(initRenderer, worldOpts?.camera ?? runtimeCamera);
    }
    return handle;
  } catch (err) {
    handle.dispose();
    throw err;
  }
}

/** Loads the `npcs/<archetype>.*` sidecars for residents, animals and vehicles, failing closed. */
async function loadWorldNpcs(
  manifest: AshfoxWorldManifest,
  worldUrl: string | undefined,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
): Promise<AshfoxWorldNpcKit | undefined> {
  const life = manifest.worldState?.life;
  const ids = worldLifeModels(life);
  if (!ids.length) return undefined;
  if (!fetchFn) throw new Error('Missing fetchFn to load world NPC sidecars');
  return loadWorldNpcKit(ids, {
    resolve: (path) => resolveRelUrl(path, worldUrl),
    fetchFn,
    acquire: (url) => templates.acquire(url),
    release: (template, url) => {
      templates.release(template);
      templates.invalidate(url);
    },
  });
}

export function createWorldLoader(
  pool: AmbiencePool | undefined,
  opts: {
    readonly scene: THREE.Scene;
    readonly manifest?: AshfoxManifest;
    readonly manifestUrl?: string;
    readonly renderer?: THREE.WebGLRenderer;
    readonly camera?: THREE.Camera;
    readonly quality?: LookQualityTier;
  },
  getManifest: () => Promise<AshfoxManifest>,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
  worlds: Set<AshfoxWorldHandle>,
  isDisposed: () => boolean,
) {
  return async (
    idOrUrl: string,
    worldOpts?: AshfoxWorldLoadOptions,
  ): Promise<AshfoxWorldHandle> => {
    if (isDisposed()) throw new Error('Ashfox runtime disposed');
    let worldUrl: string | undefined = worldOpts?.manifest ? undefined : idOrUrl;
    if (!worldOpts?.manifest) {
      const manifest = opts.manifest || opts.manifestUrl ? await getManifest() : null;
      if (manifest) {
        const base = manifest.baseUrl ?? opts.manifestUrl;
        const entry = manifest.assets.find(
          (a) => a.kind === 'world' && (a.id === idOrUrl || a.id === `world.${idOrUrl}`),
        );
        if (entry?.meta) worldUrl = resolveRelUrl(entry.meta, base);
      }
    }
    let rawManifest: unknown = worldOpts?.manifest;
    if (!rawManifest) {
      if (!worldUrl || !fetchFn) throw new Error('Missing fetchFn or worldManifest to load world');
      const res = await fetchFn(worldUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rawManifest = await res.json();
    }
    // Sections beyond the wire envelope are typed by the SDK view, not re-validated here.
    const worldManifest = readWorldManifest(rawManifest) as AshfoxWorldManifest;
    if (!worldManifest.horizonFile) throw new Error('World manifest has no horizonFile');
    const horizonUrl = resolveRelUrl(worldManifest.horizonFile, worldUrl);
    const horizonTpl = await templates.acquire(horizonUrl);
    let canopyTpl: AshfoxTemplate | undefined;
    let npcs: AshfoxWorldNpcKit | undefined;
    const canopyUrl = worldManifest.canopyFile
      ? resolveRelUrl(worldManifest.canopyFile, worldUrl)
      : undefined;
    let released = false;
    const releaseTemplates = (): void => {
      if (released) return;
      released = true;
      npcs?.release();
      templates.release(horizonTpl);
      templates.invalidate(horizonUrl);
      if (canopyTpl) {
        templates.release(canopyTpl);
        if (canopyUrl) templates.invalidate(canopyUrl);
      }
    };
    let handle: AshfoxWorldHandle | undefined;
    const rollback: (() => void)[] = [];
    try {
      if (canopyUrl) canopyTpl = await templates.acquire(canopyUrl);
      npcs = await loadWorldNpcs(worldManifest, worldUrl, templates, fetchFn);
      const ambience = await createWorldAmbience(
        pool,
        worldManifest.ambience,
        worldOpts?.quality ?? opts.quality ?? 'balanced',
      );
      if (ambience) rollback.push(ambience.dispose);
      if (isDisposed()) throw new Error('Ashfox runtime disposed');
      handle = createWorldHandle(
        ambience,
        worldManifest,
        worldUrl,
        templates,
        fetchFn,
        opts.scene,
        worldOpts?.parent ?? opts.scene,
        horizonTpl,
        canopyTpl,
        npcs,
        worldOpts?.streamSidecars !== false,
        worldOpts?.quality || !opts.quality ? worldOpts : { ...worldOpts, quality: opts.quality },
        opts.renderer,
        opts.camera,
        rollback,
        releaseTemplates,
        () => {
          if (handle) worlds.delete(handle);
        },
      );
      worlds.add(handle);
      return handle;
    } catch (err) {
      for (const dispose of rollback.reverse()) dispose();
      releaseTemplates();
      throw err;
    }
  };
}
