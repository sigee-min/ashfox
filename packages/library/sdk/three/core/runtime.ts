import { motionLoader } from './motionSet';
import { resolveRelUrl } from './assetUrl';
import { loadPoseModule } from './actorPose';
import { actorRigPlugin } from './actorPose';
import { channelPlugin } from './channels';
import type * as THREE from 'three';
import { registerFeedback } from './gameplay/feedback';
import { bindModelStates, actorEngines, createActorInstance } from './actor';
import { threeAdapter, type AshfoxGltfLoaderLike } from './adapter';
import { cloneAshfoxScene, createInstancedGroup, createTemplateCache } from './assets';
import { bindChunkFloraMeshes, releaseFloraDepthMaterials } from './worldFlora';
import { createCrowdGroup } from './crowd';
import { verifyGameBytes, applySpawnTransform, CAM_SCRATCH, resolveWorldPos } from './helpers';
import { createHotReloadHandle } from './hotReload';
import { readImpactMatrix, type ImpactMatrix } from '../../spec/impact';
import { createSpriteHandlers } from './sprite';
import { registerSkyBakeOwner } from './worldAtmo';
import type {
  AshfoxActor,
  AshfoxCrowdHandle,
  AshfoxCrowdOptions,
  AshfoxEntityWorld,
  AshfoxHotReloadHandle,
  AshfoxInstancedGroup,
  AshfoxManifest,
  AshfoxRuntime,
  AshfoxRuntimeOptions,
  AshfoxSpawnOptions,
} from './types';
import { createServices } from './vfx';
import { syncDynamicEntityWetExposure, trackWetCrowd } from './worldWetExposure';
import { readGameAssetsManifest } from '../../spec/gameManifest';
import type { AshfoxRegionalWorldHandle } from './regionalTypes';
import {
  loadRegionalWorld,
  RegionalPresentation,
  type AshfoxRegionalWorldOptions,
} from './regionalWorld';

/**
 * Validates a game asset manifest (envelope and all closed nested kind
 * payloads) through the canonical wire schema before any asset is resolved.
 * A caller-supplied manifest may carry the host-only `baseUrl`; every other
 * key must match the `manifest.json` wire.
 */
function readAshfoxManifest(doc: unknown, supplied: boolean): AshfoxManifest {
  if (supplied && typeof doc === 'object' && doc !== null) {
    const wire = Object.fromEntries(Object.entries(doc).filter(([key]) => key !== 'baseUrl'));
    const manifest = readGameAssetsManifest(wire);
    if (manifest === wire) return doc as AshfoxManifest;
    return 'baseUrl' in doc ? { ...manifest, baseUrl: (doc as AshfoxManifest).baseUrl } : manifest;
  }
  return readGameAssetsManifest(doc);
}
async function loadCrowdWords(
  buffer: AshfoxCrowdOptions['batBuffer'],
  texture: string,
  base: string | undefined,
  fetchFn: typeof fetch | undefined,
) {
  if (buffer) return buffer instanceof Uint16Array ? buffer : new Uint16Array(buffer);
  if (!fetchFn) throw new Error('Missing fetchFn or batBuffer to load crowd BAT');
  const res = await fetchFn(resolveRelUrl(texture, base));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint16Array(await res.arrayBuffer());
}

function bindCrowdExposure(handle: AshfoxCrowdHandle, release: () => void) {
  const exposure = trackWetCrowd(handle);
  // Decorate only the bound methods so the group's live getters stay intact.
  const { setMatrix, setTransform, dispose } = handle;
  handle.setMatrix = (...args) => {
    setMatrix(...args);
    exposure.invalidate();
  };
  handle.setTransform = (...args) => {
    setTransform(...args);
    exposure.invalidate();
  };
  let crowdDisposed = false;
  handle.dispose = () => {
    if (crowdDisposed) return;
    crowdDisposed = true;
    exposure.dispose();
    dispose();
    release();
  };
}

interface RuntimeWorldDeps {
  readonly getManifest: () => Promise<AshfoxManifest>;
  readonly fetchFn: typeof fetch | undefined;
  readonly playback: AshfoxRegionalWorldOptions['playback'];
  readonly ambiencePool: AshfoxRegionalWorldOptions['ambiencePool'];
  readonly presentation: () => RegionalPresentation;
  readonly isDisposed: () => boolean;
  /** Disposes the actors and crowds that the world owns. */
  readonly disposeEntities: (world: AshfoxRegionalWorldHandle) => void;
}

