import type { BlockCue } from '../../spec/gameplay/edits';
import type { AshfoxServices } from './vfx';
import type { AshfoxManifest } from './types';
import { validSwitchBinding, readGameAssetsManifest } from '../../spec/gameManifest';
import { resolveRelUrl } from './assetUrl';
/**
 * A regional world in a three.js scene: it streams tiles around the camera and runs sky, water,
 * weather and light over them.
 *
 * Owner: three/core. Guarantees: the world is handed out once its spawn and first view have their
 * programs linked, what is drawn covers it exactly once from then on, and dispose releases
 * everything it made.
 */
import { bindWorldRootPom } from './worldWaterPom';
import type { VoxelSight } from './voxel/region';
import { loadRegionalVoxels } from './voxel/load';
import * as THREE from 'three';
import { spawnRing } from '../../spec/streaming/index';

import {
  REGIONAL_INTERIOR_LOAD_METERS,
  regionalTileKey,
  regionalTopTick,
  type RegionalScene,
  readRegionalScene,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import type { AshfoxRuntimeOptions } from './types';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import type { ResolvedCamera } from '../../spec/camera';
import {
  createRegionalDraw,
  createRegionalModels,
  disposeRegionalMaterial,
  regionalPlacementMatrix,
} from './regionalDraw';
import { createRegionalActors } from './regionalActors';
import { regionalFixtures, type RegionalFixtures } from './regionalFixtures';
import { createRegionalInteriors } from './regionalInteriors';
import { createRegionalPrograms } from './regionalPrograms';
import { createRegionalQueries } from './regionalQuery';
import { RegionalSpatial } from './spatial/regional';
import { createRegionalBricks } from './regionalBricks';
import { createRegionalShore } from './regionalShore';
import { createRegionalSound } from './regionalSound';
import { openRegionalSource, verifiedRegionalFile, type RegionalSource } from './regionalSource';
import { REGIONAL_REQUEST_BYTES } from './regionalResidency';
import { createRegionalTextures } from './regionalTextures';
import { createRegionalStream, type RegionalStreamStats } from './regionalStream';
import { createRegionalTileReader, regionalTileBytes, type RegionalTileData } from './regionalTile';
import type {
  AshfoxRegionalWorldHandle,
  AshfoxRegionalWorldLoadOptions,
  AshfoxTileEvent,
  AshfoxWorldRenderOptions,
} from './regionalTypes';
import { createPhase2FrameController } from './temporalCamera/frameBindings';
import type { Phase2AreaLightInput, Phase2ProducerBundle } from './temporalCamera/frame/contracts';
import type { createWorldAmbience } from './worldAmbience';
import { AshfoxPostGraph } from './post';
import { sampleWorldTime } from './worldAtmoMath';
import {
  createAshfoxWorldAtmosphere,
  anchorSkyPrograms,
  registerSkyBakeOwner,
  sceneExposure,
  startSkyBakes,
  prepareWorldSky,
  type SkyBounce,
} from './worldAtmo';
import { bindChunkFloraMeshes, releaseFloraDepthMaterials } from './worldFlora';
import { resolveCameraWorldPosition, WorldFrameClock } from './worldFrame';
import { applyWorldLens, readWorldQuality, setWorldCamera } from './worldIntent';
import type { RoomPlacement } from './worldInteriorLighting';
import { createWorldLighting } from './worldLights';
import {
  createWorldParticleBudget,
  createWorldParticlesController,
  particleTextureRelease,
  type AshfoxWorldParticlesController,
} from './worldParticles';
import { syncWorldRayState } from './worldRayState';
import { updateWorldPomQuality } from './worldPomTier';
import type {
  AshfoxWorldAtmosphere,
  AshfoxWorldStateMeta,
  AshfoxWorldTimeStage,
  AshfoxWorldWeatherPreset,
} from './worldTypes';
import { createWaterSurfaceRegistry } from './worldWaterMount';
import { createWorldWeatherController } from './worldWeather';
import {
  prepareDynamicEntityWetExposure,
  syncDynamicEntityWetExposure,
  trackWetWorld,
} from './worldWetExposure';
import { DEFAULT_WETNESS_STATE, WetnessController } from '../../spec/wetness';

export interface AshfoxRegionalWorldOptions extends AshfoxRegionalWorldLoadOptions {
  /** Where `current.json` of the published world stands. */
  readonly url: string;
  /** What a package manifest records of that file; any other bytes are refused. */
  readonly sha256?: string;
  readonly pack?: AshfoxManifest;
  readonly playback?: AshfoxServices;
  readonly localPack?: AshfoxManifest;
  readonly scene: THREE.Scene;
  /** Picks the compressed format of the textures and takes their upload. */
  readonly renderer: THREE.WebGLRenderer;
  readonly onDiagnostic?: AshfoxRuntimeOptions['onDiagnostic'];
  readonly fetchFn?: typeof fetch;
  readonly ambiencePool?: Parameters<typeof createWorldAmbience>[0];
}

// Clip the sweep of a caster away from the sun against the view planes.
// A common distance must survive all planes, including the near and far planes.
function voxelShadowInView(
  view: THREE.Frustum,
  box: THREE.Box3,
  sun: THREE.Vector3,
  reach: number,
) {
  let start = 0;
  for (const plane of view.planes) {
    const n = plane.normal;
    const distance =
      plane.constant +
      n.x * (n.x < 0 ? box.min.x : box.max.x) +
      n.y * (n.y < 0 ? box.min.y : box.max.y) +
      n.z * (n.z < 0 ? box.min.z : box.max.z);
    const slope = n.dot(sun);
    if (slope > 0) reach = Math.min(reach, distance / slope);
    else if (slope < 0) start = Math.max(start, distance / slope);
    else if (distance < 0) return false;
    if (start > reach) return false;
  }
  return true;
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
  requestBytes: REGIONAL_REQUEST_BYTES,
  uploads: 2,
  uploadBytes: 2 << 20,
};
const ENTITY_OWNERS = new WeakMap<THREE.Object3D, AshfoxRegionalWorldHandle>();

/** Metres a world spans, from its header. */
const extentOf = (index: RegionalSource['index']) => {
  const { header } = index;
  const bm = header.blockMeters;
  const side = header.tileBlocks * bm;
  const { bounds } = header;
  const heightMin = header.floorTick * 0.5 * bm;
  const heightMax = regionalTopTick(index) * 0.5 * bm;
  const min = [bounds.minTx * side, heightMin, bounds.minTz * side] as const;
  const max = [bounds.maxTx * side, heightMax, bounds.maxTz * side] as const;
  const span = side * 2 ** header.rootLevel;
  const far = (at: number): number => Math.max(Math.abs(at), Math.abs(at + 1)) * span;
  // The roots reach past the bounds; a far plane has to reach their farthest corner.
  const reach = Math.max(...header.roots.map(([x, z]) => Math.hypot(far(x), far(z))));
  return { bm, side, heightMin, heightMax, min, max, reach };
};

const createStream = (
  source: RegionalSource,
  models: ReturnType<typeof createRegionalModels>,
  textures: ReturnType<typeof createRegionalTextures>,
  draw: ReturnType<typeof createRegionalDraw>,
  reader: () => ReturnType<typeof createRegionalTileReader>,
  lifetime: AbortSignal,
  residentBytes: number,
  events: AshfoxTileEvent[],
  behind: ReturnType<typeof createRegionalBricks>['next'],
  linked: (current: () => boolean, data: RegionalTileData, signal: AbortSignal) => Promise<void>,
) =>
  createRegionalStream<RegionalTileData, RegionalTileData>(
    source.index,
    {
      available: () => textures.uploads.available,
      resume: () => textures.uploads.write(lifetime, () => {}),
      requestBytes: regionalTileBytes,
      load: async (tile, request) => {
        const loading = AbortSignal.any([request, lifetime]);
        // Placement models only need the decoded tile. Let them overlap terrain layers.
        const readPlaced = async () => {
          const data = await reader().read(tile, loading);
          const placed = [...data.placements, ...data.plants];
          const kinds = new Set(placed.map(({ archetype }) => archetype));
          await Promise.all([...kinds].map((key) => models.load(key, loading)));
          for (const key of kinds)
            if (!models.models.has(key))
              throw new Error(
                'Regional exterior ' +
                  source.index.header.archetypes[key]!.id +
                  ': ' +
                  models.errors.get(key),
              );
          return data;
        };
        const [data] = await Promise.all([
          readPlaced(),
          textures.layers('terrain', tile.terrainLayers ?? [], loading),
        ]);
        loading.throwIfAborted();
        return data;
      },
      residentBytes: (data) => data.bytes,
      mount: (_tile, data) =>
        textures.uploads.measure(() => {
          draw.mount(data);
          return data;
        }),
      show: (data, shown) => {
        draw.show(data, shown);
        events.push({ type: shown ? 'shown' : 'left', tile: data.tile });
      },
      release: (data) => draw.release(data),
      failed: (tile, reason) => events.push({ type: 'failed', tile, reason }),
      behind,
      linked,
    },
    { ...STREAM_BUDGET, residentBytes },
  );

async function regionalPack(
  source: RegionalSource,
  url: string,
  signal: AbortSignal,
): Promise<AshfoxManifest | undefined> {
  const files = source.index.header.archetypes.flatMap((a) => a.files);
  const manifests = files.filter((f) => f.role === 'game-assets/manifest.json');
  const ref = manifests[0];
  if (!ref) return;
  if (manifests.length !== 1 || ref.path !== ref.role)
    throw new Error('Ambiguous regional game manifest');
  const bytes = await source.file(ref, signal);
  const pack = readGameAssetsManifest(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
  const records = new Map(files.map((f) => [f.path, f]));
  for (const asset of pack.assets)
    for (const file of asset.files) {
      const local = records.get('game-assets/' + file.path);
      if (!local || local.bytes !== file.byteLength || local.sha256 !== 'sha256:' + file.sha256)
        throw new Error('Invalid regional game file ' + file.path);
    }
  return {
    ...pack,
    baseUrl: resolveRelUrl('generations/' + source.generation + '/' + ref.path, url),
  };
}

async function regionalBlocksFromPack(
  pack: AshfoxManifest | undefined,
  fetchFn: typeof fetch,
  signal: AbortSignal,
) {
  const blocks = [];
  for (const { id, model, states, block, files } of pack?.assets ?? []) {
    if (!block) continue;
    const url = resolveRelUrl(model!, pack?.baseUrl);
    if (states?.parts.length === 0) {
      const file = files.find((f) => f.path === model)!;
      const res = await fetchFn(url, { signal });
      if (!res.ok) throw new Error('Missing block model ' + id);
      const bytes = await verifiedRegionalFile(
        new Uint8Array(await res.arrayBuffer()),
        'sha256:' + file.sha256,
        url,
      );
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (
        bytes.length !== file.byteLength ||
        view.getUint32(0, true) !== 0x46546c67 ||
        view.getUint32(4, true) !== 2 ||
        view.getUint32(8, true) !== bytes.length ||
        view.getUint32(16, true) !== 0x4e4f534a
      )
        throw new Error('Invalid block model ' + id);
      const doc = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          new Uint8Array(bytes.buffer, bytes.byteOffset + 20, view.getUint32(12, true)),
        ),
      );
      if (!validSwitchBinding(states, doc.extras?.ashfox?.hooks?.anchors))
        throw new Error('Invalid switch binding ' + id);
    }
    blocks.push({ name: id, model: url, states, block });
  }
  return blocks;
}

