/**
 * A regional world in a three.js scene: it streams tiles around the camera and runs sky, water,
 * weather and light over them.
 *
 * Owner: three/core. Guarantees: the world is handed out only once its roots are drawn, what is
 * drawn covers it exactly once from then on, and dispose releases everything it made.
 */
import * as THREE from 'three';

import {
  regionalTileKey,
  type RegionalScene,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import type { LookQualityTier } from '../../spec/look';
import type { ResolvedCamera } from '../../spec/camera';
import {
  createRegionalDraw,
  createRegionalModels,
  disposeRegionalMaterial,
  regionalPlacementMatrix,
} from './regionalDraw';
import { createRegionalActors } from './regionalActors';
import { regionalFixtures, type RegionalFixtures } from './regionalFixtures';
import { createRegionalQueries, type RegionalPathResult } from './regionalQuery';
import { createRegionalBricks } from './regionalBricks';
import { createRegionalSound } from './regionalSound';
import { openRegionalSource } from './regionalSource';
import { loadRegionalTerrain } from './regionalTerrain';
import { createRegionalStream, type RegionalStreamStats } from './regionalStream';
import { createRegionalTileReader, regionalTileBytes, type RegionalTileData } from './regionalTile';
import { createPhase2FrameController } from './temporalCamera/frameBindings';
import type { Phase2AreaLightInput, Phase2ProducerBundle } from './temporalCamera/frame/contracts';
import type { createWorldAmbience } from './worldAmbience';
import { createAshfoxWorldAtmosphere } from './worldAtmo';
import { bindChunkFloraMeshes, releaseFloraDepthMaterials } from './worldFlora';
import { resolveCameraWorldPosition, WorldFrameClock } from './worldFrame';
import { applyWorldLens, readWorldQuality, setWorldCamera } from './worldIntent';
import { createWorldLighting } from './worldLights';
import {
  createWorldParticleBudget,
  createWorldParticlesController,
  type AshfoxWorldParticlesController,
} from './worldParticles';
import { syncWorldRayState } from './worldRayState';
import { updateWorldPomQuality } from './worldPomTier';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldHandle,
  AshfoxWorldLoadOptions,
  AshfoxWorldStateMeta,
} from './worldTypes';
import { createWaterSurfaceRegistry } from './worldWaterMount';
import { createWorldWeatherController } from './worldWeather';
import { prepareDynamicEntityWetExposure, syncDynamicEntityWetExposure } from './worldWetExposure';
import { DEFAULT_WETNESS_STATE, WetnessController } from '../../spec/wetness';

export interface AshfoxRegionalWorldOptions {
  /** Where `current.json` of the published world stands. */
  readonly url: string;
  readonly scene: THREE.Scene;
  readonly parent?: THREE.Object3D;
  /** Picks the compressed format of the terrain arrays and takes their upload. */
  readonly renderer: THREE.WebGLRenderer;
  /** Where the Basis transcoder stands when it is not beside the SDK module. */
  readonly transcoder?: AshfoxWorldLoadOptions['transcoder'];
  readonly camera?: THREE.Camera;
  readonly quality?: LookQualityTier;
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly ambiencePool?: Parameters<typeof createWorldAmbience>[0];
  readonly enableAtmosphere?: boolean;
  readonly lighting?: { readonly maxLights?: number; readonly shadowLights?: 0 | 1 | 2 };
}

export interface AshfoxRegionalWorldHandle extends Omit<
  AshfoxWorldHandle,
  | 'manifest'
  | 'horizon'
  | 'canopy'
  | 'loadChunk'
  | 'unloadChunk'
  | 'streamAround'
  | 'getLoadedChunks'
  | 'findPath'
  | 'zonesAt'
  | 'rollEncounter'
> {
  /** What holds for the whole world, from the scene file. */
  readonly world: RegionalScene;
  /** Loads until the view from the target stands. */
  streamAround(
    target: THREE.Camera | readonly [number, number, number],
  ): Promise<RegionalStreamStats>;
  stats(): RegionalStreamStats;
  shownTiles(): readonly RegionalTileRecord[];
  /** Over the loaded finest ground; `unavailable` where it does not tell. */
  findPath(
    from: Parameters<AshfoxWorldHandle['findPath']>[0],
    to: Parameters<AshfoxWorldHandle['findPath']>[1],
  ): RegionalPathResult;
}