/** The world a manifest names by this id, else the id as the URL of its `current.json`. */
async function findWorld(
  opts: AshfoxRuntimeOptions,
  getManifest: RuntimeWorldDeps['getManifest'],
  idOrUrl: string,
) {
  const manifest = opts.manifest || opts.manifestUrl ? await getManifest() : null;
  const entry = manifest?.assets.find(
    (a) => a.kind === 'world' && (a.id === idOrUrl || a.id === `world.${idOrUrl}`),
  );
  if (!entry) return { url: idOrUrl };
  const base = manifest!.baseUrl ?? opts.manifestUrl;
  return {
    url: resolveRelUrl(entry.meta!, base),
    sha256: entry.files[0]!.sha256,
    pack: { ...manifest!, baseUrl: base },
  };
}

function bindWorldEntity(world: AshfoxEntityWorld, root: THREE.Object3D) {
  return { world, unbind: world.bindDynamicEntity(root) };
}
function createRuntimeWorldLoader(
  opts: AshfoxRuntimeOptions,
  deps: RuntimeWorldDeps,
): AshfoxRuntime['loadWorld'] {
  return async (idOrUrl, worldOpts = {}) => {
    if (deps.isDisposed()) throw new Error('Ashfox runtime disposed');
    const { renderer = opts.renderer, camera = opts.camera, quality = opts.quality } = worldOpts;
    if (!renderer) throw new Error('A world needs a renderer');
    const presentation = deps.presentation();
    const placementKey = worldOpts.placement?.key ?? idOrUrl;
    if (!placementKey.trim()) throw new RangeError('Empty placement key');
    if (worldOpts.placement) {
      const { blocks, turns } = worldOpts.placement;
      if (
        blocks.length !== 3 ||
        !blocks.every((v) => Number.isInteger(v) && Math.abs(v) <= 2147483648 && v < 2147483648) ||
        ![0, 1, 2, 3].includes(turns)
      )
        throw new RangeError('Invalid grid placement');
    }
    const { worlds, pending } = presentation;
    if (new Set([...worlds.keys(), ...pending.keys(), placementKey]).size > 2)
      throw new RangeError('Regional placement capacity');
    pending.get(placementKey)?.abort();
    const scope = new AbortController();
    pending.set(placementKey, scope);
    const signal = worldOpts.signal
      ? AbortSignal.any([scope.signal, worldOpts.signal])
      : scope.signal;
    try {
      const asset = await findWorld(opts, deps.getManifest, idOrUrl);
      signal.throwIfAborted();
      const world = await loadRegionalWorld({
        ...worldOpts,
        ...asset,
        presentation,
        placementKey,
        signal,
        scene: opts.scene,
        renderer,
        camera,
        quality,
        fetchFn: deps.fetchFn,
        ambiencePool: deps.ambiencePool,
        playback: deps.playback,
        onDiagnostic: opts.onDiagnostic,
      });
      if (signal.aborted || deps.isDisposed()) {
        world.dispose();
        signal.throwIfAborted();
        throw new Error('Ashfox runtime disposed');
      }
      const previous = worlds.get(placementKey);
      const release = world.dispose;
      world.dispose = () => {
        if (worlds.get(placementKey) === world) {
          worlds.delete(placementKey);
          if (presentation.selected === placementKey) presentation.selected = undefined;
          presentation.balanceLights();
        }
        deps.disposeEntities(world);
        release();
      };
      worlds.set(placementKey, world);
      presentation.selected ??= placementKey;
      if (presentation.current === world && previous) presentation.sky?.attach(world.root);
      previous?.dispose();
      presentation.balanceLights();
      return world;
    } finally {
      if (pending.get(placementKey) === scope) pending.delete(placementKey);
    }
  };
}