class RegionalWorld {
  private readonly extent: ReturnType<typeof extentOf>;
  private readonly root = new THREE.Group();
  private readonly worldState: AshfoxWorldStateMeta;
  private readonly particleBudget: ReturnType<typeof createWorldParticleBudget>;
  private readonly wetness = new WetnessController(DEFAULT_WETNESS_STATE);
  private readonly lighting: ReturnType<typeof createWorldLighting>;
  private readonly weather: ReturnType<typeof createWorldWeatherController>;
  private readonly water: ReturnType<typeof createWaterSurfaceRegistry>;
  private readonly shore: ReturnType<typeof createRegionalShore>;
  private readonly textures: ReturnType<typeof createRegionalTextures>;
  private readonly models: ReturnType<typeof createRegionalModels>;
  private programs: ReturnType<typeof createRegionalPrograms>;
  private readonly draw: ReturnType<typeof createRegionalDraw>;
  private readonly stream: ReturnType<typeof createStream>;
  private readonly spatial: RegionalSpatial;
  private voxels?: Awaited<ReturnType<typeof loadRegionalVoxels>>;
  private readonly queries: ReturnType<typeof createRegionalQueries>;
  private readonly bricks: ReturnType<typeof createRegionalBricks>;
  private readonly actors: ReturnType<typeof createRegionalActors>;
  private readonly interiors: ReturnType<typeof createRegionalInteriors>;
  private readonly handle: AshfoxRegionalWorldHandle;

  private atmosphere: AshfoxWorldAtmosphere | undefined;
  private producers: Phase2ProducerBundle | undefined;
  private particles: AshfoxWorldParticlesController | undefined;
  private incoming: AshfoxWorldParticlesController | undefined;
  private reader: ReturnType<typeof createRegionalTileReader> | undefined;
  private ambience: Awaited<ReturnType<typeof createWorldAmbience>> | undefined;
  private warnedShadows = false;
  private post?: AshfoxPostGraph;
  private frameDelta = 0;
  private pendingExposureCut = false;
  private lastRoom: object | boolean = false;
  private cadence = 0;
  private slowFrames = 0;
  private effectWeight = 1;
  private readonly previousView = new THREE.Matrix4();
  private attachedCamera: THREE.Camera | undefined;
  private activeCamera: ResolvedCamera | undefined;
  private disposed = false;
  /** Programs are started once the look they are made for stands. */
  private entered = false;
  private preparation?: Promise<void>;
  private skyReady?: Promise<void>;
  private sky: THREE.Mesh | undefined;
  private releaseSky?: () => void;

  private activeTime: string;
  private stageFraction = 0;
  private profile: AshfoxWorldStateMeta['weatherPresets'][number] | undefined;
  private readonly clock = new WorldFrameClock();
  private readonly sunElevation: { value: number };
  private skyFill?: SkyBounce;
  private readonly wind = { x: 0, z: 0 };
  private readonly failures: { label: string; error: unknown }[] = [];

  private readonly eye: [number, number] = [0, 0];
  private readonly eyePoint = new THREE.Vector3();
  private entryPoint?: THREE.Vector3;
  private readonly boxScratch = new THREE.Box3();
  private readonly frustum = new THREE.Frustum();
  private readonly projection = new THREE.Matrix4();
  private viewed: THREE.Camera | undefined;
  private prospective?: {
    position: THREE.Vector3;
    view: THREE.Matrix4;
    projection: THREE.Matrix4;
    model: THREE.Matrix4;
    size: THREE.Vector2;
  };

  private readonly areaLights: Phase2AreaLightInput[] = [];
  private readonly sun = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  private readonly floraSun = { value: this.sun };
  private readonly floraClones = new Map<THREE.Material, THREE.Material>();
  private readonly floraEnvironment;
  private readonly switches = new Map<string, boolean>();
  private fixtures: RegionalFixtures;
  /** Boxes of what is placed on the shown tiles, in the space of the world. */
  private roofs: THREE.Box3[] = [];
  private readonly shelters: ReturnType<typeof trackWetWorld>;
  private readonly events: AshfoxTileEvent[] = [];
  private readonly listeners = new Set<(event: AshfoxTileEvent) => void>();
  private emitted = '';
  private appliedFogMult: number;
  private readonly cameraPosition = new THREE.Vector3();
  private readonly exposurePoint = new THREE.Vector3();
  private readonly dynamicEntities = new Set<THREE.Object3D>();

