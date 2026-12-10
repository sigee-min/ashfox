import type * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { createActorInstance } from './actor';
import { createInstancedGroup, createTemplateCache } from './assets';
import { createCrowdGroup } from './crowd';
import { applySpawnTransform, CAM_SCRATCH, resolveRelUrl, resolveWorldPos } from './helpers';
import { createHotReloadHandle } from './hotReload';
import { createSpriteHandlers } from './sprite';
import type {
  AshfoxActor,
  AshfoxCrowdHandle,
  AshfoxCrowdOptions,
  AshfoxGltfLoaderLike,
  AshfoxHotReloadHandle,
  AshfoxInstancedGroup,
  AshfoxManifest,
  AshfoxRuntime,
  AshfoxRuntimeOptions,
  AshfoxSpawnOptions,
} from './types';
import { createServices } from './vfx';
import { createWorldLoader } from './world';
import { readGameAssetsManifest } from '../../spec/gameManifest';
import type { AshfoxWorldHandle } from './worldTypes';

type MeshoptDecoderLike = { useWorkers?: (n: number) => void };
const meshoptDecoder = (MeshoptModule as { MeshoptDecoder?: MeshoptDecoderLike })
  .MeshoptDecoder;
let meshoptWorkersInitialized = false;

/**
 * Validates a game asset manifest through the canonical wire schema before any
 * asset is resolved. A caller-supplied manifest may carry the host-only
 * `baseUrl`; every other key must match the `assets.json` wire.
 */
function readAshfoxManifest(doc: unknown, supplied: boolean): AshfoxManifest {
  const wire =
    supplied && typeof doc === 'object' && doc !== null
      ? Object.fromEntries(Object.entries(doc).filter(([key]) => key !== 'baseUrl'))
      : doc;
  readGameAssetsManifest(wire);
  // Kind payloads beyond the wire envelope are typed by the SDK view, not re-validated here.
  return doc as AshfoxManifest;
}

export function createAshfoxRuntime(opts: AshfoxRuntimeOptions): AshfoxRuntime {
  if (!meshoptWorkersInitialized && typeof Worker !== 'undefined' && typeof navigator !== 'undefined') {
    meshoptWorkersInitialized = true;
    meshoptDecoder?.useWorkers?.(
      Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) >> 1)),
    );
  }
  const gltfLoader: AshfoxGltfLoaderLike = opts.loader ?? new GLTFLoader();
  if (meshoptDecoder) gltfLoader.setMeshoptDecoder?.(meshoptDecoder);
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
  const services = createServices(opts, getManifest, templates, fetchFn);
  const actors = new Set<AshfoxActor>();
  const instancedGroups = new Set<AshfoxInstancedGroup>();
  const crowds = new Set<AshfoxCrowdHandle>();
  const worlds = new Set<AshfoxWorldHandle>();
  const hotReloadHandles = new Set<AshfoxHotReloadHandle>();
  let disposed = false;

  const findModel = async (id: string) => {
    const manifest = await getManifest();
    const asset = manifest.assets.find((a) => a.id === id);
    if (!asset || !asset.model) throw new Error(`Ashfox model asset not found: ${id}`);
    const base = manifest.baseUrl ?? opts.manifestUrl;
    return { asset, base, url: resolveRelUrl(asset.model, base) };
  };

  const spawnActor = async (
    id: string,
    spawnOpts: AshfoxSpawnOptions | undefined,
    attach: boolean,
  ): Promise<AshfoxActor> => {
    const { asset, base, url } = await findModel(id);
    const instance = await templates.instantiate(url);
    try {
      const hooks = instance.template.hooks;
      if (disposed) throw new Error('Ashfox runtime disposed');
      if (attach) {
        applySpawnTransform(instance.root, spawnOpts);
        (spawnOpts?.parent ?? opts.scene).add(instance.root);
      }
      const actor = createActorInstance(id, instance, asset, hooks, {
        services,
        getManifest,
        baseUrl: base,
        spawnChild: (assetId) => spawnActor(assetId, undefined, false),
        onDispose: () => actors.delete(actor),
      });
      actors.add(actor);
      return actor;
    } catch (err) {
      templates.release(instance.template);
      throw err;
    }
  };

  const spawn = (id: string, spawnOpts?: AshfoxSpawnOptions): Promise<AshfoxActor> =>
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
  const loadWorld = createWorldLoader(
    opts,
    getManifest,
    templates,
    fetchFn,
    worlds,
    () => disposed,
  );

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
    crowdOpts?: AshfoxCrowdOptions,
  ): Promise<AshfoxCrowdHandle> => {
    const { asset, base, url } = await findModel(id);
    if (!asset.crowd) {
      throw new Error(
        `Ashfox asset "${id}" has no baked crowd BAT (add settings { crowd = true; })`,
      );
    }
    const template = await templates.acquire(url);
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
      const raw = createCrowdGroup(
        id,
        template,
        asset.crowd,
        words,
        maxCount,
        crowdOpts?.parent ?? opts.scene,
        crowdOpts,
      );
      let crowdDisposed = false;
      const handle: AshfoxCrowdHandle = {
        ...raw,
        get count() {
          return raw.count;
        },
        dispose() {
          if (crowdDisposed) return;
          crowdDisposed = true;
          crowds.delete(handle);
          raw.dispose();
          templates.release(template);
        },
      };
      crowds.add(handle);
      return handle;
    } catch (err) {
      templates.release(template);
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
      services.updateVfx(dt);
    },
    getManifest,
    getStats: () => services.stats(),
    enableHotReload,
    dispose() {
      disposed = true;
      for (const handle of [...hotReloadHandles]) handle.close();
      hotReloadHandles.clear();
      for (const world of [...worlds]) world.dispose();
      worlds.clear();
      for (const actor of [...actors]) actor.dispose();
      actors.clear();
      for (const group of [...instancedGroups]) group.dispose();
      instancedGroups.clear();
      for (const crowd of [...crowds]) crowd.dispose();
      crowds.clear();
      services.dispose();
    },
  };
}
