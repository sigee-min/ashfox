import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import {
  createWetShelterSampler,
  queryChunkOccluderTop,
  wetShelterChunkAt,
} from '../../spec/wetness';
import { cloneAshfoxScene, type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import {
  CAM_SCRATCH,
  createGenerationTracker,
  findAshfoxLodMeta,
  resolveRelUrl,
  resolveWorldPos,
} from './helpers';
import type { AshfoxCameraTarget } from './types';
import {
  bindChunkFloraMeshes,
  bindChunkWaterMeshes,
  deduplicateWorldMaterials,
  initPartTextures,
  unbindChunkWaterMeshes,
} from './worldFlora';
import {
  decodeWorldHeightBin,
  worldChunkFile,
  type WorldHeightField,
} from '../../spec/worldManifest';
import { buildChunkLodGroup, fetchOptBytes, updateChunkLodByBounds } from './worldQuery';
import { chunkPriority, createChunkScheduler } from './worldSchedule';
import { decodeAshfoxSubSpans, type AshfoxSubChunkData } from './worldSubQuery';
import type {
  AshfoxExportedWaterConfig,
  AshfoxWorldAtmosphere,
  AshfoxWorldChunkHandle,
  AshfoxWorldChunkMeta,
  AshfoxWorldManifest,
} from './worldTypes';
import type { AshfoxUnderwaterController } from './worldUnderwater';
import { bindWorldRootPom } from './worldWaterPom';
import { bindStaticScatterWetExposure, forEachStaticScatter } from './worldWetExposure';

const NO_SHELTER_BOXES = [] as const;

interface LoadedChunkRecord {
  readonly handle: AshfoxWorldChunkHandle;
  readonly template: AshfoxTemplate;
  readonly url: string;
  readonly releaseScatter: () => void;
}

export interface WorldStreamerDeps {
  readonly manifest: AshfoxWorldManifest;
  readonly worldBaseUrl: string | undefined;
  readonly templates: AshfoxTemplateCache;
  readonly fetchFn: typeof fetch | undefined;
  readonly scene?: THREE.Scene;
  readonly root: THREE.Group;
  readonly waterMeshes: Set<THREE.Mesh>;
  readonly underwater: AshfoxUnderwaterController;
  readonly floraEnvironment?: Parameters<typeof bindChunkFloraMeshes>[4];
  readonly sunElevation?: { value: number };
  readonly floraTimeUniform: { value: number };
  readonly floraSunDirUniform?: { value: THREE.Vector3 };
  readonly floraClones: Map<THREE.Material, THREE.Material>;
  readonly streamSidecars: boolean;
  readonly getRenderer: () => THREE.WebGLRenderer | undefined;
  readonly getAtmosphere: () => AshfoxWorldAtmosphere | undefined;
  readonly adoptExportedConfig: (cfg: AshfoxExportedWaterConfig) => void;
  readonly onCommitBatch: (loadedKeys: ReadonlySet<string>) => void;
  readonly isDisposed: () => boolean;
  readonly bindWindowMaterials: (root: THREE.Object3D) => void;
  readonly unbindWindowMaterials: (root: THREE.Object3D) => void;
  readonly quality?: LookQualityTier;
}

export function createWorldStreamer(deps: WorldStreamerDeps) {
  const { manifest, worldBaseUrl, templates, fetchFn, root, waterMeshes, underwater } = deps;
  const loaded = new Map<string, LoadedChunkRecord>();
  const chunkByKey = new Map(manifest.chunks.map((meta) => [`${meta.cx}_${meta.cz}`, meta]));
  const hasSubSidecars = manifest.chunks.some((meta) => !!meta.subBinPath);
  const shelterSampler = (subAt: (key: string) => AshfoxSubChunkData | undefined) =>
    createWetShelterSampler(manifest, (cx, cz) => {
      const key = `${cx}_${cz}`;
      const meta = chunkByKey.get(key);
      return (
        meta && { cx, cz, boxColliders: meta.boxColliders ?? NO_SHELTER_BOXES, subData: subAt(key) }
      );
    });
  const queryWetExposure = shelterSampler((key) => loaded.get(key)?.handle.subData);
  const occluderChunkScratch: {
    cx: number;
    cz: number;
    boxColliders: readonly {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
      readonly kind: string;
    }[];
    subData: AshfoxSubChunkData | undefined;
  } = { cx: 0, cz: 0, boxColliders: NO_SHELTER_BOXES, subData: undefined };
  const queryOccluderTop = (x: number, z: number): number => {
    const [cx, cz] = wetShelterChunkAt(manifest, x, z);
    const key = `${cx}_${cz}`;
    const meta = chunkByKey.get(key);
    if (!meta) return -Infinity;
    occluderChunkScratch.cx = cx;
    occluderChunkScratch.cz = cz;
    occluderChunkScratch.boxColliders = meta.boxColliders ?? NO_SHELTER_BOXES;
    occluderChunkScratch.subData = loaded.get(key)?.handle.subData;
    return queryChunkOccluderTop(occluderChunkScratch, manifest, x, z);
  };

  const fetchSub = (path: string) => fetchOptBytes(fetchFn, resolveRelUrl(path, worldBaseUrl));
  // A quantized translation can land across the owner chunk's seam. Resolve
  // its cave data directly, even when that neighbor's scene is not mounted.
  const loadScatterShelter = async (
    scene: THREE.Object3D,
    ownKey: string,
    ownSub: Promise<Uint8Array | undefined>,
  ): Promise<ReadonlyMap<string, AshfoxSubChunkData | undefined>> => {
    const pending = new Map<string, Promise<Uint8Array | undefined>>();
    if (hasSubSidecars) {
      const visited = new Set<string>();
      forEachStaticScatter(scene, (mesh, probeAt) => {
        for (let i = 0; i < mesh.count; i++) {
          const { x, z } = probeAt(i);
          const [cx, cz] = wetShelterChunkAt(manifest, x, z);
          const key = `${cx}_${cz}`;
          if (visited.has(key)) continue;
          visited.add(key);
          const path = chunkByKey.get(key)?.subBinPath;
          if (path)
            pending.set(key, key === ownKey && deps.streamSidecars ? ownSub : fetchSub(path));
        }
      });
    }
    const entries = await Promise.all(
      [...pending].map(async ([key, bytes]) => [key, decodeAshfoxSubSpans(await bytes)] as const),
    );
    return new Map(entries);
  };

  const chunkGen = createGenerationTracker();
  interface InFlightChunk {
    readonly promise: Promise<AshfoxWorldChunkHandle | undefined>;
    readonly gen: number;
    readonly meta: AshfoxWorldChunkMeta;
  }
  const inFlight = new Map<string, InFlightChunk>();
  interface PendingCommit {
    readonly key: string;
    readonly cx: number;
    readonly cz: number;
    readonly meta: AshfoxWorldChunkMeta;
    readonly glbUrl: string;
    readonly template: AshfoxTemplate;
    readonly navBytes: Uint8Array | undefined;
    readonly heightBytes: Uint8Array | undefined;
    readonly heightField: WorldHeightField | undefined;
    readonly subBytes: Uint8Array | undefined;
    readonly scatterSub: ReadonlyMap<string, AshfoxSubChunkData | undefined>;
  }
  const scheduler = createChunkScheduler(() => deps.onCommitBatch(new Set(loaded.keys())));

  const chunkDistSq = (meta: AshfoxWorldChunkMeta, pos: THREE.Vector3): number => {
    const dx = Math.max(meta.boundsMin[0] - pos.x, 0, pos.x - meta.boundsMax[0]);
    const dz = Math.max(meta.boundsMin[2] - pos.z, 0, pos.z - meta.boundsMax[2]);
    return dx * dx + dz * dz;
  };

  const commitSingleChunk = (task: PendingCommit): AshfoxWorldChunkHandle => {
    const chunkRoot = cloneAshfoxScene(task.template.scene);
    chunkRoot.name = `c_${task.cx}_${task.cz}`;
    const releaseScatter = bindStaticScatterWetExposure(
      chunkRoot,
      shelterSampler((key) => task.scatterSub.get(key)),
    );
    const lod = buildChunkLodGroup(chunkRoot);
    if (lod) {
      const ashfoxLod = findAshfoxLodMeta(chunkRoot, lod.parent);
      const dists = ashfoxLod?.distances;
      const hysteresis = ashfoxLod?.hysteresis ?? 0.15;
      const cxW = (task.meta.boundsMin[0] + task.meta.boundsMax[0]) * 0.5;
      const cyW = (task.meta.boundsMin[1] + task.meta.boundsMax[1]) * 0.5;
      const czW = (task.meta.boundsMin[2] + task.meta.boundsMax[2]) * 0.5;
      lod.position.set(cxW, cyW, czW);
      lod.levels.forEach((lv, i) => {
        if (dists?.[i] !== undefined) lv.distance = dists[i]!;
        lv.hysteresis = hysteresis;
        lv.object.visible = i === 0;
        lv.object.position.set(
          lv.object.position.x - cxW,
          lv.object.position.y - cyW,
          lv.object.position.z - czW,
        );
      });
      lod.update = (camera: THREE.Camera) => updateChunkLodByBounds(lod, task.meta, root, camera);
    }
    bindWorldRootPom(chunkRoot, root, { quality: deps.quality, sunElevation: deps.sunElevation });
    deduplicateWorldMaterials(chunkRoot, root);
    root.add(chunkRoot);
    bindChunkWaterMeshes(chunkRoot, waterMeshes, null, deps.adoptExportedConfig);
    bindChunkFloraMeshes(
      chunkRoot,
      deps.floraTimeUniform,
      deps.floraClones,
      deps.floraSunDirUniform,
      deps.floraEnvironment,
    );
    // Atmosphere must patch the final window materials after the lighting controller clones them.
    deps.bindWindowMaterials(chunkRoot);
    initPartTextures(chunkRoot, deps.getRenderer(), root);
    const subData = decodeAshfoxSubSpans(task.subBytes);
    if (task.heightField) {
      const bins = (root.userData as { heightBins?: unknown }).heightBins;
      if (!bins || bins instanceof Map) {
        const map =
          bins instanceof Map
            ? bins
            : ((root.userData as { heightBins?: Map<string, unknown> }).heightBins = new Map());
        map.set(task.key, task.heightField);
      }
    }
    const handle: AshfoxWorldChunkHandle = {
      cx: task.cx,
      cz: task.cz,
      meta: task.meta,
      root: chunkRoot,
      boxColliders: task.meta.boxColliders ?? NO_SHELTER_BOXES,
      ...(lod ? { lod } : {}),
      ...(task.navBytes ? { navBytes: task.navBytes } : {}),
      ...(task.heightBytes ? { heightBytes: task.heightBytes } : {}),
      ...(task.heightField ? { heightField: task.heightField } : {}),
      ...(task.subBytes ? { subBytes: task.subBytes } : {}),
      ...(subData ? { subData } : {}),
    };
    loaded.set(task.key, { handle, template: task.template, url: task.glbUrl, releaseScatter });
    deps.getAtmosphere()?.prepareRoot(chunkRoot);
    return handle;
  };

  const loadChunk = (
    cx: number,
    cz: number,
    priority = 0,
  ): Promise<AshfoxWorldChunkHandle | undefined> => {
    if (scheduler.disposed || deps.isDisposed()) return Promise.resolve(undefined);
    const key = `${cx}_${cz}`;
    const hit = loaded.get(key);
    if (hit) return Promise.resolve(hit.handle);
    const pendingHit = inFlight.get(key);
    if (pendingHit) return pendingHit.promise;
    const meta = chunkByKey.get(key);
    if (!meta) return Promise.resolve(undefined);
    const glbUrl = resolveRelUrl(worldChunkFile(cx, cz, 'glb'), worldBaseUrl);
    const gen = chunkGen.next(key);
    const current = () => !deps.isDisposed() && chunkGen.isCurrent(key, gen);
    const load = async () => {
      let acquiredTpl: AshfoxTemplate | undefined;
      try {
        const task = await scheduler.decode(key, priority, async () => {
          const tplPromise = templates.acquire(glbUrl).then((t) => {
            acquiredTpl = t;
            return t;
          });
          const navPromise = deps.streamSidecars
            ? fetchOptBytes(fetchFn, resolveRelUrl(worldChunkFile(cx, cz, 'nav'), worldBaseUrl))
            : Promise.resolve(undefined);
          const hPromise = deps.streamSidecars
            ? fetchOptBytes(fetchFn, resolveRelUrl(worldChunkFile(cx, cz, 'height'), worldBaseUrl))
            : Promise.resolve(undefined);
          const subPromise =
            deps.streamSidecars && meta.subBinPath
              ? fetchSub(meta.subBinPath)
              : Promise.resolve(undefined);
          const scatterSubPromise = tplPromise.then((tpl) =>
            loadScatterShelter(tpl.scene, key, subPromise),
          );
          const [template, navBytes, heightBytes, subBytes, scatterSub] = await Promise.all([
            tplPromise,
            navPromise,
            hPromise,
            subPromise,
            scatterSubPromise,
          ]);
          const heightField = heightBytes
            ? decodeWorldHeightBin(heightBytes, manifest.heightBin)
            : undefined;
          return {
            key,
            cx,
            cz,
            meta,
            glbUrl,
            template,
            navBytes,
            heightBytes,
            heightField,
            subBytes,
            scatterSub,
          };
        });
        if (!task || !current()) return;
        return await scheduler.commit(key, () => {
          if (!current()) return;
          const result = commitSingleChunk(task);
          acquiredTpl = undefined;
          return result;
        });
      } catch (error) {
        if (current()) throw error;
      } finally {
        if (inFlight.get(key)?.gen === gen) inFlight.delete(key);
        if (acquiredTpl) {
          templates.release(acquiredTpl);
          templates.invalidate(glbUrl);
        }
      }
    };
    const pending = load();
    inFlight.set(key, { promise: pending, gen, meta });
    return pending;
  };

  const unloadChunk = (cx: number, cz: number): boolean => {
    const key = `${cx}_${cz}`;
    chunkGen.invalidate(key);
    inFlight.delete(key);
    scheduler.cancel(key);
    const entry = loaded.get(key);
    if (!entry) return false;
    unbindChunkWaterMeshes(entry.handle.root, waterMeshes, deps.scene);
    underwater.refreshMeshes(
      waterMeshes,
      manifest.seaLevel,
      (root.userData as { heightBins?: never }).heightBins,
    );
    loaded.delete(key);
    deps.unbindWindowMaterials(entry.handle.root);
    deps.getAtmosphere()?.releaseRoot(entry.handle.root);
    entry.releaseScatter();
    entry.handle.root.removeFromParent();
    templates.release(entry.template);
    templates.invalidate(entry.url);
    deps.onCommitBatch(new Set(loaded.keys()));
    return true;
  };

  const streamAround = async (
    cameraOrPos: AshfoxCameraTarget,
    viewRadius = 152,
  ): Promise<readonly AshfoxWorldChunkHandle[]> => {
    if (deps.isDisposed()) return [];
    const pos = resolveWorldPos(cameraOrPos, CAM_SCRATCH);
    const rSq = viewRadius * viewRadius;
    const dropSq = Math.pow(viewRadius + manifest.chunkSize * 0.5, 2);
    const score = chunkPriority(pos, cameraOrPos);
    for (const entry of [...loaded.values()]) {
      if (chunkDistSq(entry.handle.meta, pos) > dropSq) {
        unloadChunk(entry.handle.cx, entry.handle.cz);
      }
    }
    for (const entry of [...inFlight.values()]) {
      if (chunkDistSq(entry.meta, pos) > dropSq) unloadChunk(entry.meta.cx, entry.meta.cz);
    }
    const candidates: {
      readonly meta: AshfoxWorldChunkMeta;
      readonly priority: number;
    }[] = [];
    for (const meta of manifest.chunks) {
      if (chunkDistSq(meta, pos) > rSq) continue;
      candidates.push({
        meta,
        priority: score(
          (meta.boundsMin[0] + meta.boundsMax[0]) * 0.5,
          (meta.boundsMin[2] + meta.boundsMax[2]) * 0.5,
        ),
      });
    }
    candidates.sort((a, b) => a.priority - b.priority);
    const loads = candidates.map((c) => loadChunk(c.meta.cx, c.meta.cz, c.priority));
    return (await Promise.all(loads)).filter((h): h is AshfoxWorldChunkHandle => h !== undefined);
  };

  return {
    loaded,
    loadChunk,
    unloadChunk,
    queryWetExposure,
    queryOccluderTop,
    streamAround,
    dispose() {
      chunkGen.invalidateAll();
      inFlight.clear();
      scheduler.dispose();
      for (const e of [...loaded.values()]) {
        deps.getAtmosphere()?.releaseRoot(e.handle.root);
        e.releaseScatter();
        deps.unbindWindowMaterials(e.handle.root);
        e.handle.root.removeFromParent();
        templates.release(e.template);
        templates.invalidate(e.url);
      }
      loaded.clear();
    },
  };
}