  constructor(
    private readonly options: AshfoxRegionalWorldOptions,
    private quality: LookQualityTier,
    private readonly source: RegionalSource,
    private readonly world: RegionalScene,
    private readonly life: AbortController,
    private readonly stop: () => void,
  ) {
    const { header, tiles } = source.index;
    this.extent = extentOf(source.index);
    const { bm, heightMin, heightMax, min, max } = this.extent;
    this.root.name = `world_${world.id}`;
    // The contract names only what selects a stage or a weather; the file holds them whole.
    const { timeStages, weatherPresets } = world.worldState;
    const snow = world.artDirection.palette[world.worldState.snowMaterial]!;
    this.worldState = {
      ...world.worldState,
      snowMaterial: [...snow.albedoLinear, snow.roughness],
      timeStages: timeStages as readonly (AshfoxWorldTimeStage & (typeof timeStages)[number])[],
      weatherPresets: weatherPresets as readonly AshfoxWorldWeatherPreset[],
      life: undefined,
      nightLights: [],
    };
    // The file states the start in blocks; the root and its readers go by metres.
    const { start } = world;
    const [position, target] = [start.position, start.target].map((at) => at.map((v) => v * bm));
    this.root.userData.worldMeta = {
      cameraSpawn: { position, target, fovDeg: start.camera.fov, camera: start.camera },
      size: Math.max(max[0] - min[0], max[2] - min[2]),
      heightMin,
      heightMax,
      playableBounds: { min, max },
      reach: this.extent.reach,
      atmosphere: world.atmosphere,
      water: world.water,
      seaLevel: world.seaLevel,
      quality,
      worldState: this.worldState,
    };

    this.particleBudget = createWorldParticleBudget(quality);
    const darkFloor = world.atmosphere?.photometry?.reduce(
      (min, stage) => Math.min(min, stage.minEv100),
      Infinity,
    );
    this.lighting = createWorldLighting(this.root, this.worldState, {
      darkFloor: ({ x, y, z }) => (this.queries.sheltered(x, y, z) ? darkFloor : undefined),
      quality,
      reserve: true,
      maxLights: options.lighting?.maxLights,
      shadowLights: options.lighting?.shadowLights,
    });
    this.weather = createWorldWeatherController(this.root, {
      quality,
      wetness: this.wetness,
      particleBudget: this.particleBudget,
      worldState: this.worldState,
      heightRange: [heightMin, Math.max(heightMin + 1, heightMax)],
    });
    this.attachedCamera = options.camera;
    this.water = createWaterSurfaceRegistry({
      seaLevel: world.seaLevel,
      waterBodies: world.water,
      quality,
      gridBounds: { minX: min[0], minZ: min[2], maxX: max[0], maxZ: max[2] },
    });
    this.shore = createRegionalShore(bm, [heightMin, heightMax]);

    this.activeTime = this.worldState.defaultStage;
    this.profile = this.worldState.weatherPresets[0];
    this.sunElevation = { value: this.sun.y };
    this.appliedFogMult = this.profile?.fogMultiplier ?? 1;
    this.applyWind();
    this.floraEnvironment = this.createFloraEnvironment();

    this.textures = createRegionalTextures(
      source,
      options.renderer,
      options.transcoder,
      life.signal,
    );
    this.programs = createRegionalPrograms(options.renderer, options.scene, life.signal);
    this.models = createRegionalModels(
      source,
      this.textures,
      (archetype, error) => this.failures.push({ label: archetype.id, error }),
      life.signal,
      (texture, signal) => this.textures.uploads.texture(options.renderer, texture, signal),
      async (key, model, current) => {
        // Files and textures can arrive before the sky, but every instance
        // must receive the same atmospheric hooks when its material is bound.
        if (this.skyReady) await this.skyReady;
        if (!current()) return;
        await this.draw.prepare(key, model, current, (wanted) =>
          this.entered ? this.programs.linked(wanted) : undefined,
        );
      },
      (key, release) => {
        this.draw.forget(key);
        this.draw.slots.defer(release);
      },
      options.localPack?.assets,
      options.fetchFn,
    );
    this.draw = this.createDraw();
    this.bricks = createRegionalBricks(
      source,
      this.root,
      () => this.producers,
      (error) => this.failures.push({ label: 'light bricks', error }),
    );
    this.stream = createStream(
      source,
      this.models,
      this.textures,
      this.draw,
      () => this.reader!,
      life.signal,
      RESIDENT_MB[quality] << 20,
      this.events,
      this.bricks.next,
      async (current, data, signal) => {
        const valid = this.draw.slots.capture(data);
        await Promise.all([
          this.entered && this.programs.linked(current),
          this.textures.uploads.geometry(
            options.renderer,
            data.meshes,
            signal,
            () => current() && valid(),
          ),
        ]);
      },
    );
    this.interiors = createRegionalInteriors(header, {
      batches: () => this.voxels?.batches() ?? new Map(),
      covered: () => this.voxels?.settled() ?? false,
      stream: this.stream,
      models: this.models,
      draw: this.draw,
    });
    this.spatial = new RegionalSpatial(source, world.id, options.spatialBudget);
    this.queries = createRegionalQueries(
      header,
      (tx, tz) => {
        const key = regionalTileKey(0, tx, tz);
        // A tile beyond the bounds has no height: there is no ground to ask about.
        return tiles.get(key)?.sections.height ? this.stream.mountedOf(key) : null;
      },
      () => this.voxels?.contacts,
    );
    const walkers = new THREE.Group();
    walkers.name = 'ashfoxWorldLife';
    this.root.add(walkers);
    this.actors = createRegionalActors(
      {
        root: walkers,
        ground: this.queries.ground,
        exposure: (x, y, z) => this.wetExposureAt(x, y, z),
        added: (holder, meshes) => {
          this.atmosphere?.prepareRoot(holder, meshes);
          this.reveal(holder);
        },
        removed: (holder) => this.atmosphere?.releaseRoot(holder),
      },
      header,
      this.models.models,
    );
    this.fixtures = regionalFixtures(header, [], this.switches, this.queries.sheltered);
    this.handle = this.createHandle();
    this.shelters = trackWetWorld(this.root, this.handle.queryWetExposureAt);
  }

  private background?: Promise<void>;

  private startBackground() {
    if (this.background) return this.background;
    const { source, world, quality, water, life, options } = this;
    const { min, max } = this.extent;
    const sound = createRegionalSound(options.ambiencePool, world, quality, {
      bounds: { min, max },
      spatial: this.spatial,
      water: water.meshes,
      inside: ({ x, y, z }) => this.wetExposureAt(x, y, z) <= 0,
    }).then((ambience) => {
      if (life.signal.aborted) ambience?.dispose();
      else this.ambience = ambience;
    });
    const flights = new Set(source.index.header.flights.map((f) => f.archetype));
    this.background = Promise.all([
      sound,
      ...[...flights].map((key) => this.models.load(key)),
    ]).then(
      () => {},
      (error: unknown) => {
        if (!this.disposed) this.failures.push({ label: 'regional background', error });
      },
    );
    return this.background;
  }

  private async enter() {
    const { header, tiles } = this.source.index;
    const { start } = this.world;
    // A world that starts beyond its edge can be looked at. Without a ring no cell is clear to walk.
    const ring = new Set(spawnRing({ ...header, position: start.position }));
    const bm = header.blockMeters;
    const position = start.position.map((v) => v * bm) as [number, number, number];
    const camera = this.options.camera ?? this.spawnCamera(position);
    this.lookFrom(camera);
    this.retarget(0);
    const collision = [...ring].map((key) => {
      const tile = tiles.get(key);
      if (!tile) throw new Error('Missing spawn cell ' + key);
      return this.spatial.load(tile.x, tile.z, this.life.signal);
    });
    await Promise.all([...collision, this.stream.enter(ring, this.inView, this.rank)]);
    this.life.signal.throwIfAborted();
    this.afterSwap();
    this.lookFrom(position);
    this.entryPoint = this.eyePoint.clone();
    for (;;) {
      this.furnish(true, true);
      const pending = this.interiors.loading();
      if (!pending) break;
      await pending;
      this.life.signal.throwIfAborted();
    }
    if (this.interiors.issues.size)
      throw new Error('Regional spawn room: ' + this.stats().lastError);
    this.afterSwap();
    this.lookFrom(camera);
  }

  private spawnCamera(position: [number, number, number]) {
    const { start } = this.world;
    const size = this.options.renderer.getDrawingBufferSize?.(new THREE.Vector2());
    const camera = new THREE.PerspectiveCamera(
      start.camera.fov,
      size?.y ? size.x / size.y : 1,
      0.01,
      Math.max(2000, this.extent.reach),
    );
    camera.position.fromArray(position);
    camera.lookAt(new THREE.Vector3().fromArray(start.target).multiplyScalar(this.extent.bm));
    camera.updateMatrixWorld();
    return camera;
  }

  private readonly inView = (tile: RegionalTileRecord) => {
    if (!this.viewed) return true;
    const { bm, side } = this.extent;
    const span = side * 2 ** tile.level;
    this.boxScratch.min.set(tile.x * span, tile.minTick * 0.5 * bm, tile.z * span);
    this.boxScratch.max.set((tile.x + 1) * span, tile.maxTick * 0.5 * bm, (tile.z + 1) * span);
    return this.frustum.intersectsBox(this.boxScratch.applyMatrix4(this.root.matrixWorld));
  };

  private playBlockCues(cues: readonly BlockCue[]) {
    const { options, root, source } = this;
    const { playback, localPack } = options;
    if (playback)
      for (const { cell, kind, name } of cues) {
        const position = new THREE.Vector3(...cell)
          .addScalar(0.5)
          .multiplyScalar(source.index.header.blockMeters);
        const at = {
          position,
          pack: localPack?.assets.some((a) => a.id === name) ? localPack : options.pack,
        };
        if (kind === 'sound') void playback.playSound(name, root, root, {}, at);
        else void playback.spawnVfx(name, root, root, { attach: 'world' }, undefined, at);
      }
  }
  async open(): Promise<AshfoxRegionalWorldHandle> {
    const { options, source, root, handle } = this;
    const { scene, signal } = options;
    try {
      options.renderer.domElement?.addEventListener('webglcontextlost', this.releaseContext, {
        signal: this.life.signal,
      });
      options.renderer.domElement?.addEventListener('webglcontextrestored', this.restoreContext, {
        signal: this.life.signal,
      });
      this.weather.setOcclusionQuery((wx, wz) =>
        Math.max(this.roofAt(wx, wz), this.queries.heightAt(wx, wz) ?? -Infinity),
      );
      (this.sceneData().__ashfoxBeforeRender ??= []).push(this.beforeRender);
      this.reader = createRegionalTileReader(source, this.world.water.length);
      this.textures.bind(root);
      // The bake links go ahead of the post queue. Read the ring while both link.
      this.skyReady = this.prepareSky();
      this.ensureProducers(options.enableAtmosphere ?? true);
      if (
        options.camera instanceof THREE.PerspectiveCamera &&
        'isWebGLRenderer' in options.renderer
      )
        this.preparation = this.ensurePost().prewarm(scene, options.camera, {
          producers: this.producers,
        });
      // Queue the fullscreen passes before mounting scene producers. The second
      // prewarm sees the actual weather fog and the occupied point casters.
      (options.parent ?? scene).add(root);
      this.lighting.attachPointShadows(scene);
      // Binding needs the atmosphere, but neither binding nor the occupied
      // links depend on completion of the display sky or fullscreen programs.
      const skyLinks = this.skyReady.then(() => this.programs.linked());
      const entry = this.queueEntry(),
        loader = this.reader.loader;
      [this.voxels] = await Promise.all([
        Promise.all(
          [options.localPack, options.pack].map((pack) =>
            regionalBlocksFromPack(pack, options.fetchFn ?? fetch, signal!),
          ),
        ).then((blocks) =>
          loadRegionalVoxels(
            source,
            this.world.artDirection.palette,
            loader,
            this.spatial,
            root,
            options.renderer,
            options.fetchFn ?? fetch,
            this.life.signal,
            (name, indices) => this.textures.layers(name, indices, this.life.signal),
            (mesh, bind) => {
              bindWorldRootPom(
                mesh,
                root,
                { quality: this.quality, sunElevation: this.sunElevation },
                [mesh],
              );
              // Atmosphere variants must capture the page vertex inputs in their base hook.
              bind();
              this.atmosphere?.prepareRoot(mesh, [mesh]);
            },
            () => this.voxelSight(),
            () => this.stream.coverage(),
            this.models,
            (cover) => this.draw.publishFragments(cover),
            blocks.flat(),
          ),
        ),
        entry,
        skyLinks,
        this.preparation,
      ]);
      this.stream.pages = this.voxels;
      this.voxels.show(this.stream.shown());
      this.compile(this.voxels.entryMeshes());
      this.voxels.operations.subscribe((_, cues) => {
        this.playBlockCues(cues);
        if (this.voxels!.contacts.fixturesChanged) {
          this.syncLights(this.draw.placements());
          this.furnish();
        }
        this.weather.markOcclusionDirty();
      });
      this.skyReady = undefined;
      if (this.post && options.camera instanceof THREE.PerspectiveCamera)
        this.preparation = this.post.prewarm(scene, options.camera, { producers: this.producers });
      this.entered = true;
      await this.appear();
      signal?.throwIfAborted();
      return handle;
    } catch (error) {
      await this.preparation?.catch(() => undefined);
      this.dispose();
      throw error;
    }
  }

