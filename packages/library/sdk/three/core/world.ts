import * as THREE from 'three';
import { ASHFOX_WATER_COMPOSITE_LAYER, WORLD_WATER_DEFAULT_SETTINGS } from '../../spec/water';
import { DEFAULT_WETNESS_STATE, WETNESS_DYNAMICS, WetnessController } from '../../spec/wetness';
import { cloneAshfoxScene, type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import { threeAdapter } from './adapter';
import { applyWorldLens, setWorldCamera, readWorldQuality } from './worldIntent';
import type { ResolvedCamera } from '../../spec/camera';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { readWorldManifest } from '../../spec/worldManifest';
import { resolveRelUrl } from './helpers';
import type { AshfoxManifest } from './types';
import { syncWaterEnvUniforms } from './worldWaterMount';
import { createAshfoxWorldAtmosphere } from './worldAtmo';
import {
  bindChunkWaterMeshes,
  deduplicateWorldMaterials,
  floraCoverage,
  initPartTextures,
  readMeshWaterConfig,
  registerWaterPostEntries,
  releaseFloraDepthMaterials,
  resolveWaterBody,
  unregisterWaterPostEntries,
} from './worldFlora';
import { worldModelBindings } from '../../spec/lifeModels';
import { WEATHER_TUNING } from '../../spec/ambient';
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
  AshfoxWorldSettlementPlacement,
  AshfoxWorldStateMeta,
} from './worldTypes';
import {
  applyWaterUniformConfig,
  createAshfoxWaterMaterial,
  waterMaterialForGeometry,
  extractWaterRippleMap,
} from './worldWater';
import { createAshfoxUnderwaterController } from './worldUnderwater';
import { updateWorldPomQuality } from './worldPomTier';
import { bindWorldRootPom } from './worldWaterPom';
import { createWorldAmbience } from './worldAmbience';
import type { AmbiencePool } from './soundPool';

const ENTITY_WORLD_OWNERS = new WeakMap<THREE.Object3D, AshfoxWorldHandle>();
const INTERIOR_PROP_CULL_M = 64;

interface WorldInteriorPropRef {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly cullDistSq: number;
}

function hasIndexedMesh(root: THREE.Object3D): boolean {
  let found = false;
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.index) found = true;
  });
  return found;
}

function collectTopInteriorNodes(obj: THREE.Object3D, out: THREE.Object3D[]): void {
  if ((obj.userData as { ashfoxRole?: string } | undefined)?.ashfoxRole === 'interior_props') {
    out.push(obj);
    return;
  }
  for (let i = 0; i < obj.children.length; i += 1) collectTopInteriorNodes(obj.children[i]!, out);
}