function createManifestLoader(
  opts: AshfoxRuntimeOptions,
  fetchFn: RuntimeWorldDeps['fetchFn'],
  isDisposed: () => boolean,
) {
  let manifestPromise: Promise<AshfoxManifest> | null = null;
  // A supplied manifest wins until hot reload invalidates it in favour of `manifestUrl`.
  let readSupplied = true;
  const getManifest = (): Promise<AshfoxManifest> => {
    if (manifestPromise) return manifestPromise;
    const supplied = opts.manifest;
    if (supplied && readSupplied) {
      manifestPromise = Promise.resolve().then(() => readAshfoxManifest(supplied, true));
      return manifestPromise;
    }
    if (!opts.manifestUrl || !fetchFn) {
      return Promise.reject(new Error('Missing manifest or manifestUrl'));
    }
    manifestPromise = fetchFn(opts.manifestUrl).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json().then((doc: unknown) => readAshfoxManifest(doc, false));
    });
    return manifestPromise;
  };
  const { loadImpacts, clearImpacts } = createImpactLoader(opts, getManifest, fetchFn, isDisposed);
  const motions = motionLoader(getManifest, opts.manifestUrl, fetchFn, isDisposed);
  const spriteHandlers = createSpriteHandlers(opts, getManifest, fetchFn, isDisposed);
  const invalidateManifest = () => {
    if (opts.manifestUrl && fetchFn) {
      manifestPromise = null;
      readSupplied = false;
    }
    motions.invalidate();
    clearImpacts();
    spriteHandlers.unloadUi();
  };
  const findModel = async (id: string) => {
    const manifest = await getManifest();
    const asset = manifest.assets.find((a) => a.id === id);
    if (!asset || !asset.model) throw new Error(`Ashfox model asset not found: ${id}`);
    const base = manifest.baseUrl ?? opts.manifestUrl;
    return { asset, base, url: resolveRelUrl(asset.model, base) };
  };

  const handlers = { ...spriteHandlers, loadMotionSet: motions.loadMotionSet };
  return { getManifest, findModel, loadImpacts, handlers, invalidateManifest };
}
function createImpactLoader(
  opts: AshfoxRuntimeOptions,
  getManifest: RuntimeWorldDeps['getManifest'],
  fetchFn: RuntimeWorldDeps['fetchFn'],
  isDisposed: () => boolean,
) {
  let impactLoad: Promise<ImpactMatrix> | undefined;
  let impactRequest: AbortController | undefined;
  const clearImpacts = () => {
    impactRequest?.abort();
    impactLoad = undefined;
    impactRequest = undefined;
  };
  const loadImpacts = () => {
    if (isDisposed()) return Promise.reject(new Error('Ashfox runtime disposed'));
    if (impactLoad) return impactLoad;
    const request = (impactRequest = new AbortController());
    const { signal } = request;
    impactLoad = getManifest()
      .then(async (manifest) => {
        signal.throwIfAborted();
        if (!manifest.impacts || !fetchFn) throw new Error('Missing impact file or fetchFn');
        const file = manifest.impacts;
        const res = await fetchFn(resolveRelUrl(file.path, manifest.baseUrl ?? opts.manifestUrl), {
          signal,
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const bytes = await res.arrayBuffer();
        await verifyGameBytes(bytes, file);
        signal.throwIfAborted();
        return readImpactMatrix(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
          manifest.assets,
        );
      })
      .catch((error) => {
        if (impactRequest === request) clearImpacts();
        throw error;
      });
    return impactLoad;
  };

  return { loadImpacts, clearImpacts };
}

function createRuntimeTemplates(loader: AshfoxGltfLoaderLike | undefined, fetchFn?: typeof fetch) {
  const bridge = threeAdapter().loader;
  const gltfLoader: AshfoxGltfLoaderLike = loader ?? bridge.createGltfLoader();
  bridge.attachMeshopt(gltfLoader);
  // The template cache also serves VFX clips, which stay on the renderer mixer.
  gltfLoader.register?.((parser) =>
    parser.json.scenes?.[parser.json.scene ?? 0]?.extras?.ashfox?.rig
      ? actorRigPlugin(parser, fetchFn)
      : { name: 'ASHFOX_actor_pose' },
  );
  gltfLoader.register?.(channelPlugin);
  return createTemplateCache(gltfLoader);
}

export function createAshfoxRuntime(opts: AshfoxRuntimeOptions): AshfoxRuntime {
  const fetchFn =
    opts.fetchFn ??
    (typeof fetch === 'function' &&
    Boolean(opts.manifestUrl || opts.manifest?.baseUrl || typeof location !== 'undefined')
      ? fetch
      : undefined);
  let disposed = false;
  const { getManifest, findModel, loadImpacts, handlers, invalidateManifest } =
    createManifestLoader(opts, fetchFn, () => disposed);
  const templates = createRuntimeTemplates(opts.loader, fetchFn);
  const releaseSkyBake = registerSkyBakeOwner(opts.renderer);
  const playback = createServices(opts, getManifest, templates, fetchFn);
  const actors = new Set<AshfoxActor>();
  const floraClock = { value: 0 };
  const instancedGroups = new Set<AshfoxInstancedGroup>();
  const crowds = new Set<AshfoxCrowdHandle>();
  let presentation: RegionalPresentation | undefined;
  const entityBindings = new Map<THREE.Object3D, ReturnType<typeof bindWorldEntity>>();
  const services = registerFeedback(playback, actorEngines);
  const hotReloadHandles = new Set<AshfoxHotReloadHandle>();
  const bindEntity = (root: THREE.Object3D, world: AshfoxEntityWorld): void => {
    entityBindings.set(root, bindWorldEntity(world, root));
  };
  const unbindEntity = (root: THREE.Object3D): void => {
    entityBindings.get(root)?.unbind();
    entityBindings.delete(root);
  };
  const disposeWorldEntities = (world: AshfoxRegionalWorldHandle): void => {
    services.feedback.stop(world);
    for (const entity of [...actors, ...crowds])
      if (entityBindings.get(entity.root)?.world === world) entity.dispose();
  };

  const spawnActor = async (
    id: string,
    spawnOpts: AshfoxSpawnOptions,
    attach: boolean,
  ): Promise<AshfoxActor> => {
    if (!spawnOpts?.world) throw new Error('Actor requires an owning world');
    const { asset, base, url } = await findModel(id);
    const instance = await templates.instantiate(url);
    let actor: AshfoxActor | undefined;
    try {
      await loadPoseModule(fetchFn);
      if (disposed) throw new Error('Ashfox runtime disposed');
      actor = createActorInstance(id, instance, asset, instance.template.hooks, {
        services,
        world: spawnOpts.world,
        getManifest,
        baseUrl: base,
        spawnChild: (assetId) => spawnActor(assetId, { world: spawnOpts.world }, false),
        onDispose: () => {
          if (actor) {
            actors.delete(actor);
            unbindEntity(actor.root);
          }
        },
      });
      if (attach) {
        applySpawnTransform(instance.root, spawnOpts);
        (spawnOpts?.parent ?? opts.scene).add(instance.root);
        actors.add(actor);
      }
      bindEntity(actor.root, spawnOpts.world);
      return actor;
    } catch (err) {
      if (actor) actor.dispose();
      else {
        instance.root.removeFromParent();
        templates.release(instance.template);
      }
      throw err;
    }
  };

  const spawn = (id: string, spawnOpts: AshfoxSpawnOptions): Promise<AshfoxActor> =>
    spawnActor(id, spawnOpts, true);

  const spawnInstanced = async (
    id: string,
    count: number,
    instOpts?: { readonly parent?: THREE.Object3D },
  ): Promise<AshfoxInstancedGroup> => {
    const { url } = await findModel(id);
    const template = await templates.acquire(url);
    if (disposed) {
      templates.release(template);
      throw new Error('Ashfox runtime disposed');
    }
    const group = createInstancedGroup(
      id,
      template,
      Math.max(0, Math.floor(count)),
      instOpts?.parent ?? opts.scene,
    );
    const dispose = group.dispose;
    const foliage = new Map<THREE.Material, THREE.Material>();
    bindChunkFloraMeshes(group.root, floraClock, foliage, undefined, undefined, group.meshes);
    group.dispose = () => {
      if (!instancedGroups.delete(group)) return;
      foliage.forEach((material) => material.dispose());
      dispose();
      templates.release(template);
    };
    instancedGroups.add(group);
    return group;
  };

  const loadWorld = createRuntimeWorldLoader(opts, {
    getManifest,
    fetchFn,
    ambiencePool: services.ambience,
    playback,
    presentation: () => (presentation ??= new RegionalPresentation(fetchFn ?? fetch)),
    isDisposed: () => disposed,
    disposeEntities: disposeWorldEntities,
  });

  const enableHotReload: AshfoxRuntime['enableHotReload'] = (hrOpts) =>
    createHotReloadHandle(
      {
        isDisposed: () => disposed,
        manifestUrl: opts.manifestUrl,
        fetchFn,
        handles: hotReloadHandles,
        onInvalidate: () => {
          invalidateManifest();
          templates.invalidate();
          services.invalidateSounds();
          services.invalidateVfx();
        },
      },
      hrOpts,
    );

  const createCrowd = async (
    id: string,
    maxCount: number,
    crowdOpts: AshfoxCrowdOptions,
  ): Promise<AshfoxCrowdHandle> => {
    if (!crowdOpts?.world) throw new Error('Crowd requires an owning world');
    const { asset, base, url } = await findModel(id);
    if (!asset.crowd) {
      throw new Error(
        `Ashfox asset "${id}" has no baked crowd BAT (add settings { crowd = true; })`,
      );
    }
    const template = await templates.acquire(url);
    let created: AshfoxCrowdHandle | undefined;
    try {
      await loadPoseModule(fetchFn);
      const words = await loadCrowdWords(crowdOpts.batBuffer, asset.crowd.texture, base, fetchFn);
      if (disposed) throw new Error('Ashfox runtime disposed');
      const handle = createCrowdGroup(
        id,
        template,
        asset.crowd,
        words,
        maxCount,
        crowdOpts?.parent ?? opts.scene,
        crowdOpts,
        {
          services,
          mount: () => {
            const root = cloneAshfoxScene(template.scene);
            const actor = createActorInstance(id, { template, root }, asset, template.hooks, {
              services,
              world: crowdOpts.world,
              getManifest,
              baseUrl: base,
              spawnChild: (assetId) => spawnActor(assetId, { world: crowdOpts.world }, false),
              onDispose: () => unbindEntity(root),
            });
            templates.retain(template);
            bindEntity(root, crowdOpts.world);
            return actor;
          },
        },
      );
      bindCrowdExposure(handle, () => {
        crowds.delete(handle);
        unbindEntity(handle.root);
        templates.release(template);
      });
      created = handle;
      bindEntity(handle.root, crowdOpts.world);
      crowds.add(handle);
      return handle;
    } catch (err) {
      if (created) created.dispose();
      else templates.release(template);
      throw err;
    }
  };

  return {
    spawn,
    async bindStates(id, root) {
      const { asset } = await findModel(id);
      if (!asset.states) throw new Error('No authored states for ' + id);
      return bindModelStates(root, asset.states, services);
    },
    spawnInstanced,
    createCrowd,
    loadWorld,
    get queryWorld() {
      return presentation?.current;
    },
    selectWorld: (key) => presentation?.select(key) ?? false,
    releaseWorld: (key) => presentation?.release(key),
    feedback: services.feedback,
    spawnVfx: (id, anchor, spawn) => services.spawnVfx(id, anchor, null, spawn),
    ...handlers,
    ...services.feedback.impacts.register(loadImpacts),
    update(dt, cameraOrPos) {
      floraClock.value += dt;
      const camPos = cameraOrPos ? resolveWorldPos(cameraOrPos, CAM_SCRATCH) : undefined;
      services.feedback.update(dt);
      for (const actor of actors) actor.update(dt, camPos);
      for (const crowd of crowds) crowd.update(dt);
      for (const [root, binding] of entityBindings) {
        syncDynamicEntityWetExposure(root, binding.world.queryWetExposureAt);
      }
      services.updateVfx(dt);
    },
    getManifest,
    getStats: () => services.stats(),
    enableHotReload,
    dispose() {
      disposed = true;
      invalidateManifest();
      for (const h of [...hotReloadHandles]) h.close();
      hotReloadHandles.clear();
      presentation?.dispose();
      for (const a of [...actors]) a.dispose();
      actors.clear();
      for (const g of [...instancedGroups]) g.dispose();
      releaseFloraDepthMaterials(floraClock);
      for (const c of [...crowds]) c.dispose();
      crowds.clear();
      services.dispose();
      releaseSkyBake();
    },
  };
}