  private async prepareSky(): Promise<void> {
    const { options } = this;
    const { renderer } = options;
    if (!(options.enableAtmosphere ?? Boolean(renderer))) return;
    this.releaseSky = registerSkyBakeOwner(renderer);
    this.programs.track(startSkyBakes(renderer));
    await this.programs.linked();
    this.life.signal.throwIfAborted();
    await prepareWorldSky(this.root, () => this.attachAtmosphere(options.camera), this.life.signal);
    this.life.signal.throwIfAborted();
  }

  private async queueEntry() {
    await Promise.all([this.enter(), this.skyReady]);
    this.life.signal.throwIfAborted();
    this.actors.update(0, this.activeTime);
    this.compile(this.root);
  }

  private createDraw() {
    const { options, water } = this;
    return createRegionalDraw(
      {
        root: this.root,
        sample: (x, y, z) => this.voxels?.operations.sample(x, y, z),
        design: (id, base) => this.voxels?.contacts.design(id, base) ?? base,
        context: () => options.renderer.getContext?.() as WebGL2RenderingContext | undefined,
        waterMeshes: water.meshes,
        adoptWaterConfig: water.adoptExportedConfig,
        atmosphere: () => this.atmosphere,
        pomOptions: () => ({ quality: this.quality, sunElevation: this.sunElevation }),
        bindFlora: (holder, meshes) =>
          bindChunkFloraMeshes(
            holder,
            this.clock,
            this.floraClones,
            this.floraSun,
            this.floraEnvironment,
            meshes,
          ),
        compile: (holder) => {
          water.prepare(holder);
          // Entry prepares the occupied batches together after placement.
          if (this.entered) this.compile(holder);
        },
        uniformsOf: (material) =>
          (
            options.renderer.properties?.get(material) as {
              uniforms?: Record<string, THREE.IUniform>;
            }
          )?.uniforms,
      },
      this.source.index.header,
      this.models.models,
    );
  }

  private createFloraEnvironment() {
    const windSpeed = () => this.profile?.windSpeed ?? 0;
    return {
      get windSpeed() {
        return windSpeed();
      },
      sunColor: { value: new THREE.Color(1, 1, 1) },
      alphaToCoverage: false,
    };
  }

  private sceneData() {
    return this.options.scene.userData as {
      __ashfoxBeforeRender?: RegionalWorld['beforeRender'][];
      __ashfoxPhase2Producers?: Phase2ProducerBundle;
    };
  }

  private applyWind(): void {
    const speed = this.profile?.windSpeed ?? 0;
    this.wind.x = speed * 0.9;
    this.wind.z = speed * 0.35;
  }

  private occupiedMeshes() {
    const batch = new THREE.Group();
    this.root.traverseVisible((object) => {
      if (
        object instanceof THREE.Mesh &&
        (!(object instanceof THREE.InstancedMesh) || object.count)
      )
        batch.children.push(object);
    });
    return batch;
  }

  /** Starts the programs of new objects before the frame that first draws them. */
  private compile(holder: THREE.Object3D): void {
    if (!this.attachedCamera || this.programs.disposed) return;
    // Three compiles invisible meshes too. At entry reach() has already split
    // the occupied batches. Keep empty twins out of every pass, including post.
    const entry = holder === this.root && !this.entered;
    const batch = entry ? this.occupiedMeshes() : holder;
    const camera = this.attachedCamera;
    this.producers?.hookGi(holder);
    this.programs.start(batch, camera, !!this.post);
    if (!this.entered && this.post) this.programs.prime(batch, camera);
    if (holder === this.root) {
      if (this.entered) this.draw.reach(resolveCameraWorldPosition(camera, this.cameraPosition));
      if (entry)
        this.draw.withDoorRelief(batch, (doors) => this.programs.start(doors, camera, !!this.post));
    }
    if (this.post && this.attachedCamera instanceof THREE.PerspectiveCamera) {
      const task = this.post.prewarm(
        this.options.scene,
        this.attachedCamera,
        { producers: this.producers },
        {
          holder: batch,
          sky: holder === this.root ? this.sky : undefined,
          water:
            holder === this.root && this.world.water.length
              ? this.producers?.depthSurface
              : undefined,
          track: (materials) => this.programs.track(materials),
        },
      );
      if (!this.entered) this.programs.primeIds(batch, this.attachedCamera);
      task.catch((error: unknown) => this.failures.push({ label: 'post preparation', error }));
    }
    this.programs.track(
      this.lighting.compilePointShadows(this.options.renderer, batch, this.attachedCamera),
    );
  }

  private readonly reveals = new Set<Promise<void>>();

  /** Keep a new actor or emitter hidden while it links, even if a later frame replaces it. */
  private reveal(holder: THREE.Object3D, ready?: () => void, failed?: () => void): void {
    this.compile(holder);
    const current = () => !this.disposed && !!holder.parent;
    const linked = this.programs.linked(current);
    if (!linked) return ready?.();
    holder.visible = false;
    const shown = linked
      .then(
        () => {
          if (!current()) return;
          holder.visible = true;
          ready?.();
        },
        (error: unknown) => {
          if (!current()) return;
          this.failures.push({ label: holder.name, error });
          failed?.();
        },
      )
      .finally(() => this.reveals.delete(shown));
    this.reveals.add(shown);
  }

  private async appear(): Promise<void> {
    this.root.visible = false;
    if (this.sky) this.sky.visible = false;
    await Promise.all([this.programs.linked(), this.preparation, ...this.reveals]);
    this.life.signal.throwIfAborted();
    this.root.visible = true;
    if (this.sky) this.sky.visible = true;
  }

  private voxelSight(): VoxelSight {
    const span = 16 * this.extent.bm;
    const brick = (p: THREE.Vector3) => p.clone().divideScalar(span).floor().toArray();
    // A host camera can start far from the player. Sweep the spawn column
    // for support while keeping the camera frustum and its interaction ring.
    const camera = brick(this.eyePoint);
    const eye = this.entered
      ? camera
      : new THREE.Vector3().fromArray(this.world.start.position).divideScalar(16).floor().toArray();
    const target = this.prospective;
    const ahead = target
      ? brick(target.position)
      : !this.entered && !camera.every((v, i) => v === eye[i])
        ? camera
        : undefined;
    const current =
      this.viewed &&
      new THREE.Frustum().setFromProjectionMatrix(
        this.projection.clone().multiply(this.root.matrixWorld),
      );
    const next =
      target &&
      new THREE.Frustum().setFromProjectionMatrix(
        target.projection.clone().multiply(target.view).multiply(target.model),
      );
    const box = this.boxScratch;
    const reach = LOOK_QUALITY_TIERS[this.quality].csmMaxFar;
    const sun = this.sun.clone().transformDirection(this.root.matrixWorld.clone().invert());
    return {
      casts: (at) => {
        if (!this.options.renderer.shadowMap?.enabled || sun.y <= 0) return false;
        box.min.fromArray(at).multiplyScalar(span);
        box.max.copy(box.min).addScalar(span);
        return !!(
          (current && voxelShadowInView(current, box, sun, reach)) ||
          (next && voxelShadowInView(next, box, sun, reach))
        );
      },
      eye,
      ahead,
      position: this.entered
        ? this.eyePoint.clone().divideScalar(this.extent.bm).toArray()
        : this.world.start.position,
      target: target
        ? target.position.clone().divideScalar(this.extent.bm).toArray()
        : ahead
          ? this.eyePoint.clone().divideScalar(this.extent.bm).toArray()
          : undefined,
      sees: (at, max) => {
        box.min.fromArray(at).multiplyScalar(span);
        if (max) box.max.fromArray(max).multiplyScalar(span);
        else box.max.copy(box.min).addScalar(span);
        return (
          (current
            ? current.intersectsBox(box)
            : at[1] <= eye[1] + 1 && (max?.[1] ?? at[1] + 1) > eye[1] - 1) ||
          !!next?.intersectsBox(box)
        );
      },
    };
  }