function mountSettlementInteriors(
  manifest: AshfoxWorldManifest,
  structureTemplates: ReadonlyMap<string, AshfoxTemplate>,
  root: THREE.Group,
  renderer: THREE.WebGLRenderer | undefined,
  quality: LookQualityTier,
  sunElevation: { value: number },
): readonly WorldInteriorPropRef[] {
  if (structureTemplates.size === 0 || !manifest.settlements?.length) return [];
  const placements: AshfoxWorldSettlementPlacement[] = [];
  for (const s of manifest.settlements) {
    if (s.placements) placements.push(...s.placements);
  }
  if (placements.length === 0) return [];
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const refs: WorldInteriorPropRef[] = [];
  for (const p of placements) {
    const tpl = structureTemplates.get(p.structure);
    if (!tpl) continue;
    const nodes: THREE.Object3D[] = [];
    collectTopInteriorNodes(tpl.scene, nodes);
    if (nodes.length === 0) continue;
    const holder = new THREE.Group();
    holder.name = `structure_${p.alias ?? p.structure}`;
    holder.position.set(p.position[0], p.position[1], p.position[2]);
    holder.rotation.y = THREE.MathUtils.degToRad(p.facingDeg);
    if (p.alias) holder.userData.placement = p.alias;
    for (const node of nodes) holder.add(cloneAshfoxScene(node));
    group.add(holder);
    holder.updateMatrixWorld(true);
    holder.traverse((obj) => {
      if ((obj.userData as { ashfoxRole?: string } | undefined)?.ashfoxRole !== 'interior_props')
        return;
      const ud = obj.userData as { cullDistanceM?: number; ashfoxCastShadow?: boolean };
      ud.ashfoxCastShadow = true;
      const rawDist =
        typeof ud.cullDistanceM === 'number' ? ud.cullDistanceM : INTERIOR_PROP_CULL_M;
      const dist = rawDist > 0 ? Math.min(INTERIOR_PROP_CULL_M, rawDist) : INTERIOR_PROP_CULL_M;
      refs.push({ obj, pos: obj.getWorldPosition(new THREE.Vector3()), cullDistSq: dist * dist });
      obj.traverse((sub) => {
        const mesh = sub as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.ashfoxCastShadow = true;
      });
    });
  }
  if (group.children.length > 0) {
    bindWorldRootPom(group, root, { quality, sunElevation });
    deduplicateWorldMaterials(group, root);
    initPartTextures(group, renderer, root);
    root.add(group);
  }
  return refs;
}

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
  horizonTpl: AshfoxTemplate | undefined,
  canopyTpl: AshfoxTemplate | undefined,
  npcs: AshfoxWorldNpcKit | undefined,
  structureTemplates: ReadonlyMap<string, AshfoxTemplate>,
  streamSidecars: boolean,
  worldOpts: AshfoxWorldLoadOptions & { readonly quality: LookQualityTier },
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
    ...(manifest.edge ? { edge: manifest.edge } : {}),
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
  let quality = worldOpts.quality;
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
  const horizon: THREE.Object3D = horizonTpl
    ? cloneAshfoxScene(horizonTpl.scene)
    : new THREE.Group();
  horizon.name = 'world_horizon';
  horizon.userData.ashfoxRole = 'horizon';
  const horizonTiles = hasIndexedMesh(horizon) ? bindHorizonTiles(horizon, manifest) : null;
  if (horizonTiles) {
    rollback.push(() => horizonTiles.dispose());
    horizonTiles.refresh(new Set());
  }
  root.add(horizon);
  const canopy = canopyTpl ? cloneAshfoxScene(canopyTpl.scene) : undefined;
  if (canopy) {
    canopy.name = 'world_canopy';
    canopy.userData.ashfoxRole = 'canopy_mist';
    canopy.userData.ashfoxCastShadow = false;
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
    worldState: manifest.worldState,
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
    {
      readonly surface: THREE.ShaderMaterial;
      readonly variants: Map<string, THREE.ShaderMaterial>;
    }
  >();
  let customWaterMat: THREE.Material | null = null;
  const waterTime = new WorldFrameClock();
  const dynamicEntities = new Set<THREE.Object3D>();
  const underwater = createAshfoxUnderwaterController(undefined, {
    minX: -half,
    minZ: -half,
    maxX: half,
    maxZ: half,
  });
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
      if (underwater.refreshMeshes(waterMeshes, manifest.seaLevel)) {
        atmosphere?.setShoreGrid(waterMeshes.size > 0 ? underwater.getWaterGrid() : null);
      }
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
      surface.uniforms.uTime!.value = waterTime.value;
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
    if (underwater.refreshMeshes(waterMeshes, manifest.seaLevel)) {
      atmosphere?.setShoreGrid(waterMeshes.size > 0 ? underwater.getWaterGrid() : null);
    }
  };

  let activeTime = manifest.worldState?.defaultStage ?? '';
  const profiles = new Map(manifest.worldState?.weatherPresets.map((w) => [w.preset, w]));
  let activeProfile = manifest.worldState?.weatherPresets[0];
  const maxWind = Math.max(
    1,
    ...(manifest.worldState?.weatherPresets.map((w) => w.windSpeed) ?? []),
  );
  const floraEnvironment = {
    windSpeed: activeProfile?.windSpeed ?? 0,
    sunColor: { value: new THREE.Color(1, 1, 1) },
    alphaToCoverage: false,
  };
  const sunElevation = {
    value: activeTime === 'night' ? 0 : floraSunDirUniform.value.y,
  };
  const windVec = {
    x: floraEnvironment.windSpeed * WEATHER_TUNING.windDirX,
    z: floraEnvironment.windSpeed * WEATHER_TUNING.windDirZ,
  };
  let disposed = false;
  let stillLodHeld = false;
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
      syncWaterEnvUniforms(entry.surface, env);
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
      const st = activeWorldState()?.timeStages.find((s) => s.stage === activeTime);
      const mult = effectiveFogMult(camera ?? attachedCamera);
      appliedFogMult = mult;
      if (st && (activeTime !== activeWorldState()?.defaultStage || mult !== 1)) {
        atmosphere.setStage(st, {
          weatherMultiplier: mult,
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

  let appliedFogMult = activeProfile?.fogMultiplier ?? 1;
  const activeWorldState = (): AshfoxWorldStateMeta | undefined =>
    (root.userData.worldMeta as { worldState?: AshfoxWorldStateMeta } | undefined)?.worldState ??
    manifest.worldState;
  const effectiveFogMult = (cam?: THREE.Camera): number => {
    const mult = activeProfile?.fogMultiplier ?? 1;
    if (mult === 1 || !cam) return mult;
    return handle.queryWetExposureAt(cam.position.x, cam.position.y, cam.position.z) <= 0
      ? 1
      : mult;
  };
  const applyAtmo = (bake = false, cam?: THREE.Camera): void => {
    const st = activeWorldState()?.timeStages.find((s) => s.stage === activeTime);
    if (!st) return;
    const mult = effectiveFogMult(cam ?? attachedCamera);
    appliedFogMult = mult;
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
    signal: worldOpts.signal,
    now: worldOpts.now,
    scene,
    root,
    waterMeshes,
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
      horizonTiles?.refresh(loadedKeys);
      weatherVfx.markOcclusionDirty();
    },
    isDisposed: () => disposed,
    bindWindowMaterials: lighting.bindWindows,
    unbindWindowMaterials: lighting.unbindWindows,
    get quality() {
      return quality;
    },
  });
  const interiorProps = mountSettlementInteriors(
    manifest,
    structureTemplates,
    root,
    initRenderer,
    quality,
    sunElevation,
  );
  const updateInteriorProps = (camera?: THREE.Camera): void => {
    if (!camera || interiorProps.length === 0) return;
    const pos = camera.position;
    for (let i = 0; i < interiorProps.length; i += 1) {
      const p = interiorProps[i]!;
      p.obj.visible = p.pos.distanceToSquared(pos) <= p.cullDistSq;
    }
  };

  const updateWater = (dt: number): void => {
    if (disposed || !(dt > 0)) return;
    waterTime.advance(dt);
    floraTimeUniform.advance(dt);
    if (!customWaterMat && ownedWaterMats.size > 0) {
      const t = waterTime.value;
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

  const syncCameraSubterranean = (camera: THREE.Camera): void => {
    let subFactor = 0;
    if (hasLoadedChunks) {
      const halfSz = manifest.size * 0.5;
      const cx = Math.floor((camera.position.x + halfSz) / manifest.chunkSize);
      const cz = Math.floor((camera.position.z + halfSz) / manifest.chunkSize);
      const chunkKey = cameraChunkKeys.get(cx)?.get(cz);
      const camChunk = chunkKey === undefined ? undefined : streamer.loaded.get(chunkKey)?.handle;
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
  };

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
      return activeProfile?.preset ?? '';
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
      quality = readWorldQuality(tier);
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
      const hit = activeWorldState()?.timeStages.find((s) => s.stage === stage);
      if (!hit) return undefined;
      if (activeTime === stage) return hit;
      activeTime = stage;
      sunElevation.value = stage === 'night' ? 0 : floraSunDirUniform.value.y;
      lighting.setStage(stage);
      applyAtmo(true);
      return hit;
    },
    setWeather(preset) {
      const hit =
        profiles.get(preset) ?? activeWorldState()?.weatherPresets.find((w) => w.preset === preset);
      if (!hit) return undefined;
      activeProfile = hit;
      weatherVfx.setProfile(hit);
      floraEnvironment.windSpeed = hit.windSpeed;
      windVec.x = floraEnvironment.windSpeed * WEATHER_TUNING.windDirX;
      windVec.z = floraEnvironment.windSpeed * WEATHER_TUNING.windDirZ;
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
      if (stillLodHeld) {
        stillLodHeld = false;
        root.traverse((obj) => {
          if (obj instanceof THREE.LOD) obj.autoUpdate = true;
        });
      }
      if (activeCamera) applyWorldLens(camera, activeCamera);
      updateWater(dt);
      const uw = underwater.updateUnderwater(scene, camera, activeWaterMats, underwaterClarity);
      const ud = scene.userData as { __ashfoxUnderwater?: number };
      ud.__ashfoxUnderwater = uw;
      if (camera) {
        updateInteriorProps(camera);
        if (effectiveFogMult(camera) !== appliedFogMult) applyAtmo(false, camera);
        syncCameraSubterranean(camera);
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
        activeProfile?.precipKind,
      );
      life.update(
        dt,
        activeTime,
        windVec,
        camera?.position,
        camera,
        atmosphere?.getSkyColor(),
        activeProfile?.preset ?? '',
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
    updateStill(camera, time = 1) {
      if (disposed) return;
      if (activeCamera) applyWorldLens(camera, activeCamera);
      stillLodHeld = true;
      root.traverse((obj) => {
        if (obj instanceof THREE.LOD) {
          obj.autoUpdate = false;
          obj.levels.forEach((lv, i) => {
            lv.object.visible = i === 0;
          });
        }
      });
      waterTime.value = 0;
      floraTimeUniform.value = 0;
      life.reset();
      weatherVfx.reset();
      lighting.reset();
      updateWater(time);
      updateInteriorProps(camera);
      const uw = underwater.updateUnderwater(scene, camera, activeWaterMats, underwaterClarity);
      (scene.userData as { __ashfoxUnderwater?: number }).__ashfoxUnderwater = uw;
      if (effectiveFogMult(camera) !== appliedFogMult) applyAtmo(false, camera);
      syncCameraSubterranean(camera);
      if (atmosphere?.isActive()) atmosphere.updateStill(camera);
      else {
        atmosphere?.syncWetness();
        lighting.update(camera, 0);
      }
      weatherVfx.update(
        time,
        activeTime,
        windVec,
        camera,
        atmosphere?.getSkyColor(),
        activeProfile?.precipKind,
      );
      life.update(
        time,
        activeTime,
        windVec,
        camera.position,
        camera,
        atmosphere?.getSkyColor(),
        activeProfile?.preset ?? '',
      );
      syncWaterAtmo();
      const wetState = wetness.getState();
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
      releaseFloraDepthMaterials(floraTimeUniform);
      horizon.removeFromParent();
      horizonTiles?.dispose();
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
  const ids = worldModelBindings(life);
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
    const { quality: initial = 'balanced' } = opts;
    const { quality: requested = initial } = worldOpts ?? {};
    const quality = readWorldQuality(requested);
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
    const signal = worldOpts?.signal;
    const checkAborted = (): void => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    };
    checkAborted();
    const scopedFetch: typeof fetch | undefined =
      fetchFn && signal ? (input, init) => fetchFn(input, { ...init, signal }) : fetchFn;
    let rawManifest: unknown = worldOpts?.manifest;
    if (!rawManifest) {
      if (!worldUrl || !scopedFetch)
        throw new Error('Missing fetchFn or worldManifest to load world');
      const res = await scopedFetch(worldUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rawManifest = await res.json();
    }
    checkAborted();
    // Sections beyond the wire envelope are typed by the SDK view, not re-validated here.
    const worldManifest = readWorldManifest(rawManifest) as AshfoxWorldManifest;
    const horizonUrl = worldManifest.horizonFile
      ? resolveRelUrl(worldManifest.horizonFile, worldUrl)
      : undefined;
    let horizonTpl: AshfoxTemplate | undefined;
    let canopyTpl: AshfoxTemplate | undefined;
    let npcs: AshfoxWorldNpcKit | undefined;
    const structureTemplates = new Map<
      string,
      { readonly url: string; readonly tpl: AshfoxTemplate }
    >();
    const canopyUrl = worldManifest.canopyFile
      ? resolveRelUrl(worldManifest.canopyFile, worldUrl)
      : undefined;
    let released = false;
    const releaseTemplates = (): void => {
      if (released) return;
      released = true;
      npcs?.release();
      if (horizonTpl) {
        templates.release(horizonTpl);
        if (horizonUrl) templates.invalidate(horizonUrl);
      }
      if (canopyTpl) {
        templates.release(canopyTpl);
        if (canopyUrl) templates.invalidate(canopyUrl);
      }
      for (const { url, tpl } of structureTemplates.values()) {
        templates.release(tpl);
        templates.invalidate(url);
      }
      structureTemplates.clear();
    };
    let handle: AshfoxWorldHandle | undefined;
    const rollback: (() => void)[] = [];
    try {
      if (horizonUrl) {
        horizonTpl = await templates.acquire(horizonUrl);
        checkAborted();
      }
      if (canopyUrl) {
        canopyTpl = await templates.acquire(canopyUrl);
        checkAborted();
      }
      if (worldOpts?.structures && worldManifest.settlements?.length) {
        const ids = [
          ...new Set(
            worldManifest.settlements.flatMap((s) => s.placements?.map((p) => p.structure) ?? []),
          ),
        ].filter((id) => worldOpts.structures?.[id]);
        await Promise.all(
          ids.map(async (id) => {
            const url = resolveRelUrl(worldOpts.structures![id]!, worldUrl);
            const tpl = await templates.acquire(url);
            structureTemplates.set(id, { url, tpl });
          }),
        );
        checkAborted();
      }
      npcs = await loadWorldNpcs(worldManifest, worldUrl, templates, scopedFetch);
      checkAborted();
      const ambience = await createWorldAmbience(pool, worldManifest.ambience, quality);
      if (ambience) rollback.push(ambience.dispose);
      checkAborted();
      if (isDisposed()) throw new Error('Ashfox runtime disposed');
      const mountedTemplates = new Map(
        [...structureTemplates.entries()].map(([id, { tpl }]) => [id, tpl]),
      );
      handle = createWorldHandle(
        ambience,
        worldManifest,
        worldUrl,
        templates,
        scopedFetch,
        opts.scene,
        worldOpts?.parent ?? opts.scene,
        horizonTpl,
        canopyTpl,
        npcs,
        mountedTemplates,
        worldOpts?.streamSidecars !== false,
        { ...worldOpts, quality },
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
