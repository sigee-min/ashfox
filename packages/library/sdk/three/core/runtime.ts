import type * as THREE from 'three';
import { createActorInstance } from './actor';
import { threeAdapter, type AshfoxGltfLoaderLike } from './adapter';
import { createInstancedGroup, createTemplateCache } from './assets';
import { createCrowdGroup } from './crowd';
import { applySpawnTransform, CAM_SCRATCH, resolveRelUrl, resolveWorldPos } from './helpers';
import { createHotReloadHandle } from './hotReload';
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
import { createWorldLoader } from './world';
import { syncDynamicEntityWetExposure, trackWetWorld, trackWetCrowd } from './worldWetExposure';
import { readGameAssetsManifest } from '../../spec/gameManifest';
import type { AshfoxWorldHandle } from './worldTypes';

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
export function createAshfoxRuntime(opts: AshfoxRuntimeOptions): AshfoxRuntime {
  const loaderBridge = threeAdapter().loader;
  const gltfLoader: AshfoxGltfLoaderLike = opts.loader ?? loaderBridge.createGltfLoader();
  loaderBridge.attachMeshopt(gltfLoader);
  const fetchFn =
    opts.fetchFn ??
    (typeof fetch === 'function' &&
    Boolean(opts.manifestUrl || opts.manifest?.baseUrl || typeof location !== 'undefined')
      ? fetch
      : undefined);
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
  const templates = createTemplateCache(gltfLoader);
  const releaseSkyBake = registerSkyBakeOwner(opts.renderer);
  const services = createServices(opts, getManifest, templates, fetchFn);
  const actors = new Set<AshfoxActor>();
  const instancedGroups = new Set<AshfoxInstancedGroup>();
  const crowds = new Set<AshfoxCrowdHandle>();
  const worlds = new Set<AshfoxWorldHandle>();
  const entityBindings = new Map<
    THREE.Object3D,
    { world: AshfoxEntityWorld; unbind: () => void }
  >();
  const hotReloadHandles = new Set<AshfoxHotReloadHandle>();
  let disposed = false;

  const bindEntity = (root: THREE.Object3D, world: AshfoxEntityWorld): void => {
    entityBindings.set(root, { world, unbind: world.bindDynamicEntity(root) });
  };
  const unbindEntity = (root: THREE.Object3D): void => {
    entityBindings.get(root)?.unbind();
    entityBindings.delete(root);
  };
  const disposeWorldEntities = (world: AshfoxWorldHandle): void => {
    for (const actor of [...actors]) {
      if (entityBindings.get(actor.root)?.world === world) actor.dispose();
    }
    for (const crowd of [...crowds]) {
      if (entityBindings.get(crowd.root)?.world === world) crowd.dispose();
    }
  };

  const findModel = async (id: string) => {
    const manifest = await getManifest();
    const asset = manifest.assets.find((a) => a.id === id);
    if (!asset || !asset.model) throw new Error(`Ashfox model asset not found: ${id}`);
    const base = manifest.baseUrl ?? opts.manifestUrl;
    return { asset, base, url: resolveRelUrl(asset.model, base) };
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
      const hooks = instance.template.hooks;
      if (disposed) throw new Error('Ashfox runtime disposed');
      if (attach) {
        applySpawnTransform(instance.root, spawnOpts);
        (spawnOpts?.parent ?? opts.scene).add(instance.root);
      }
      const created = createActorInstance(id, instance, asset, hooks, {
        services,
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
      actor = created;
      bindEntity(actor.root, spawnOpts.world);
      actors.add(actor);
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
    const raw = createInstancedGroup(
      id,
      template,
      Math.max(0, Math.floor(count)),
      instOpts?.parent ?? opts.scene,
    );
    let groupDisposed = false;
    const group: AshfoxInstancedGroup = {
      ...raw,
      dispose() {
        if (groupDisposed) return;
        groupDisposed = true;
        instancedGroups.delete(group);
        raw.dispose();
        templates.release(template);
      },
    };
    instancedGroups.add(group);
    return group;
  };

  const { loadSprite, loadSpriteAtlas } = createSpriteHandlers(opts, getManifest, fetchFn);
  const rawLoadWorld = createWorldLoader(
    services.ambience,
    opts,
    getManifest,
    templates,
    fetchFn,
    worlds,
    () => disposed,
  );
  const loadWorld: AshfoxRuntime['loadWorld'] = async (idOrUrl, worldOpts) => {
    const world = await rawLoadWorld(idOrUrl, worldOpts);
    const origDispose = world.dispose.bind(world);
    const releaseWetWorld = trackWetWorld(world);
    (world as { dispose: () => void }).dispose = () => {
      disposeWorldEntities(world);
      releaseWetWorld();
      origDispose();
    };
    return world;
  };

  const enableHotReload: AshfoxRuntime['enableHotReload'] = (hrOpts) =>
    createHotReloadHandle(
      {
        isDisposed: () => disposed,
        manifestUrl: opts.manifestUrl,
        fetchFn,
        handles: hotReloadHandles,
        onInvalidate: () => {
          if (opts.manifestUrl && fetchFn) {
            manifestPromise = null;
            readSupplied = false;
          }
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
      let words: Uint16Array;
      if (crowdOpts?.batBuffer) {
        words =
          crowdOpts.batBuffer instanceof Uint16Array
            ? crowdOpts.batBuffer
            : new Uint16Array(crowdOpts.batBuffer);
      } else if (fetchFn) {
        const res = await fetchFn(resolveRelUrl(asset.crowd.texture, base));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        words = new Uint16Array(await res.arrayBuffer());
      } else {
        throw new Error('Missing fetchFn or batBuffer to load crowd BAT');
      }
      if (disposed) throw new Error('Ashfox runtime disposed');
      const handle = createCrowdGroup(
        id,
        template,
        asset.crowd,
        words,
        maxCount,
        crowdOpts?.parent ?? opts.scene,
        crowdOpts,
      );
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
        crowds.delete(handle);
        exposure.dispose();
        unbindEntity(handle.root);
        dispose();
        templates.release(template);
      };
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
    spawnInstanced,
    createCrowd,
    loadWorld,
    spawnVfx: (id, anchor) => services.spawnVfx(id, anchor),
    loadSprite,
    loadSpriteAtlas,
    update(dt, cameraOrPos) {
      const camPos = cameraOrPos ? resolveWorldPos(cameraOrPos, CAM_SCRATCH) : undefined;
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
      for (const h of [...hotReloadHandles]) h.close();
      hotReloadHandles.clear();
      for (const w of [...worlds]) w.dispose();
      worlds.clear();
      for (const a of [...actors]) a.dispose();
      actors.clear();
      for (const g of [...instancedGroups]) g.dispose();
      instancedGroups.clear();
      for (const c of [...crowds]) c.dispose();
      crowds.clear();
      services.dispose();
      releaseSkyBake();
    },
  };
}