  private lookFrom(target: THREE.Camera | readonly [number, number, number]): void {
    if (Array.isArray(target)) {
      this.viewed = undefined;
      this.eyePoint.fromArray(target);
    } else {
      const viewed = (this.viewed = target as THREE.Camera);
      resolveCameraWorldPosition(viewed, this.eyePoint);
      this.projection.multiplyMatrices(viewed.projectionMatrix, viewed.matrixWorldInverse);
      this.frustum.setFromProjectionMatrix(this.projection);
    }
    this.draw.reach(this.eyePoint);
    this.root.worldToLocal(this.eyePoint);
    this.eye[0] = Math.floor(this.eyePoint.x / this.extent.bm);
    this.eye[1] = Math.floor(this.eyePoint.z / this.extent.bm);
  }

  /** Bound the derivative of clip.xy / clip.w over the displaced tile. Linear
   * clip coordinates take their extrema at corners. Use the nearest w even
   * for the farthest off-axis edge, including asymmetric and orthographic lenses.
   */
  private edgeScale(tile: RegionalTileRecord, m: THREE.Matrix4, size: THREE.Vector2): number {
    const { bm, side } = this.extent;
    const span = side * 2 ** tile.level;
    const d = tile.wayEdgeErrorBlocks * bm;

    if (!(size.x > 0 && size.y > 0)) return Infinity;
    let depth = Infinity;
    let radius = 0;
    for (const x of [tile.x * span - d, (tile.x + 1) * span + d]) {
      for (const z of [tile.z * span - d, (tile.z + 1) * span + d]) {
        for (const y of [(tile.minTick * bm) / 2 - d, (tile.maxTick * bm) / 2 + d]) {
          const q = new THREE.Vector4(x, y, z, 1).applyMatrix4(m);
          if (!(q.w > 0 && Math.abs(q.z) < q.w)) return Infinity;
          depth = Math.min(depth, q.w);
          radius = Math.max(radius, Math.hypot(q.x * size.x, q.y * size.y) / q.w);
        }
      }
    }
    const row = (i: number) =>
      new THREE.Vector3(m.elements[i]!, m.elements[i + 4]!, m.elements[i + 8]!);
    const a = row(0).multiplyScalar(size.x);
    const b = row(1).multiplyScalar(size.y);
    const norm = Math.sqrt(
      (a.lengthSq() + b.lengthSq() + Math.hypot(a.lengthSq() - b.lengthSq(), 2 * a.dot(b))) / 2,
    );
    return (bm * (norm + radius * row(3).length())) / depth;
  }

  private prepareView(camera?: THREE.Camera, output?: readonly [number, number]): void {
    if (!camera) {
      this.prospective = undefined;
      this.stream.prepare();
      return;
    }
    const position = resolveCameraWorldPosition(camera, new THREE.Vector3());
    this.root.worldToLocal(position);
    const view = camera.matrixWorldInverse.clone();
    const projection = camera.projectionMatrix.clone();
    const model = this.root.matrixWorld.clone();
    const size = output
      ? new THREE.Vector2(...output)
      : this.options.renderer.getDrawingBufferSize(new THREE.Vector2());
    if (!(size.x > 0 && size.y > 0)) throw new RangeError('The physical viewport must be positive');
    this.prospective = { position, view, projection, model, size };
    const m = projection.clone().multiply(view).multiply(model);
    const half = size.clone().multiplyScalar(0.5);
    this.stream.prepare(
      (tile) => this.edgeScale(tile, m, half),
      [Math.floor(position.x / this.extent.bm), Math.floor(position.z / this.extent.bm)],
      REACH[this.quality],
    );
  }

  private retarget(reach: number): void {
    const camera = this.viewed;
    const size = camera && this.options.renderer.getDrawingBufferSize?.(new THREE.Vector2());
    if (!camera || !size || !(size.x > 0 && size.y > 0)) {
      this.stream.retarget(this.eye, reach);
      return;
    }
    const target = this.prospective;
    const apply =
      !!target &&
      target.view.equals(camera.matrixWorldInverse) &&
      target.projection.equals(camera.projectionMatrix) &&
      target.model.equals(this.root.matrixWorld) &&
      target.size.equals(size);
    if (apply) this.prospective = undefined;
    const m = this.projection.clone().multiply(this.root.matrixWorld);
    size.multiplyScalar(0.5);
    this.stream.retarget(this.eye, reach, (tile) => this.edgeScale(tile, m, size), apply);
  }

  /** Nearer tiles first, those out of view half as urgent. */
  private readonly rank = (tile: RegionalTileRecord): number => {
    const { bm, side } = this.extent;
    const span = side * 2 ** tile.level;
    const box = this.boxScratch;
    box.min.set(tile.x * span, tile.minTick * 0.5 * bm, tile.z * span);
    box.max.set((tile.x + 1) * span, tile.maxTick * 0.5 * bm, (tile.z + 1) * span);
    const { x, z } = this.eyePoint;
    if (x >= box.min.x && x < box.max.x && z >= box.min.z && z < box.max.z) return 0;
    const away = box.distanceToPoint(this.eyePoint);
    box.applyMatrix4(this.root.matrixWorld);
    return this.viewed && !this.frustum.intersectsBox(box) ? away * 2 + side : away;
  };

  private ensureProducers(sun: boolean): void {
    const point = this.lighting.hasPointShadows();
    if (
      !this.warnedShadows &&
      this.options.renderer.shadowMap?.enabled === false &&
      (sun || point)
    ) {
      this.warnedShadows = true;
      const lights = sun && point ? 'sun and point' : sun ? 'sun' : 'point';
      const message = `World ${lights} shadows are off. Set renderer.shadowMap.enabled = true before creating the runtime to enable them.`;
      if (this.options.onDiagnostic)
        this.options.onDiagnostic({ code: 'world.shadows_disabled', message });
      else THREE.warn(message);
    }
    if (this.producers) return;
    this.producers = createPhase2FrameController({
      roomField: this.lighting.rooms,
      root: this.root,
      renderer: this.options.renderer,
      tier: this.quality,
      getResidentChunks: this.bricks.resident,
      eye: this.eyePoint,
    });
    this.sceneData().__ashfoxPhase2Producers = this.producers;
    this.bricks.sync(this.stream.shown());
  }

  private syncRayState(): void {
    syncWorldRayState(
      this.producers,
      this.skyFill,
      this.lighting,
      this.water.meshes,
      this.areaLights,
    );
  }

  private syncWaterAtmo(wetOnly = false): void {
    const wet = this.wetness.getState();
    this.water.syncWetness(
      wet.rainIntensity,
      wet.surfaceWetness,
      this.wetness.getRippleTime(),
      this.wetness.getRippleRate(),
    );
    this.syncRayState();
    const { atmosphere } = this;
    if (wetOnly || !atmosphere) return;
    const env = atmosphere.getWaterEnv();
    this.sun.copy(env.sunDir);
    this.sunElevation.value = this.sun.y;
    this.floraEnvironment.sunColor.value.copy(env.sunColor);
    this.water.syncEnv(env);
  }

  private syncLights(placements: ReturnType<typeof this.draw.placements>): void {
    const present = placements.filter(({ archetype }) => !this.models.errors.has(archetype));
    this.fixtures = regionalFixtures(
      this.source.index.header,
      present,
      this.switches,
      this.queries.sheltered,
      this.voxels?.contacts,
    );
    this.lighting.setLights({ ...this.worldState, ...this.fixtures });
  }

  /** Hands the lamps, emitters and actors of what is shown now to their owners. */
  private syncFixtures(): void {
    const placements = this.draw.placements();
    this.actors.place(placements);
    this.syncLights(placements);
    const { emitters } = this.fixtures;
    const ids = emitters.map(({ seed, preset }) => `${seed} ${preset}`).sort();
    if (ids.join() === this.emitted) return;
    this.emitted = ids.join();
    // The old controller goes last: disposing it first would release the program both use.
    this.incoming?.dispose();
    this.incoming = undefined;
    if (!emitters.length) {
      this.particles?.dispose();
      this.particles = undefined;
      return;
    }
    const next = createWorldParticlesController(this.root, emitters, {
      quality: this.quality,
      particleBudget: this.particleBudget,
      presets: this.world.worldState.life.ambientPresets,
    });
    this.incoming = next;
    this.reveal(
      next.group,
      () => {
        this.particles?.dispose();
        this.particles = next;
        this.incoming = undefined;
      },
      () => {
        next.dispose();
        this.incoming = undefined;
      },
    );
  }

  private afterSwap(): void {
    if (this.draw.flush()) this.syncShown();
    for (const event of this.events.splice(0)) {
      for (const listener of this.listeners) listener(event);
    }
  }

