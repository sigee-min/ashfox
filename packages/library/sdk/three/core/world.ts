import * as THREE from 'three';
import { DEFAULT_WETNESS_STATE, WetnessController } from '../../spec/wetness';
import { cloneAshfoxScene, type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import { applyWorldLens, setWorldCamera, readWorldQuality } from './worldIntent';
import type { ResolvedCamera } from '../../spec/camera';
import type { LookQualityTier } from '../../spec/look';
import { readWorldManifest } from '../../spec/worldManifest';
import { collectRootMeshes, resolveRelUrl } from './helpers';
import type { AshfoxManifest } from './types';
import { bindChunkWaterMeshes, createWaterSurfaceRegistry } from './worldWaterMount';
import { createAshfoxWorldAtmosphere } from './worldAtmo';
import {
  deduplicateWorldMaterials,
  initPartTextures,
  releaseFloraDepthMaterials,
} from './worldFlora';
import { worldModelBindings } from '../../spec/lifeModels';
import { WEATHER_TUNING } from '../../spec/ambient';
import { createWorldLifeController } from './worldLife';
import { createWorldParticleBudget } from './worldParticles';
import { WorldFrameClock } from './worldFrame';
import { loadWorldNpcKit, type AshfoxWorldNpcKit } from './worldLifeNpcs';
import { createWorldLighting } from './worldLights';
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
  AshfoxWorldAtmosphere,
  AshfoxWorldChunkHandle,
  AshfoxWorldHandle,
  AshfoxWorldLoadOptions,
  AshfoxWorldManifest,
  AshfoxWorldSettlementPlacement,
  AshfoxWorldStateMeta,
} from './worldTypes';
import { updateWorldPomQuality } from './worldPomTier';
import { bindWorldRootPom } from './worldWaterPom';
import { createWorldAmbience } from './worldAmbience';
import type { AmbiencePool } from './soundPool';
import {
  createPhase2FrameController,
  type Phase2ProducerBundle,
  type Phase2SunCloudInput,
  type Phase2VoxelGiChunkInput,
} from './temporalCamera/frameBindings';
import { LOOK_QUALITY_TIERS } from '../../spec/look';

const ENTITY_WORLD_OWNERS = new WeakMap<THREE.Object3D, AshfoxWorldHandle>();
const INTERIOR_PROP_CULL_M = 64;

interface WorldInteriorPropRef {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly cullDistSq: number;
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
  const collectTop = (obj: THREE.Object3D, out: THREE.Object3D[]): void => {
    if ((obj.userData as { ashfoxRole?: string } | undefined)?.ashfoxRole === 'interior_props') {
      out.push(obj);
      return;
    }
    for (let i = 0; i < obj.children.length; i += 1) collectTop(obj.children[i]!, out);
  };
  for (const p of placements) {
    const tpl = structureTemplates.get(p.structure);
    if (!tpl) continue;
    const nodes: THREE.Object3D[] = [];
    collectTop(tpl.scene, nodes);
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
    const meshes = collectRootMeshes(group);
    bindWorldRootPom(group, root, { quality, sunElevation }, meshes);
    deduplicateWorldMaterials(group, root, meshes);
    initPartTextures(group, renderer, root, meshes);
    root.add(group);
  }
  return refs;
}

function computeWeatherHeightRange(manifest: AshfoxWorldManifest): readonly [number, number] {
  let [minY, maxY] = [manifest.heightMin, manifest.heightMax];
  const expand = (lo: number | undefined, hi: number | undefined): void => {
    if (lo !== undefined && Number.isFinite(lo) && lo < minY) minY = lo;
    if (hi !== undefined && Number.isFinite(hi) && hi > maxY) maxY = hi;
  };
  for (const chunk of manifest.chunks) {
    expand(chunk.boundsMin?.[1], chunk.boundsMax?.[1]);
    for (const c of chunk.boxColliders ?? []) {
      if (c.kind === 'structure' || c.kind === 'overhang' || c.kind === 'bridge')
        expand(c.min[1], c.max[1]);
    }
  }
  return [minY, Math.max(minY + 1, maxY)];
}