/** Blocks of distance for each tick a tile may be off, before it gives way to its children. */
const REACH: Record<LookQualityTier, number> = { mobile: 4, balanced: 6, high: 8, ultra: 10 };
const RESIDENT_MB: Record<LookQualityTier, number> = {
  mobile: 64,
  balanced: 128,
  high: 192,
  ultra: 256,
};
const STREAM_BUDGET = {
  requests: 6,
  requestBytes: 8 << 20,
  uploads: 2,
  uploadBytes: 2 << 20,
};
const ENTITY_OWNERS = new WeakMap<THREE.Object3D, AshfoxRegionalWorldHandle>();

export async function loadRegionalWorld(
  options: AshfoxRegionalWorldOptions,
): Promise<AshfoxRegionalWorldHandle> {
  const { scene, signal } = options;
  let quality = readWorldQuality(options.quality ?? 'balanced');
  const fetchFn = options.fetchFn ?? fetch;
  const life = new AbortController();
  const stop = (): void => life.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const source = await openRegionalSource(options.url, { fetchFn, signal });
  const { header, tiles } = source.index;
  const sceneFile = await source.file(header.scene, signal);
  const world = JSON.parse(new TextDecoder().decode(sceneFile)) as RegionalScene;

  const bm = header.blockMeters;
  const side = header.tileBlocks * bm;
  const { bounds } = header;
  const heightMin = header.floorTick * 0.5 * bm;
  const heightMax =
    Math.max(
      header.floorTick + 1,
      ...header.roots.map(([x, z]) => tiles.get(regionalTileKey(header.rootLevel, x, z))!.maxTick),
    ) *
    0.5 *
    bm;
  const min = [bounds.minTx * side, heightMin, bounds.minTz * side] as const;
  const max = [bounds.maxTx * side, heightMax, bounds.maxTz * side] as const;

  const root = new THREE.Group();
  root.name = `world_${world.id}`;
  const worldState = {
    ...world.worldState,
    life: undefined,
    nightLights: [],
  } as unknown as AshfoxWorldStateMeta;
  root.userData.worldMeta = {
    size: Math.max(max[0] - min[0], max[2] - min[2]),
    heightMin,
    heightMax,
    playableBounds: { min, max },
    atmosphere: world.atmosphere,
    water: world.water,
    seaLevel: world.seaLevel,
    quality,
    worldState,
  };

  const particleBudget = createWorldParticleBudget(quality);
  const wetness = new WetnessController(DEFAULT_WETNESS_STATE);
  const lighting = createWorldLighting(root, worldState, {
    quality,
    reserve: true,
    maxLights: options.lighting?.maxLights,
    shadowLights: options.lighting?.shadowLights,
  });
  const weather = createWorldWeatherController(root, {
    quality,
    wetness,
    particleBudget,
    worldState,
    heightRange: [heightMin, Math.max(heightMin + 1, heightMax)],
  });

  let atmosphere: AshfoxWorldAtmosphere | undefined;
  let renderer = options.renderer;
  let attachedCamera = options.camera;
  let activeCamera: ResolvedCamera | undefined;
  let disposed = false;
  const water = createWaterSurfaceRegistry({
    seaLevel: world.seaLevel,
    waterBodies: world.water,
    quality,
    gridBounds: { minX: min[0], minZ: min[2], maxX: max[0], maxZ: max[2] },
    onShoreGridChange: (hasWater) =>
      atmosphere?.setShoreGrid(hasWater ? water.underwater.getWaterGrid() : null),
  });

  const presets = () => worldState.weatherPresets;
  const stages = () => worldState.timeStages;
  let activeTime: string = worldState.defaultStage;
  let profile = presets()[0];
  const clock = new WorldFrameClock();
  const sunElevation = { value: activeTime === 'night' ? 0 : 0.78 };
  const wind = { x: 0, z: 0 };
  const applyWind = (): void => {
    const speed = profile?.windSpeed ?? 0;
    wind.x = speed * 0.9;
    wind.z = speed * 0.35;
  };
  applyWind();

  const failures: { label: string; error: unknown }[] = [];
  let reader: ReturnType<typeof createRegionalTileReader> | undefined;
  let terrain: Awaited<ReturnType<typeof loadRegionalTerrain>> | undefined;
  let ambience: Awaited<ReturnType<typeof createWorldAmbience>>;
  const models = createRegionalModels(
    source,
    (archetype, error) => failures.push({ label: archetype.id, error }),
    life.signal,
    (texture) => renderer?.initTexture(texture),
  );
  /** Starts the programs of new objects before the frame that first draws them. */
  const compile = (holder: THREE.Object3D): void => {
    if (!attachedCamera) return;
    producers?.hookGi(holder);
    options.renderer.compile(holder, attachedCamera, scene);
    lighting.compilePointShadows(options.renderer, holder, attachedCamera);
  };
  const draw = createRegionalDraw(
    {
      root,
      waterMeshes: water.meshes,
      adoptWaterConfig: water.adoptExportedConfig,
      atmosphere: () => atmosphere,
      pomOptions: () => ({ quality, sunElevation }),
      bindWindows: lighting.bindWindows,
      bindFlora: (holder, meshes) =>
        bindChunkFloraMeshes(holder, clock, floraClones, floraSun, floraEnvironment, meshes),
      compile,
      uniformsOf: (material) =>
        (
          options.renderer.properties?.get(material) as {
            uniforms?: Record<string, THREE.IUniform>;
          }
        )?.uniforms,
    },
    header,
    models.models,
  );
  const createStream = () =>
    createRegionalStream<RegionalTileData, RegionalTileData>(
      source.index,
      {
        requestBytes: regionalTileBytes,
        load: async (tile, loading) => {
          const data = await reader!.read(tile, loading);
          const placed = [...data.placements, ...data.plants];
          await Promise.all(placed.map(({ archetype }) => models.load(archetype)));
          loading.throwIfAborted();
          for (const { archetype } of placed) draw.prepare(archetype);
          return data;
        },
        residentBytes: (data) => data.bytes,
        mount: (_tile, data) => (draw.mount(data), data),
        show: draw.show,
        release: draw.release,
      },
      { ...STREAM_BUDGET, residentBytes: RESIDENT_MB[quality] << 20 },
    );
  let stream = createStream();

  const queries = createRegionalQueries(header, (tx, tz) => {
    const key = regionalTileKey(0, tx, tz);
    return tiles.has(key) ? stream.mountedOf(key) : null;
  });

  const eye: [number, number] = [0, 0];
  const eyePoint = new THREE.Vector3();
  const boxScratch = new THREE.Box3();
  const frustum = new THREE.Frustum();
  const projection = new THREE.Matrix4();
  let viewed: THREE.Camera | undefined;
  const lookFrom = (target: THREE.Camera | readonly [number, number, number]): void => {
    if (Array.isArray(target)) {
      viewed = undefined;
      eyePoint.fromArray(target);
    } else {
      viewed = target as THREE.Camera;
      resolveCameraWorldPosition(viewed, eyePoint);
      projection.multiplyMatrices(viewed.projectionMatrix, viewed.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projection);
    }
    draw.reach(eyePoint);
    root.worldToLocal(eyePoint);
    eye[0] = Math.floor(eyePoint.x / bm);
    eye[1] = Math.floor(eyePoint.z / bm);
    draw.look(eyePoint);
  };
  /** Nearer tiles first, those out of view half as urgent. */
  const rank = (tile: RegionalTileRecord): number => {
    const span = side * 2 ** tile.level;
    boxScratch.min.set(tile.x * span, tile.minTick * 0.5 * bm, tile.z * span);
    boxScratch.max.set((tile.x + 1) * span, tile.maxTick * 0.5 * bm, (tile.z + 1) * span);
    const away = boxScratch.distanceToPoint(eyePoint);
    boxScratch.applyMatrix4(root.matrixWorld);
    return viewed && !frustum.intersectsBox(boxScratch) ? away * 2 + side : away;
  };

  let producers: Phase2ProducerBundle | undefined;
  const bricks = createRegionalBricks(
    source,
    root,
    () => producers,
    (error) => failures.push({ label: 'light bricks', error }),
  );
  const sceneData = scene.userData as {
    __ashfoxBeforeRender?: (typeof beforeRender)[];
    __ashfoxPhase2Producers?: Phase2ProducerBundle;
  };
  const ensureProducers = (): void => {
    if (producers) return;
    producers = createPhase2FrameController({
      root,
      renderer,
      tier: quality,
      getResidentChunks: bricks.resident,
    });
    sceneData.__ashfoxPhase2Producers = producers;
    bricks.sync(stream.shown());
  };
  const areaLights: Phase2AreaLightInput[] = [];
  const syncRayState = (): void =>
    syncWorldRayState(producers, world, lighting, water.meshes, areaLights, atmosphere);

  const sun = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  const floraSun = { value: sun };
  const floraClones = new Map<THREE.Material, THREE.Material>();
  const floraEnvironment = {
    get windSpeed() {
      return profile?.windSpeed ?? 0;
    },
    sunColor: { value: new THREE.Color(1, 1, 1) },
    alphaToCoverage: false,
  };
  const syncWaterAtmo = (wetOnly = false): void => {
    const wet = wetness.getState();
    water.syncWetness(wet.rainIntensity, wet.surfaceWetness, wetness.getRippleTime());
    syncRayState();
    if (wetOnly || !atmosphere) return;
    sun.copy(atmosphere.getSunDirection());
    sunElevation.value = activeTime === 'night' ? 0 : sun.y;
    floraEnvironment.sunColor.value.copy(atmosphere.getSunColor());
    water.syncEnv(atmosphere.getWaterEnv());
  };
  const actors = createRegionalActors(
    {
      root,
      ground: queries.ground,
      added: (holder, meshes) => {
        atmosphere?.prepareRoot(holder, meshes);
        compile(holder);
      },
      removed: (holder) => atmosphere?.releaseRoot(holder),
    },
    header,
    models.models,
  );
  let fixtures: RegionalFixtures = regionalFixtures(header, []);
  let particles: AshfoxWorldParticlesController | undefined;
  let emitted = '';
  /** Hands the lamps, emitters and actors of what is shown now to their owners. */
  const syncFixtures = (): void => {
    const placements = draw.placements();
    actors.place(placements);
    fixtures = regionalFixtures(header, placements);
    lighting.setLights({ ...worldState, ...fixtures });
    const { emitters } = fixtures;
    const ids = emitters.map(({ seed, preset }) => `${seed} ${preset}`).sort();
    if (ids.join() === emitted) return;
    emitted = ids.join();
    // The old controller goes last: disposing it first would release the program both use.
    const previous = particles;
    particles =
      emitters.length === 0
        ? undefined
        : createWorldParticlesController(root, emitters, {
            quality,
            particleBudget,
            presets: world.worldState.life.ambientPresets,
          });
    if (particles) compile(particles.group);
    previous?.dispose();
  };
  const afterSwap = (): void => {
    if (!draw.flush()) return;
    syncFixtures();
    bricks.sync(stream.shown());
    water.syncBinding();
    syncWaterAtmo();
    weather.markOcclusionDirty();
  };
  const streamFrame = (camera: THREE.Camera | undefined, still: boolean): void => {
    if (camera) lookFrom(camera);
    stream.retarget(eye, REACH[quality]);
    stream.step(rank, still);
    afterSwap();
  };
  const settle = async (): Promise<void> => {
    stream.retarget(eye, REACH[quality]);
    await stream.settle(rank);
    afterSwap();
  };

  /** Top of the highest placed archetype over the point, as a shelter against rain and sky. */
  const roofAt = (x: number, z: number): number => {
    let top = -Infinity;
    const placed = new THREE.Matrix4();
    const box = new THREE.Box3();
    for (const placement of draw.placements()) {
      const model = models.models.get(placement.archetype);
      if (!model || model.crowd) continue;
      regionalPlacementMatrix(header, header.archetypes[placement.archetype]!, placement, placed);
      box.copy(model.bounds).applyMatrix4(placed);
      if (x >= box.min.x && x <= box.max.x && z >= box.min.z && z <= box.max.z) {
        top = Math.max(top, box.max.y);
      }
    }
    return top;
  };

  const dynamicEntities = new Set<THREE.Object3D>();
  const exposurePoint = new THREE.Vector3();
  let appliedFogMult = profile?.fogMultiplier ?? 1;
  const cameraPosition = new THREE.Vector3();
  const fogMultAt = (camera?: THREE.Camera): number => {
    const mult = profile?.fogMultiplier ?? 1;
    if (mult === 1 || !camera) return mult;
    const at = resolveCameraWorldPosition(camera, cameraPosition);
    return handle.queryWetExposureAt(at.x, at.y, at.z) <= 0 ? 1 : mult;
  };
  const applyAtmo = (bake = false, camera = attachedCamera): void => {
    const stage = stages().find((s) => s.stage === activeTime);
    if (!stage) return;
    appliedFogMult = fogMultAt(camera);
    if (atmosphere) {
      atmosphere.setStage(stage, { weatherMultiplier: appliedFogMult, bake });
      syncWaterAtmo();
      return;
    }
    scene.fog = new THREE.FogExp2(stage.fogColor, stage.fogDensity * appliedFogMult);
  };
  const attachAtmosphere = (
    nextRenderer?: THREE.WebGLRenderer,
    camera?: THREE.Camera,
    enabled = true,
  ): AshfoxWorldAtmosphere => {
    renderer = nextRenderer ?? renderer;
    attachedCamera = camera ?? attachedCamera;
    if (activeCamera) applyWorldLens(attachedCamera, activeCamera);
    ensureProducers();
    if (!atmosphere) {
      atmosphere = createAshfoxWorldAtmosphere(scene, renderer, {
        quality,
        wetnessController: wetness,
      });
      atmosphere.attach(root, camera);
      atmosphere.setEnabled(enabled);
      atmosphere.setShoreGrid(water.meshes.size > 0 ? water.underwater.getWaterGrid() : null);
      draw.prepareAll();
      for (const entity of dynamicEntities) {
        prepareDynamicEntityWetExposure(entity);
        atmosphere.prepareRoot(entity);
      }
      applyAtmo(true);
      compile(root);
      if (particles) compile(particles.group);
    }
    syncWaterAtmo();
    return atmosphere;
  };

  const frame = (dt: number, camera: THREE.Camera | undefined, still: boolean): void => {
    if (activeCamera) applyWorldLens(camera, activeCamera);
    streamFrame(camera, still);
    if (dt > 0) {
      water.advanceTime(dt);
      clock.advance(dt);
    }
    water.updateUnderwater(scene, camera, false, still, dt > 0);
    if (camera) {
      const at = resolveCameraWorldPosition(camera, cameraPosition);
      if (fogMultAt(camera) !== appliedFogMult) applyAtmo(false, camera);
      const local = root.worldToLocal(exposurePoint.copy(at));
      const underground = queries.subterraneanFactor(local.x, local.y, local.z);
      atmosphere?.setSubterraneanFactor(underground);
      water.setSubterraneanFactor(underground);
    }
    if (!still) wetness.update(dt);
    if (atmosphere?.isActive()) {
      if (still && camera) atmosphere.updateStill(camera);
      else atmosphere.update(camera, dt);
    } else {
      atmosphere?.syncWetness();
      lighting.update(camera, still ? 0 : dt);
    }
    weather.update(dt, activeTime, wind, camera, atmosphere?.getSkyColor(), profile?.precipKind);
    actors.update(still ? 0 : dt, activeTime);
    if (particles) {
      const at = camera && root.worldToLocal(resolveCameraWorldPosition(camera, cameraPosition));
      const sky = atmosphere?.getSkyColor();
      particles.update(dt, activeTime, wind, at, camera, sky, profile?.preset);
    }
    syncWaterAtmo(!still);
    if (!still && ambience) {
      let strongest = 1;
      for (const preset of presets()) strongest = Math.max(strongest, preset.windSpeed);
      ambience.update(
        camera ?? options.camera,
        activeTime,
        wetness.getState().rainIntensity,
        (profile?.windSpeed ?? 0) / strongest,
      );
    }
    for (const entity of dynamicEntities) {
      syncDynamicEntityWetExposure(entity, handle.queryWetExposureAt);
    }
  };

  const beforeRender = (r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera): void => {
    if (disposed) return;
    lighting.renderPointShadows(r, s, c);
    water.updateUnderwater(s, c, true);
  };
  const handle: AshfoxRegionalWorldHandle = {
    id: world.id,
    world,
    root,
    get activeTimeStage() {
      return activeTime;
    },
    get activeWeather() {
      return profile?.preset ?? '';
    },
    get atmosphere() {
      return atmosphere;
    },
    get weather() {
      return weather;
    },
    get producers() {
      return producers;
    },
    stats: () => {
      const stats = stream.stats();
      const failed = failures[0];
      return failed
        ? {
            ...stats,
            failed: stats.failed + failures.length,
            lastError: stats.lastError ?? `${failed.label}: ${String(failed.error)}`,
          }
        : stats;
    },
    shownTiles: () => stream.shown(),
    async streamAround(target) {
      if (disposed) return handle.stats();
      lookFrom(target);
      await settle();
      return handle.stats();
    },
    setCamera(intent) {
      if (disposed) return;
      setWorldCamera(root, intent, attachedCamera);
      activeCamera = intent;
    },
    setQuality(tier) {
      if (disposed || quality === tier) return;
      quality = readWorldQuality(tier);
      (root.userData.worldMeta as { quality?: LookQualityTier }).quality = quality;
      weather.setQuality(quality);
      lighting.setQuality(quality, scene);
      updateWorldPomQuality(root, quality);
      updateWorldPomQuality(draw.tiles, quality);
      ambience?.setQuality(quality);
      particles?.setQuality(quality);
      const attached = atmosphere?.isAttached();
      const enabled = atmosphere?.isActive();
      atmosphere?.dispose();
      atmosphere = undefined;
      water.setQuality(quality);
      producers?.setTier(quality);
      if (attached) attachAtmosphere(renderer, attachedCamera, enabled);
    },
    setTimeStage(stage) {
      const hit = stages().find((s) => s.stage === stage);
      if (!hit || activeTime === stage) return hit;
      activeTime = stage;
      sunElevation.value = stage === 'night' ? 0 : sun.y;
      lighting.setStage(stage);
      applyAtmo(true);
      return hit;
    },
    setWeather(preset) {
      const hit = presets().find((w) => w.preset === preset);
      if (!hit) return undefined;
      profile = hit;
      weather.setProfile(hit);
      applyWind();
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
      const at = root.worldToLocal(exposurePoint.set(wx, wy, wz));
      const span = queries.sampleVerticalSpanAt(at.x, at.z, at.y);
      if (span?.subterranean && at.y <= span.ceilingY) return span.skyAccess;
      return at.y < roofAt(at.x, at.z) - 0.5 ? 0 : 1;
    },
    bindDynamicEntity(entity) {
      if (disposed) throw new Error('Owning world is disposed');
      if (ENTITY_OWNERS.has(entity)) throw new Error('Entity already has an owning world');
      ENTITY_OWNERS.set(entity, handle);
      const detach = (): void => {
        dynamicEntities.delete(entity);
        if (ENTITY_OWNERS.get(entity) === handle) ENTITY_OWNERS.delete(entity);
        atmosphere?.releaseRoot(entity);
      };
      try {
        prepareDynamicEntityWetExposure(entity);
        dynamicEntities.add(entity);
        atmosphere?.prepareRoot(entity);
        syncDynamicEntityWetExposure(entity, handle.queryWetExposureAt);
      } catch (error) {
        detach();
        throw error;
      }
      return () => {
        if (dynamicEntities.has(entity)) detach();
      };
    },
    getActiveNightLights: () => (activeTime === 'night' ? fixtures.nightLights : []),
    getActiveSubterraneanLights: () => fixtures.subterraneanLights,
    setWaterMaterial: water.setCustomMaterial,
    updateWater(dt) {
      if (disposed || !(dt > 0)) return;
      water.advanceTime(dt);
      clock.advance(dt);
    },
    updateFlora(dt) {
      if (!disposed && dt > 0) clock.advance(dt);
    },
    attachAtmosphere: (nextRenderer, camera) => attachAtmosphere(nextRenderer, camera),
    render(camera) {
      if (activeCamera) applyWorldLens(camera, activeCamera);
      if (renderer && !disposed) {
        beforeRender(renderer, scene, camera);
        if (producers && !producers.isDisposed()) {
          syncRayState();
          producers.syncGi(scene);
          producers.syncSun(renderer, scene, null);
        }
      }
      return false;
    },
    update(dt, camera) {
      if (!disposed) frame(dt, camera, false);
    },
    updateStill(camera, time = 1) {
      if (disposed) return;
      water.time.value = 0;
      clock.value = 0;
      weather.reset();
      lighting.reset();
      actors.reset();
      particles?.reset();
      frame(time, camera, true);
    },
    findPath: queries.findPath,
    heightAt: (wx, wz, refY) => queries.heightAt(wx, wz, refY),
    sampleVerticalSpanAt: (wx, wz, refY) => queries.sampleVerticalSpanAt(wx, wz, refY),
    isWalkableAt: (wx, wz, refY) => queries.isWalkableAt(wx, wz, refY),
    dispose() {
      if (disposed) return;
      disposed = true;
      signal?.removeEventListener('abort', stop);
      life.abort();
      ambience?.dispose();
      bricks.dispose();
      if (producers && sceneData.__ashfoxPhase2Producers === producers) {
        delete sceneData.__ashfoxPhase2Producers;
      }
      producers?.dispose();
      producers = undefined;
      stream.dispose();
      actors.dispose();
      particles?.dispose();
      draw.dispose();
      models.dispose();
      for (const material of reader?.materials.values() ?? []) disposeRegionalMaterial(material);
      terrain?.dispose();
      // Relief arrays made from the tile and archetype atlases are cached on the world root.
      for (const bound of [root, draw.tiles]) {
        const made = bound.userData as Record<string, Map<string, { dispose(): void }> | undefined>;
        for (const cache of [made.__ashfoxArrCache, made.__ashfoxSharedWorldMats]) {
          for (const resource of cache?.values() ?? []) resource.dispose();
        }
      }
      lighting.dispose();
      weather.dispose();
      const hooks = sceneData.__ashfoxBeforeRender;
      const at = hooks?.indexOf(beforeRender) ?? -1;
      if (at >= 0) hooks!.splice(at, 1);
      water.dispose(scene);
      for (const entity of dynamicEntities) ENTITY_OWNERS.delete(entity);
      dynamicEntities.clear();
      atmosphere?.dispose();
      atmosphere = undefined;
      for (const clone of floraClones.values()) clone.dispose();
      releaseFloraDepthMaterials(clock);
      root.removeFromParent();
    },
  };

  try {
    weather.setOcclusionQuery((wx, wz) =>
      Math.max(roofAt(wx, wz), queries.heightAt(wx, wz) ?? -Infinity),
    );
    (options.parent ?? scene).add(root);
    lighting.attachPointShadows(scene);
    (sceneData.__ashfoxBeforeRender ??= []).push(beforeRender);
    ensureProducers();
    ambience = await createRegionalSound(options.ambiencePool, world, quality, {
      bounds: { min, max },
      water: water.meshes,
      inside: ({ x, y, z }) => handle.queryWetExposureAt(x, y, z) <= 0,
    });
    terrain = await loadRegionalTerrain(
      source,
      draw.tiles,
      options.renderer,
      options.transcoder,
      life.signal,
    );
    reader = createRegionalTileReader(source, terrain.arrayed);
    await Promise.all(header.flights.map(({ archetype }) => models.load(archetype)));
    lookFrom(options.camera ?? [0, 0, 0]);
    // The coarsest tiles first: without them there is no world to hand out.
    stream.retarget(eye, 0);
    await stream.settle(rank);
    signal?.throwIfAborted();
    if (stream.shown().length < header.roots.length) {
      throw new Error(`Regional world did not load: ${stream.stats().lastError}`);
    }
    afterSwap();
    if (options.enableAtmosphere ?? Boolean(renderer)) attachAtmosphere(renderer, options.camera);
    return handle;
  } catch (error) {
    handle.dispose();
    throw error;
  }
}