  /** Hands what is shown now to everything that reads it. */
  private syncShown(): void {
    this.voxels?.show(this.stream.shown());
    this.syncRoofs();
    this.syncFixtures();
    this.bricks.sync(this.stream.shown());
    this.water.syncBinding();
    if (this.shore.sync(this.draw.banks)) this.atmosphere?.setShoreMap(this.shore.map);
    this.syncWaterAtmo();
    this.weather.markOcclusionDirty();
  }

  private async streamAround(
    target: THREE.Camera | readonly [number, number, number],
  ): Promise<RegionalStreamStats> {
    if (this.disposed) return this.stats();
    this.entryPoint = undefined;
    await this.startBackground();
    if (this.disposed) return this.stats();
    this.lookFrom(target);
    this.retarget(REACH[this.quality]);
    this.furnish();
    await this.stream.settle(this.rank, () => this.furnish());
    if (this.stream.pageError) return this.stats();
    while (!this.disposed) {
      this.furnish();
      const loading = this.interiors.loading();
      if (!loading) break;
      await loading;
    }
    if (this.disposed) return this.stats();
    this.afterSwap();
    // A still of this view has its light only once the bricks of the shown tiles are in.
    await this.stream.settle(this.rank, () => this.furnish());
    if (this.disposed) return this.stats();
    this.afterSwap();
    this.actors.update(0, this.activeTime);
    await Promise.all(this.reveals);
    // A failed replacement keeps its previous cover and its tile failure report.
    const settled = this.stats();
    if (this.disposed || settled.failed || !this.post || !this.attachedCamera) return settled;
    const camera = Array.isArray(target) ? this.attachedCamera : (target as THREE.Camera);
    try {
      // Settlement can resize a batch or bring its other relief material into view.
      const batch = this.occupiedMeshes();
      // A host can also draw the settled scene directly to its canvas.
      this.programs.surface(batch, camera);
      if (this.sky) this.programs.surface(this.sky, camera);
      this.programs.start(batch, camera, true);
      this.programs.track(this.lighting.compilePointShadows(this.options.renderer, batch, camera));
      await this.programs.linked();
      return this.stats();
    } catch (error) {
      return { ...settled, readyForView: false, failed: 1, lastError: String(error) };
    }
  }

  /** Follows the eye with the interiors; of the shown tiles exactly one has each placement. */
  private furnish(still = true, insideOnly = false): void {
    const ground = this.stream.shown().map((tile) => {
      const key = regionalTileKey(tile.level, tile.x, tile.z);
      return { tile, placements: this.stream.mountedOf(key)!.placements };
    });
    const { header } = this.source.index;
    const bm = header.blockMeters;
    this.interiors.update(
      ground,
      this.eyePoint,
      this.events,
      (standing) =>
        this.lighting.rooms.setRooms(
          standing.map((at): RoomPlacement => {
            const base = header.archetypes[at.archetype]!;
            const design = this.voxels?.contacts.design(at.id, base) ?? base;
            return {
              id: at.id,
              interior: design.interior!,
              lights: design.lights,
              matrix: regionalPlacementMatrix(
                header,
                { pivot: [0, 0] },
                at,
                new THREE.Matrix4(),
              ).scale(new THREE.Vector3(bm, bm, bm)),
            };
          }),
          bm,
          still,
        ),
      insideOnly,
      still,
    );
  }

  private stats(): RegionalStreamStats {
    const tiles = this.stream.stats();
    const stats = {
      ...tiles,
      readyForView: tiles.readyForView && this.interiors.readyForView,
      ...this.voxels?.stats(),
      ...this.textures.uploads.stats(),
      dependencyBytes: this.source.residency.bytes,
      retiredSlots: this.draw.slots.retired,
    };
    const failed = this.failures[0];
    const { issues } = this.interiors;
    if (!failed && !issues.size) return stats;
    return {
      ...stats,
      failed: stats.failed + this.failures.length + issues.size,
      lastError:
        stats.lastError ??
        issues.values().next().value?.reason ??
        (failed ? `${failed.label}: ${String(failed.error)}` : null),
    };
  }

  private syncRoofs(): void {
    const { header } = this.source.index;
    const placed = new THREE.Matrix4();
    this.roofs = this.draw.placements().flatMap((placement) => {
      const model = this.models.models.get(placement.archetype);
      if (!model || model.crowd) return [];
      regionalPlacementMatrix(header, header.archetypes[placement.archetype]!, placement, placed);
      return [model.bounds.clone().applyMatrix4(placed)];
    });
    this.shelters.invalidate();
  }

  /** Top of the highest placed archetype over the point, as a shelter against rain and sky. */
  private roofAt(x: number, z: number): number {
    let top = -Infinity;
    for (const { min, max } of this.roofs) {
      if (x >= min.x && x <= max.x && z >= min.z && z <= max.z) top = Math.max(top, max.y);
    }
    return top;
  }

  private wetExposureAt(wx: number, wy: number, wz: number): number {
    const at = this.root.worldToLocal(this.exposurePoint.set(wx, wy, wz));
    const span = this.queries.sampleVerticalSpanAt(at.x, at.z, at.y);
    if (span?.subterranean && at.y <= span.ceilingY) return span.skyAccess;
    return at.y < this.roofAt(at.x, at.z) - 0.5 ? 0 : 1;
  }

  private fogMultAt(camera?: THREE.Camera): number {
    const mult = this.profile?.fogMultiplier ?? 1;
    if (mult === 1 || !camera) return mult;
    const at = resolveCameraWorldPosition(camera, this.cameraPosition);
    return this.wetExposureAt(at.x, at.y, at.z) <= 0 ? 1 : mult;
  }

  /** The stages and weathers as the root states them, so that a host may put its own there. */
  private stated(): AshfoxWorldStateMeta {
    return (this.root.userData.worldMeta as { worldState: AshfoxWorldStateMeta }).worldState;
  }

  private stageNamed(stage: string) {
    return this.stated().timeStages.find((s) => s.stage === stage);
  }

  private applyAtmo(bake = false, camera = this.attachedCamera): void {
    const anchor = this.stageNamed(this.activeTime);
    if (!anchor) return;
    const stage = sampleWorldTime(this.stated().timeStages, anchor, this.stageFraction);
    this.appliedFogMult = this.fogMultAt(camera);
    if (this.atmosphere) {
      this.atmosphere.setStage(stage, { weatherMultiplier: this.appliedFogMult, bake });
      this.syncWaterAtmo();
      return;
    }
    const density = stage.fogDensity * this.appliedFogMult;
    this.options.scene.fog = new THREE.FogExp2(stage.fogColor, density);
  }

  private attachAtmosphere(camera?: THREE.Camera, enabled = true): AshfoxWorldAtmosphere {
    this.attachedCamera = camera ?? this.attachedCamera;
    if (this.activeCamera) applyWorldLens(this.attachedCamera, this.activeCamera);
    this.ensureProducers(enabled);
    const atmosphere = this.atmosphere ?? this.createAtmosphere(camera, enabled);
    this.syncWaterAtmo();
    return atmosphere;
  }

  private createAtmosphere(camera: THREE.Camera | undefined, enabled: boolean) {
    this.releaseSky ??= registerSkyBakeOwner(this.options.renderer);
    const atmosphere = createAshfoxWorldAtmosphere(this.options.scene, this.options.renderer, {
      quality: this.quality,
      wetnessController: this.wetness,
      startSky: (sky, anchors, fill) => {
        this.skyFill = fill;
        this.sky = sky;
        this.warmSky(anchors);
      },
    });
    this.atmosphere = atmosphere;
    atmosphere.attach(this.root, camera);
    atmosphere.setEnabled(enabled);
    atmosphere.setShoreMap(this.shore.map);
    this.draw.prepareAll();
    for (const entity of this.dynamicEntities) {
      prepareDynamicEntityWetExposure(entity);
      atmosphere.prepareRoot(entity);
    }
    this.applyAtmo(true);
    if (this.sky && this.attachedCamera)
      this.programs.start(this.sky, this.attachedCamera, !!this.post);
    if (this.entered) {
      this.compile(this.root);
      this.programs.finish();
    }
    return atmosphere;
  }

  private frame(dt: number, camera: THREE.Camera | undefined, still: boolean): void {
    if (this.activeCamera) applyWorldLens(camera, this.activeCamera);
    void this.startBackground();
    this.spatial.frame();
    this.frameDelta = still ? 0 : dt;
    if (camera) this.lookFrom(camera);
    this.retarget(REACH[this.quality]);
    // Finish the turn within approach range plus one tile of movement.
    // Once the camera leaves the spawn block, approach demand wins immediately.
    const approach = REGIONAL_INTERIOR_LOAD_METERS + this.extent.side;
    if (
      this.entryPoint &&
      (still ||
        !this.stream.fillingView(approach * 2 + this.extent.side) ||
        this.eyePoint.distanceToSquared(this.entryPoint) >= this.extent.bm ** 2)
    )
      this.entryPoint = undefined;
    this.stream.step(this.rank, still);
    this.furnish(still, !!this.entryPoint);
    this.afterSwap();
    if (dt > 0) {
      this.water.advanceTime(dt);
      this.clock.advance(dt);
    }
    this.water.updateUnderwater(this.options.scene, camera);
    if (camera) this.shelter(camera);
    if (!still) this.wetness.update(dt);
    this.updateSky(dt, camera, still);
    this.updateLife(dt, camera, still);
  }