const disposeMap = <T extends { dispose(): void }>(map: Map<unknown, T> | undefined): void => {
  if (!map) return;
  for (const v of map.values()) v.dispose();
  map.clear();
};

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
  const wetness = new WetnessController(DEFAULT_WETNESS_STATE);
  const horizon: THREE.Object3D = horizonTpl
    ? cloneAshfoxScene(horizonTpl.scene)
    : new THREE.Group();
  horizon.name = 'world_horizon';
  horizon.userData.ashfoxRole = 'horizon';
  let horizonIndexed = false;
  horizon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.index) horizonIndexed = true;
  });
  const horizonTiles = horizonIndexed ? bindHorizonTiles(horizon, manifest) : null;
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

  let atmosphere: AshfoxWorldAtmosphere | undefined;
  let producers: Phase2ProducerBundle | undefined;
  const sunCloudScratch: { -readonly [K in keyof Phase2SunCloudInput]: Phase2SunCloudInput[K] } = {
    altitudeM: 220,
    coverage: 0,
    density: 0,
    storm: 0,
    clockS: 0,
    windScaleX: 1,
    windScaleZ: 1,
    cloudLayers: LOOK_QUALITY_TIERS[quality].cloudLayers,
  };
  const sceneUd = scene.userData as {
    __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void>;
    __ashfoxPhase2Producers?: Phase2ProducerBundle;
  };
  const readGiBytes = async (relPath: string): Promise<Uint8Array | undefined> => {
    if (!fetchFn) return undefined;
    const res = await fetchFn(resolveRelUrl(relPath, worldBaseUrl), { signal: worldOpts.signal });
    if (!res.ok) return undefined;
    return new Uint8Array(await res.arrayBuffer());
  };
  const toGiChunkInput = (chunk: AshfoxWorldChunkHandle): Phase2VoxelGiChunkInput => {
    chunk.root.updateWorldMatrix(true, false);
    const metaView = chunk.meta as { readonly giBinPath?: string };
    return {
      key: `${chunk.cx}_${chunk.cz}`,
      cx: chunk.cx,
      cz: chunk.cz,
      boundsMin: chunk.meta.boundsMin,
      boundsMax: chunk.meta.boundsMax,
      root: chunk.root,
      meta: chunk.meta,
      worldMatrix: chunk.root.matrixWorld.clone(),
      ...(metaView.giBinPath !== undefined ? { giBinPath: metaView.giBinPath } : {}),
      readBytes: readGiBytes,
      resolveResourceUrl: (relPath) => resolveRelUrl(relPath, worldBaseUrl),
      ...(fetchFn ? { fetchFn } : {}),
      ...(worldOpts.signal ? { signal: worldOpts.signal } : {}),
    };
  };
  const getResidentGiChunks = (): readonly Phase2VoxelGiChunkInput[] => {
    const out: Phase2VoxelGiChunkInput[] = [];
    for (const entry of streamer.loaded.values()) out.push(toGiChunkInput(entry.handle));
    return out;
  };
  const ensureProducers = (renderer?: THREE.WebGLRenderer): Phase2ProducerBundle => {
    if (!producers) {
      producers = createPhase2FrameController({
        root,
        renderer: renderer ?? initRenderer,
        tier: quality,
        getResidentChunks: getResidentGiChunks,
      });
      sceneUd.__ashfoxPhase2Producers = producers;
    }
    return producers;
  };
  const syncProducersAtmo = (): void => {
    if (!producers?.sunVisibility || !atmosphere) return;
    const env = atmosphere.getWaterEnv();
    sunCloudScratch.coverage = env.cloudCoverage ?? 0;
    sunCloudScratch.density = env.cloudDensity ?? 0;
    sunCloudScratch.storm = activeProfile?.precipIntensity ?? 0;
    sunCloudScratch.clockS = floraTimeUniform.value;
    sunCloudScratch.cloudLayers = LOOK_QUALITY_TIERS[quality].cloudLayers;
    producers.updateAtmosphere(
      null,
      atmosphere.getSunDirection(),
      atmosphere.getSunColor(),
      env.daylight,
      sunCloudScratch,
      initRenderer,
    );
  };
  const water = createWaterSurfaceRegistry({
    seaLevel: manifest.seaLevel,
    waterBodies: manifest.water,
    worldFlowSpeed: manifest.waterFlowSpeed,
    quality,
    gridBounds: { minX: -half, minZ: -half, maxX: half, maxZ: half },
    onShoreGridChange: (hasWater) =>
      atmosphere?.setShoreGrid(hasWater ? water.underwater.getWaterGrid() : null),
  });
  rollback.push(() => water.dispose(scene));
  const dynamicEntities = new Set<THREE.Object3D>();
  const floraTimeUniform = new WorldFrameClock();
  const floraSunDirUniform = {
    value: new THREE.Vector3(0.45, 0.78, -0.42).normalize(),
  };
  const floraClones = new Map<THREE.Material, THREE.Material>();

  const activeWorldState = (): AshfoxWorldStateMeta | undefined =>
    (root.userData.worldMeta as { worldState?: AshfoxWorldStateMeta } | undefined)?.worldState ??
    manifest.worldState;
  const activeWeatherPresets = () => activeWorldState()?.weatherPresets ?? [];
  let activeTime = activeWorldState()?.defaultStage ?? '';
  let activeProfile = activeWeatherPresets()[0];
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
  const syncWaterAtmo = (wetOnly = false): void => {
    const wet = wetness.getState();
    water.syncWetness(wet.rainIntensity, wet.surfaceWetness, wetness.getRippleTime());
    if (wetOnly || !atmosphere) return;
    floraSunDirUniform.value.copy(atmosphere.getSunDirection());
    sunElevation.value = activeTime === 'night' ? 0 : floraSunDirUniform.value.y;
    floraEnvironment.sunColor.value.copy(atmosphere.getSunColor());
    water.syncEnv(atmosphere.getWaterEnv());
  };
  let initRenderer = worldOpts?.renderer ?? runtimeRenderer;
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
      atmosphere.setShoreGrid(water.meshes.size > 0 ? water.underwater.getWaterGrid() : null);
      for (const entity of dynamicEntities) {
        prepareDynamicEntityWetExposure(entity);
        atmosphere.prepareRoot(entity);
      }
      const st = activeWorldState()?.timeStages.find((s) => s.stage === activeTime);
      const mult = effectiveFogMult(camera ?? attachedCamera);
      appliedFogMult = mult;
      if (st && (activeTime !== activeWorldState()?.defaultStage || mult !== 1)) {
        atmosphere.setStage(st, { weatherMultiplier: mult, bake: true });
      }
    }
    syncWaterAtmo();
    ensureProducers(renderer);
    syncProducersAtmo();
    return atmosphere;
  };
  const beforeRenderHook = (r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera): void => {
    if (disposed) return;
    lighting.renderPointShadows(r, s, c);
    water.updateUnderwater(s, c, true);
  };

  let appliedFogMult = activeProfile?.fogMultiplier ?? 1;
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
    waterMeshes: water.meshes,
    floraTimeUniform,
    floraSunDirUniform,
    floraClones,
    floraEnvironment,
    sunElevation,
    streamSidecars,
    getRenderer: () => initRenderer,
    getAtmosphere: () => atmosphere,
    adoptExportedConfig: water.adoptExportedConfig,
    onCommitBatch: (loadedKeys) => {
      hasLoadedChunks = loadedKeys.size > 0;
      water.syncBinding();
      syncWaterAtmo();
      horizonTiles?.refresh(loadedKeys);
      weatherVfx.markOcclusionDirty();
    },
    onChunkCommit: (chunk) => {
      producers?.onChunkCommit(toGiChunkInput(chunk));
    },
    onChunkUnload: (_cx, _cz, key) => {
      producers?.onChunkUnload(key);
    },
    isDisposed: () => disposed,
    bindWindowMaterials: lighting.bindWindows,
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
  const updateWater = (dt: number): void => {
    if (disposed || !(dt > 0)) return;
    water.advanceTime(dt);
    floraTimeUniform.advance(dt);
  };

  const syncFrameVisuals = (dt: number, camera: THREE.Camera | undefined, still: boolean): void => {
    if (activeCamera) applyWorldLens(camera, activeCamera);
    updateWater(dt);
    water.updateUnderwater(scene, camera);
    if (camera) {
      for (let i = 0; i < interiorProps.length; i += 1) {
        const p = interiorProps[i]!;
        p.obj.visible = p.pos.distanceToSquared(camera.position) <= p.cullDistSq;
      }
      if (effectiveFogMult(camera) !== appliedFogMult) applyAtmo(false, camera);
      const subFactor = hasLoadedChunks
        ? computeSubterraneanCameraFactor(
            streamer.chunkAt(camera.position.x, camera.position.z),
            manifest,
            camera.position.x,
            camera.position.y,
            camera.position.z,
          )
        : 0;
      atmosphere?.setSubterraneanFactor(subFactor);
      water.setSubterraneanFactor(subFactor);
    }
    if (!still) wetness.update(dt);
    if (atmosphere?.isActive()) {
      if (still && camera) atmosphere.updateStill(camera);
      else atmosphere.update(camera, dt);
    } else {
      atmosphere?.syncWetness();
      lighting.update(camera, still ? 0 : dt);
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
    syncWaterAtmo(!still);
    syncProducersAtmo();
    const wetState = wetness.getState();
    if (!still && ambience) {
      let maxWind = 1;
      for (const w of activeWeatherPresets()) if (w.windSpeed > maxWind) maxWind = w.windSpeed;
      ambience.update(
        camera ?? worldOpts?.camera ?? runtimeCamera,
        activeTime,
        wetState.rainIntensity,
        floraEnvironment.windSpeed / maxWind,
      );
    }
    if (wetState.surfaceWetness > 0 || wetState.rainIntensity > 0) {
      syncDynamicLifeWetExposure(life.group, handle.queryWetExposureAt);
    }
    for (const entity of dynamicEntities) {
      syncDynamicEntityWetExposure(entity, handle.queryWetExposureAt);
    }
  };

  const wetQueryPosition = new THREE.Vector3();
  const setLodAutoUpdate = (auto: boolean): void => {
    root.traverse((obj) => {
      if (!(obj instanceof THREE.LOD)) return;
      obj.autoUpdate = auto;
      if (!auto) obj.levels.forEach((lv, i) => void (lv.object.visible = i === 0));
    });
  };
  const handle: AshfoxWorldHandle = {
    id: manifest.id,
    manifest,
    root,
    horizon,
    ...(canopy && { canopy }),
    get activeTimeStage() {
      return activeTime;
    },
    get activeWeather() {
      return activeProfile?.preset ?? '';
    },
    get atmosphere() {
      return atmosphere;
    },
    get weather() {
      return weatherVfx;
    },
    get producers() {
      return producers;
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
      atmosphere?.dispose();
      atmosphere = undefined;
      producers?.setTier(quality);
      water.setQuality(quality);
      if (attached) attachAtmosphere(initRenderer, attachedCamera, atmosphereEnabled);
    },
    setTimeStage(stage) {
      const hit = activeWorldState()?.timeStages.find((s) => s.stage === stage);
      if (!hit || activeTime === stage) return hit;
      activeTime = stage;
      sunElevation.value = stage === 'night' ? 0 : floraSunDirUniform.value.y;
      lighting.setStage(stage);
      applyAtmo(true);
      return hit;
    },
    setWeather(preset) {
      const hit = activeWeatherPresets().find((w) => w.preset === preset);
      if (!hit) return undefined;
      activeProfile = hit;
      weatherVfx.setProfile(hit);
      floraEnvironment.windSpeed = hit.windSpeed;
      windVec.x = hit.windSpeed * WEATHER_TUNING.windDirX;
      windVec.z = hit.windSpeed * WEATHER_TUNING.windDirZ;
      atmosphere?.syncWetness();
      applyAtmo();
      syncWaterAtmo(true);
      return hit;
    },
    setWetness(partial) {
      const next = wetness.setWetness(partial);
      atmosphere?.syncWetness();
      syncWaterAtmo(true);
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
      const detachEntity = (): void => {
        dynamicEntities.delete(entityRoot);
        if (ENTITY_WORLD_OWNERS.get(entityRoot) === handle) ENTITY_WORLD_OWNERS.delete(entityRoot);
        atmosphere?.releaseRoot(entityRoot);
      };
      try {
        prepareDynamicEntityWetExposure(entityRoot);
        dynamicEntities.add(entityRoot);
        atmosphere?.prepareRoot(entityRoot);
        syncDynamicEntityWetExposure(entityRoot, handle.queryWetExposureAt);
      } catch (err) {
        detachEntity();
        throw err;
      }
      let unbound = false;
      return () => {
        if (unbound) return;
        unbound = true;
        detachEntity();
      };
    },
    getActiveNightLights: () =>
      activeTime === 'night' ? (activeWorldState()?.nightLights ?? []) : [],
    getActiveSubterraneanLights: () => activeWorldState()?.subterraneanLights ?? [],
    setWaterMaterial: water.setCustomMaterial,
    updateWater,
    updateFlora: (dt) => {
      if (!disposed && dt > 0) floraTimeUniform.advance(dt);
    },
    attachAtmosphere: (renderer, camera) => attachAtmosphere(renderer, camera),
    render: (camera) => {
      if (activeCamera) applyWorldLens(camera, activeCamera);
      if (initRenderer && !disposed) {
        beforeRenderHook(initRenderer, scene, camera);
        if (producers && !producers.isDisposed()) {
          producers.syncGi(scene);
          producers.syncSun(initRenderer, scene, null);
        }
      }
      return false;
    },
    update(dt, camera) {
      if (disposed) return;
      if (stillLodHeld) {
        stillLodHeld = false;
        setLodAutoUpdate(true);
      }
      syncFrameVisuals(dt, camera, false);
    },
    updateStill(camera, time = 1) {
      if (disposed) return;
      stillLodHeld = true;
      setLodAutoUpdate(false);
      water.time.value = 0;
      floraTimeUniform.value = 0;
      life.reset();
      weatherVfx.reset();
      lighting.reset();
      syncFrameVisuals(time, camera, true);
    },
    findPath: (fromPt, toPt) => findWorldPathMultiLayer(manifest.navGraph, fromPt, toPt),
    heightAt: (wx, wz, refY) =>
      queryChunkHeightAt(streamer.chunkAt(wx, wz), manifest, wx, wz, refY),
    sampleVerticalSpanAt: (wx, wz, refY) =>
      sampleSubVerticalSpanAt(streamer.chunkAt(wx, wz), manifest, wx, wz, refY),
    isWalkableAt: (wx, wz, refY) =>
      queryChunkWalkableAt(streamer.chunkAt(wx, wz), manifest, wx, wz, refY),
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
      if (producers && sceneUd.__ashfoxPhase2Producers === producers) {
        delete sceneUd.__ashfoxPhase2Producers;
      }
      producers?.dispose();
      producers = undefined;
      water.dispose(scene);
      const rootUd = root.userData as {
        __ashfoxArrCache?: Map<string, THREE.Texture>;
        __ashfoxSharedWorldMats?: Map<string, THREE.Material>;
      };
      disposeMap(rootUd.__ashfoxArrCache);
      disposeMap(rootUd.__ashfoxSharedWorldMats);
      for (const entity of dynamicEntities) ENTITY_WORLD_OWNERS.delete(entity);
      dynamicEntities.clear();
      atmosphere?.dispose();
      atmosphere = undefined;
      disposeMap(floraClones);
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
    bindChunkWaterMeshes(horizon, water.meshes, null, water.adoptExportedConfig);
    water.syncBinding();
    (sceneUd.__ashfoxBeforeRender ??= []).push(beforeRenderHook);
    if (initRenderer) ensureProducers(initRenderer);
    if (worldOpts?.enableAtmosphere ?? Boolean(initRenderer)) {
      handle.attachAtmosphere(initRenderer, worldOpts?.camera ?? runtimeCamera);
    }
    return handle;
  } catch (err) {
    handle.dispose();
    throw err;
  }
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
    let npcs: AshfoxWorldNpcKit | undefined;
    const acquired: [string, AshfoxTemplate][] = [];
    const structureTemplates = new Map<string, AshfoxTemplate>();
    let released = false;
    const releaseTemplate = (url: string, tpl: AshfoxTemplate): void => {
      templates.release(tpl);
      templates.invalidate(url);
    };
    const releaseTemplates = (): void => {
      if (released) return;
      released = true;
      npcs?.release();
      for (const [url, tpl] of acquired) releaseTemplate(url, tpl);
      acquired.length = 0;
      structureTemplates.clear();
    };
    const acquireTracked = async (rel: string | undefined): Promise<AshfoxTemplate | undefined> => {
      if (!rel) return undefined;
      const url = resolveRelUrl(rel, worldUrl);
      const tpl = await templates.acquire(url);
      if (released) {
        releaseTemplate(url, tpl);
        return undefined;
      }
      acquired.push([url, tpl]);
      checkAborted();
      return tpl;
    };
    let handle: AshfoxWorldHandle | undefined;
    const rollback: (() => void)[] = [];
    try {
      const horizonTpl = await acquireTracked(worldManifest.horizonFile);
      const canopyTpl = await acquireTracked(worldManifest.canopyFile);
      if (worldOpts?.structures && worldManifest.settlements?.length) {
        const ids = [
          ...new Set(
            worldManifest.settlements.flatMap((s) => s.placements?.map((p) => p.structure) ?? []),
          ),
        ].filter((id) => worldOpts.structures?.[id]);
        await Promise.all(
          ids.map(async (id) => {
            const tpl = await acquireTracked(worldOpts.structures![id]!);
            if (tpl && !released) structureTemplates.set(id, tpl);
          }),
        );
      }
      const npcIds = worldModelBindings(worldManifest.worldState?.life);
      if (npcIds.length > 0) {
        if (!scopedFetch) throw new Error('Missing fetchFn to load world NPC sidecars');
        npcs = await loadWorldNpcKit(npcIds, {
          resolve: (path) => resolveRelUrl(path, worldUrl),
          fetchFn: scopedFetch,
          acquire: (url) => templates.acquire(url),
          release: (template, url) => releaseTemplate(url, template),
        });
      }
      checkAborted();
      const ambience = await createWorldAmbience(pool, worldManifest.ambience, quality);
      if (ambience) rollback.push(ambience.dispose);
      checkAborted();
      if (isDisposed()) throw new Error('Ashfox runtime disposed');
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
        structureTemplates,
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