  /** What the camera being under a roof or the ground changes. */
  private shelter(camera: THREE.Camera): void {
    const at = resolveCameraWorldPosition(camera, this.cameraPosition);
    if (this.fogMultAt(camera) !== this.appliedFogMult) this.applyAtmo(false, camera);
    const local = this.root.worldToLocal(this.exposurePoint.copy(at));
    const underground = this.queries.subterraneanFactor(local.x, local.y, local.z);
    this.atmosphere?.setSubterraneanFactor(underground);
    this.water.setSubterraneanFactor(underground);
  }

  private updateSky(dt: number, camera: THREE.Camera | undefined, still: boolean): void {
    const { atmosphere } = this;
    if (atmosphere?.isActive()) {
      if (still && camera) atmosphere.updateStill(camera);
      else if (atmosphere.update(camera, dt)) this.syncWaterAtmo();
    } else {
      atmosphere?.syncWetness();
      this.lighting.update(camera, still ? 0 : dt);
    }
  }

  private updateLife(dt: number, camera: THREE.Camera | undefined, still: boolean): void {
    const { activeTime, wind, profile } = this;
    const sky = () => this.atmosphere?.getSkyColor();
    this.weather.update(dt, activeTime, wind, camera, sky(), profile?.precipKind);
    this.draw.lightWindows(this.lighting.rooms.windows);
    if (!still) this.voxels?.operations.advance(dt, (name) => this.draw.animateBlock(name));
    this.draw.animate(still ? null : this.clock.value, this.eyePoint);
    this.actors.update(still ? 0 : dt, activeTime);
    if (this.particles) {
      const at =
        camera && this.root.worldToLocal(resolveCameraWorldPosition(camera, this.cameraPosition));
      this.particles.update(dt, activeTime, wind, at, camera, sky(), profile?.preset);
    }
    this.syncWaterAtmo(!still);
    if (!still) this.updateSound(camera);
    for (const entity of this.dynamicEntities) {
      syncDynamicEntityWetExposure(entity, this.handle.queryWetExposureAt);
    }
  }

  private updateSound(camera: THREE.Camera | undefined): void {
    if (!this.ambience) return;
    let strongest = 1;
    for (const preset of this.worldState.weatherPresets) {
      strongest = Math.max(strongest, preset.windSpeed);
    }
    this.ambience.update(
      camera ?? this.options.camera,
      this.activeTime,
      this.wetness.getState().rainIntensity,
      (this.profile?.windSpeed ?? 0) / strongest,
    );
  }

  private readonly beforeRender = (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ): void => {
    if (this.disposed) return;
    this.lighting.renderPointShadows(renderer, scene, camera);
    this.water.updateUnderwater(scene, camera, true);
  };

  private setQuality(tier: LookQualityTier): void {
    if (this.disposed || this.quality === tier) return;
    const quality = (this.quality = readWorldQuality(tier));
    (this.root.userData.worldMeta as { quality?: LookQualityTier }).quality = quality;
    this.weather.setQuality(quality);
    this.lighting.setQuality(quality, this.options.scene);
    updateWorldPomQuality(this.root, quality);
    this.ambience?.setQuality(quality);
    this.particles?.setQuality(quality);
    this.incoming?.setQuality(quality);
    const attached = this.atmosphere?.isAttached();
    const enabled = this.atmosphere?.isActive();
    this.atmosphere?.dispose();
    this.atmosphere = undefined;
    this.sky = undefined;
    this.skyFill = undefined;
    this.water.setQuality(quality);
    this.producers?.setTier(quality);
    this.cadence = 0;
    this.slowFrames = 0;
    this.effectWeight = 1;
    this.post?.setTier(quality);
    if (attached) this.attachAtmosphere(this.attachedCamera, enabled);
  }

  private setTimeStage(stage: string, fraction = 0) {
    const hit = this.stageNamed(stage);
    if (!hit) return undefined;
    const next = sampleWorldTime(this.stated().timeStages, hit, fraction);
    if (this.activeTime === next.stage && this.stageFraction === (next.fraction ?? 0)) return next;
    this.activeTime = next.stage;
    this.stageFraction = next.fraction ?? 0;
    if (!fraction) this.post?.resetHistory();
    this.lighting.setStage(next.stage);
    this.applyAtmo(true);
    return next;
  }

  private setWeather(preset: string) {
    const hit = this.stated().weatherPresets.find((w) => w.preset === preset);
    if (!hit) return undefined;
    this.profile = hit;
    this.weather.setProfile(hit);
    this.applyWind();
    this.atmosphere?.syncWetness();
    this.applyAtmo();
    this.syncWaterAtmo(true);
    return hit;
  }

  private setWetness(partial: Parameters<WetnessController['setWetness']>[0]) {
    const next = this.wetness.setWetness(partial);
    this.atmosphere?.syncWetness();
    this.syncWaterAtmo(true);
    return next;
  }

  private bindDynamicEntity(entity: THREE.Object3D): () => void {
    const { handle, dynamicEntities } = this;
    if (this.disposed) throw new Error('Owning world is disposed');
    if (ENTITY_OWNERS.has(entity)) throw new Error('Entity already has an owning world');
    ENTITY_OWNERS.set(entity, handle);
    const detach = (): void => {
      dynamicEntities.delete(entity);
      if (ENTITY_OWNERS.get(entity) === handle) ENTITY_OWNERS.delete(entity);
      this.atmosphere?.releaseRoot(entity);
    };
    try {
      prepareDynamicEntityWetExposure(entity);
      dynamicEntities.add(entity);
      this.atmosphere?.prepareRoot(entity);
      syncDynamicEntityWetExposure(entity, handle.queryWetExposureAt);
    } catch (error) {
      detach();
      throw error;
    }
    return () => {
      if (dynamicEntities.has(entity)) detach();
    };
  }

  // Three rebuilds its caches on restore. Retire their disposal listeners while
  // they still refer to this context, keeping the resident CPU data intact.
  private readonly releaseContext = (): void => {
    this.textures.uploads.pause();
    this.releasePasses();
    this.draw.releaseContext();
    this.textures.releaseContext();
    this.water.releaseContext();
    for (const particles of [this.particles, this.incoming])
      if (particles) particleTextureRelease.get(particles.group)?.();
    this.lighting.rooms.texture?.dispose();
    this.shore.map.texture.dispose();
    this.sky?.geometry.dispose();
  };

  private readonly restoreContext = (): void => {
    this.textures.uploads.resume();
    this.programs = createRegionalPrograms(
      this.options.renderer,
      this.options.scene,
      this.life.signal,
    );
    const active = this.atmosphere?.isActive() ?? false;
    if (active && this.sky)
      this.warmSky(
        anchorSkyPrograms(
          this.options.renderer,
          this.sky.geometry,
          this.options.scene,
          this.attachedCamera,
        ),
      );
    this.ensureProducers(active);
    this.producers?.hookGi(this.root);
    this.syncRayState();
  };

  private warmSky(anchors: THREE.Material[]) {
    if (!anchors.length) return;
    this.programs.track(anchors);
    if (this.entered)
      this.programs
        .linked()
        ?.catch((error: unknown) => this.failures.push({ label: 'sky preparation', error }));
  }

  private releasePasses(): void {
    this.programs.dispose();
    this.post?.dispose();
    this.post = undefined;
    const sceneData = this.sceneData();
    if (this.producers && sceneData.__ashfoxPhase2Producers === this.producers)
      delete sceneData.__ashfoxPhase2Producers;
    this.producers?.dispose();
    this.producers = undefined;
  }

  private adaptPost(camera: THREE.Camera, dt: number, cut: boolean): number {
    camera.updateWorldMatrix(true, false);
    const moving = !this.previousView.equals(camera.matrixWorld);
    this.previousView.copy(camera.matrixWorld);
    if (cut || !(dt > 0 && dt < 0.25) || this.quality !== 'balanced') {
      this.slowFrames = 0;
      this.effectWeight = 1;
      return 1;
    }
    // Smooth the host's presentation interval, excluding missed frames during
    // a drag so sustained overload cannot become its own target.
    const target = this.cadence || 1 / 60;
    const late = dt > target * 1.5;
    if (!moving || !late) this.cadence = Math.min(1 / 60, target + (dt - target) / 4);
    this.slowFrames = moving ? THREE.MathUtils.clamp(this.slowFrames + (late ? 1 : -1), 0, 6) : 0;

    // Fade before skipping passes and give recovery the same hysteresis.
    const step = Math.min(dt, 0.05) / 0.1;
    if (this.slowFrames === 6) this.effectWeight = Math.max(0, this.effectWeight - step);
    if (this.slowFrames === 0) this.effectWeight = Math.min(1, this.effectWeight + step);
    return THREE.MathUtils.smoothstep(this.effectWeight, 0, 1);
  }

  private ensurePost() {
    return (this.post ??= new AshfoxPostGraph(this.options.renderer, this.quality));
  }

  private render(camera: THREE.Camera, options?: AshfoxWorldRenderOptions): boolean {
    const { producers, root } = this;
    const { renderer } = this.options;
    if (this.disposed || !renderer || !(camera instanceof THREE.PerspectiveCamera)) return false;
    const gl = renderer.getContext?.();
    if (!gl || gl.isContextLost() || !producers || producers.isDisposed()) return false;
    if (this.activeCamera) applyWorldLens(camera, this.activeCamera);
    const wet = this.wetness.getState();
    const env = this.atmosphere?.getWaterEnv();
    const meta = root.userData.worldMeta as Pick<RegionalScene, 'atmosphere'>;
    const post = this.ensurePost();
    if (options?.cameraCut) this.pendingExposureCut = true;
    if (this.pendingExposureCut && this.interiors.readyForView) {
      this.lighting.rooms.resetExposure();
      this.pendingExposureCut = false;
    }
    const dtSeconds = options?.dtSeconds ?? this.frameDelta;
    const effectWeight = this.adaptPost(camera, dtSeconds, Boolean(options?.cameraCut));
    const frame = {
      effectWeight,
      shaftIntensity: effectWeight,
      producers,
      exposureEv: sceneExposure(root),
      filmGrade: meta.atmosphere.grade,
      dtSeconds,
      windTime: this.clock.value,
      waveTime: this.water.time.value,
      surfaceWetness: wet.surfaceWetness,
      puddleCoverage: wet.puddleCoverage,
      rainIntensity: wet.rainIntensity,
      rippleTime: env?.rippleTime,
      envHorizon: env?.horizonColor,
      envZenith: env?.skyColor,
      envStorm: env?.cloudStorm,
      envCloudCover: env?.cloudCoverage,
      ...options,
      invalidHistory: options?.invalidHistory || this.lastRoom !== this.lighting.rooms.meteredRoom,
    };
    const release =
      this.voxels?.settled() && this.interiors.readyForView && this.stream.stats().readyForView
        ? this.voxels.operations.primary(camera, root)
        : undefined;
    try {
      post.render(this.options.scene, camera, frame);
    } finally {
      release?.();
    }
    if (gl.isContextLost()) return false;
    this.lastRoom = this.lighting.rooms.meteredRoom;
    return true;
  }

  private updateStill(camera: THREE.Camera, time: number): void {
    if (this.disposed) return;
    this.water.time.value = 0;
    this.clock.value = 0;
    this.weather.reset();
    this.lighting.reset();
    this.actors.reset();
    this.particles?.reset();
    this.frame(time, camera, true);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.options.signal?.removeEventListener('abort', this.stop);
    this.life.abort();
    this.options.playback?.retireOwner(this.root);
    this.ambience?.dispose();
    this.bricks.dispose();
    this.releasePasses();
    // Release the models charged to the last visible rooms before retiring the stream.
    this.interiors.update([], this.eyePoint, this.events);
    this.spatial.dispose();
    this.stream.dispose();
    this.source.residency.dispose();
    this.listeners.clear();
    this.shelters.dispose();
    this.actors.dispose();
    this.incoming?.dispose();
    this.particles?.dispose();
    this.draw.dispose();
    this.models.dispose();
    this.reader?.dispose();
    this.voxels = undefined;
    for (const material of this.reader?.materials.values() ?? []) {
      disposeRegionalMaterial(material);
    }
    this.textures.dispose();
    this.weather.dispose();
    const hooks = this.sceneData().__ashfoxBeforeRender;
    const at = hooks?.indexOf(this.beforeRender) ?? -1;
    if (at >= 0) hooks!.splice(at, 1);
    this.water.dispose(this.options.scene);
    this.shore.dispose();
    for (const entity of this.dynamicEntities) ENTITY_OWNERS.delete(entity);
    this.dynamicEntities.clear();
    this.atmosphere?.dispose();
    this.releaseSky?.();
    this.atmosphere = undefined;
    this.sky = undefined;
    this.skyFill = undefined;
    this.lighting.dispose();
    for (const clone of this.floraClones.values()) clone.dispose();
    releaseFloraDepthMaterials(this.clock);
    this.root.removeFromParent();
  }

  private createHandle(): AshfoxRegionalWorldHandle {
    const { world, root, queries, water, weather, clock } = this;
    const state = {
      time: () => this.activeTime,
      weather: () => this.profile?.preset ?? '',
      atmosphere: () => this.atmosphere,
      producers: () => this.producers,
      post: () => this.post?.getStats(),
    };
    return {
      id: world.id,
      spatial: this.spatial,
      pickBlock: (origin, displacement) => this.voxels?.operations.pick(origin, displacement),
      blockPart: (cell, joint) => this.voxels?.operations.blockPart(cell, joint),
      blockId: (name) => this.voxels?.operations.blockId(name),
      applyEdits: (expected, changes, occupants) =>
        Array.isArray(changes)
          ? this.voxels!.operations.submit(expected, changes, occupants)
          : { failure: 'invalid' },
      restore: (expected, bytes, occupants) =>
        bytes instanceof Uint8Array
          ? this.voxels!.operations.submit(expected, bytes, occupants)
          : { failure: 'invalid' },
      save: () => this.voxels!.operations.save(),
      onRevision: (listener) => this.voxels!.operations.subscribe(listener),
      world,
      root,
      get activeTimeStage() {
        return state.time();
      },
      get activeWeather() {
        return state.weather();
      },
      get atmosphere() {
        return state.atmosphere();
      },
      get weather() {
        return weather;
      },
      get producers() {
        return state.producers();
      },
      get postStats() {
        return state.post();
      },
      prepareView: (camera, size) => this.prepareView(camera, size),
      get revision() {
        return this.spatial.revision;
      },
      stats: () => this.stats(),
      shownTiles: () => this.stream.shown(),
      onTile: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      streamAround: (target) => this.streamAround(target),
      setCamera: (intent) => {
        if (this.disposed) return;
        setWorldCamera(root, intent, this.attachedCamera);
        this.post?.resetHistory();
        this.activeCamera = intent;
      },
      setQuality: (tier) => this.setQuality(tier),
      setLightEnabled: (placement, light, enabled) => {
        if (this.disposed) return;
        this.switches.set(`${placement}/${light}`, enabled);
        this.syncLights(this.draw.placements());
      },
      setTimeStage: (stage, fraction) => this.setTimeStage(stage, fraction),
      setWeather: (preset) => this.setWeather(preset),
      setWetness: (partial) => this.setWetness(partial),
      getWetness: () => this.wetness.getState(),
      queryWetExposureAt: (wx, wy, wz) => this.wetExposureAt(wx, wy, wz),
      bindDynamicEntity: (entity) => this.bindDynamicEntity(entity),
      impacts: this.lighting.impacts,
      getActiveNightLights: () => (this.activeTime === 'night' ? this.fixtures.nightLights : []),
      getActiveSubterraneanLights: () => this.fixtures.subterraneanLights,
      setWaterMaterial: water.setCustomMaterial,
      updateWater: (dt) => {
        if (this.disposed || !(dt > 0)) return;
        water.advanceTime(dt);
        clock.advance(dt);
      },
      updateFlora: (dt) => {
        if (!this.disposed && dt > 0) clock.advance(dt);
      },
      attachAtmosphere: (renderer, camera) => {
        if (renderer !== undefined && renderer !== this.options.renderer)
          throw new Error(
            'Cannot change the renderer of a loaded world. Open a new world on that renderer.',
          );
        return this.attachAtmosphere(camera);
      },
      render: (camera, options) => this.render(camera, options),
      update: (dt, camera) => {
        if (!this.disposed) this.frame(dt, camera, false);
      },
      updateStill: (camera, time = 1) => this.updateStill(camera, time),
      findPath: queries.findPath,
      heightAt: (wx, wz, refY) => queries.heightAt(wx, wz, refY),
      sampleVerticalSpanAt: (wx, wz, refY) => queries.sampleVerticalSpanAt(wx, wz, refY),
      isWalkableAt: (wx, wz, refY) => queries.isWalkableAt(wx, wz, refY),
      dispose: () => this.dispose(),
    };
  }
}

export async function loadRegionalWorld(
  options: AshfoxRegionalWorldOptions,
): Promise<AshfoxRegionalWorldHandle> {
  const deadline = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  const timer = setTimeout(
    () => deadline.abort(new Error('Regional entry deadline exceeded: ' + options.url)),
    30000,
  );
  try {
    const quality = readWorldQuality(options.quality ?? 'balanced');
    const fetchFn = options.fetchFn ?? fetch;
    const life = new AbortController();
    const stop = (): void => life.abort(signal.reason);
    const { url, sha256 } = options;
    const source = await openRegionalSource(url, {
      fetchFn,
      signal,
      sha256,
      residentBytes: RESIDENT_MB[quality] << 20,
    });
    const localPack = await regionalPack(source, url, signal);
    const sceneFile = await source.file(source.index.header.scene, signal);
    const world = readRegionalScene(sceneFile);
    signal?.throwIfAborted();
    const regional = new RegionalWorld(
      { ...options, localPack, signal },
      quality,
      source,
      world,
      life,
      stop,
    );
    signal?.addEventListener('abort', stop, { once: true });
    return await regional.open();
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
