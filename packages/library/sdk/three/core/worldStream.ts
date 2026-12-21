import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import {
  createWetShelterSampler,
  queryChunkOccluderTop,
  wetShelterChunkAt,
} from '../../spec/wetness';
import {
  cloneAshfoxScene,
  hasSharedTextureSource,
  isSharedTexture,
  type AshfoxTemplate,
  type AshfoxTemplateCache,
} from './assets';
import {
  CAM_SCRATCH,
  collectRootMeshes,
  createGenerationTracker,
  findAshfoxLodMeta,
  resolveRelUrl,
  resolveWorldPos,
} from './helpers';
import type { AshfoxCameraTarget } from './types';
import { bindChunkFloraMeshes, deduplicateWorldMaterials, initPartTextures } from './worldFlora';
import {
  decodeWorldHeightBin,
  worldChunkFile,
  type WorldHeightField,
} from '../../spec/worldManifest';
import { configureChunkLod, releaseLodTransition } from './lodTransition';
import { buildChunkLodGroup, fetchSidecarBytes, updateChunkLodByBounds } from './worldQuery';
import { chunkPriority, createChunkScheduler } from './worldSchedule';
import { decodeAshfoxSubSpans, type AshfoxSubChunkData } from './worldSubQuery';
import type {
  AshfoxExportedWaterConfig,
  AshfoxWorldAtmosphere,
  AshfoxWorldChunkHandle,
  AshfoxWorldChunkMeta,
  AshfoxWorldManifest,
} from './worldTypes';
import { bindChunkWaterMeshes } from './worldWaterMount';
import { bindWorldRootPom } from './worldWaterPom';
import { bindStaticScatterWetExposure, forEachStaticScatter } from './worldWetExposure';

const NO_SHELTER_BOXES = [] as const;

const CHUNK_RETRY_BASE_MS = 1000;
const CHUNK_RETRY_MAX_MS = 30_000;
/** Maximum inactive chunks kept in the hysteresis ring beyond required viewRadius coverage. */
const DETACHED_CHUNK_MAX_COUNT = 8;
/** Maximum estimated bytes kept in the hysteresis ring beyond required viewRadius coverage. */
const DETACHED_CHUNK_MAX_BYTES = 48 * 1024 * 1024;

const estimateTextureBytes = (tex: THREE.Texture): number => {
  const img = tex.image as
    { width?: number; height?: number; depth?: number; data?: ArrayBufferView } | undefined;
  if (!img) return 0;
  if (img.data?.byteLength) return img.data.byteLength;
  const w = img.width ?? 0;
  const h = img.height ?? 0;
  const d = Math.max(1, img.depth ?? 1);
  if (!(w > 0 && h > 0)) return 0;
  const mip = tex.generateMipmaps ? 4 / 3 : 1;
  return Math.round(w * h * d * 4 * mip);
};

const addGeomBytes = (
  geom: THREE.BufferGeometry | undefined,
  seen: Set<THREE.BufferGeometry>,
): number => {
  if (!geom || seen.has(geom)) return 0;
  seen.add(geom);
  let bytes = 0;
  const attrs = geom.attributes;
  for (const key in attrs) {
    if (!Object.hasOwn(attrs, key)) continue;
    bytes += (attrs[key]?.array as ArrayBufferView | undefined)?.byteLength ?? 0;
  }
  return bytes + ((geom.index?.array as ArrayBufferView | undefined)?.byteLength ?? 0);
};

const forEachMatTexture = (mat: THREE.Material, visit: (raw: unknown) => void): void => {
  const rec = Object(mat) as Record<string, unknown>;
  for (const key in rec) {
    if (Object.hasOwn(rec, key)) visit(rec[key]);
  }
  visit(mat.userData?.__ashfoxNormalTex);
};

const addMatTexBytes = (
  mat: THREE.Material | undefined,
  seen: Set<THREE.Texture>,
  sharedWorldTexs: ReadonlySet<THREE.Texture>,
): number => {
  if (!mat) return 0;
  let bytes = 0;
  forEachMatTexture(mat, (raw) => {
    const tex = raw as THREE.Texture | null;
    if (!tex?.isTexture || seen.has(tex) || isSharedTexture(tex) || sharedWorldTexs.has(tex))
      return;
    seen.add(tex);
    bytes += estimateTextureBytes(tex);
  });
  return bytes;
};

interface WorldProtectionCache {
  arrSize: number;
  matSize: number;
  readonly mats: Set<THREE.Material>;
  readonly texs: Set<THREE.Texture>;
  readonly scannedMats: WeakSet<THREE.Material>;
}

const WORLD_PROTECTION_CACHE = new WeakMap<THREE.Object3D, WorldProtectionCache>();

const getWorldProtectionCache = (worldRoot: THREE.Object3D): WorldProtectionCache => {
  const ud = worldRoot.userData as {
    __ashfoxArrCache?: Map<string, THREE.Texture>;
    __ashfoxSharedWorldMats?: Map<string, THREE.Material>;
  };
  const arr = ud.__ashfoxArrCache;
  const shared = ud.__ashfoxSharedWorldMats;
  const arrSize = arr?.size ?? 0;
  const matSize = shared?.size ?? 0;
  let cache = WORLD_PROTECTION_CACHE.get(worldRoot);
  if (cache && cache.arrSize === arrSize && cache.matSize === matSize) return cache;
  if (!cache || arrSize < cache.arrSize || matSize < cache.matSize) {
    cache = {
      arrSize: 0,
      matSize: 0,
      mats: new Set(),
      texs: new Set(),
      scannedMats: new WeakSet(),
    };
    WORLD_PROTECTION_CACHE.set(worldRoot, cache);
  }
  if (arr && arrSize !== cache.arrSize) {
    for (const tex of arr.values()) cache.texs.add(tex);
  }
  if (shared && matSize !== cache.matSize) {
    for (const mat of shared.values()) {
      if (cache.scannedMats.has(mat)) continue;
      cache.scannedMats.add(mat);
      cache.mats.add(mat);
      forEachMatTexture(mat, (raw) => {
        const tex = raw as THREE.Texture | null;
        if (tex?.isTexture) cache!.texs.add(tex);
      });
    }
  }
  cache.arrSize = arrSize;
  cache.matSize = matSize;
  return cache;
};

/** Estimates geometry + unshared texture + optional sidecar bytes owned by `root`. */
export const estimateObjectBytes = (
  root: THREE.Object3D,
  worldRoot: THREE.Object3D,
  extraBytes = 0,
): number => {
  const geoms = new Set<THREE.BufferGeometry>();
  const texs = new Set<THREE.Texture>();
  const protectedTexs = getWorldProtectionCache(worldRoot).texs;
  let bytes = extraBytes;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    bytes += addGeomBytes(mesh.geometry, geoms);
    const matOrArr = mesh.material;
    if (Array.isArray(matOrArr)) {
      for (let i = 0; i < matOrArr.length; i += 1) {
        bytes += addMatTexBytes(matOrArr[i], texs, protectedTexs);
      }
    } else {
      bytes += addMatTexBytes(matOrArr, texs, protectedTexs);
    }
  });
  return bytes;
};

const closeTexIfOwned = (
  raw: unknown,
  protectedTexs: ReadonlySet<THREE.Texture>,
  closed: Set<object>,
): void => {
  const tex = raw as THREE.Texture | null;
  if (
    !tex?.isTexture ||
    isSharedTexture(tex) ||
    hasSharedTextureSource(tex) ||
    protectedTexs.has(tex)
  ) {
    return;
  }
  const img = tex.image as { close?: () => void } | undefined;
  if (typeof img?.close === 'function' && !closed.has(img)) {
    closed.add(img);
    img.close();
  }
};

const releaseSingleMaterial = (
  mat: THREE.Material,
  protectedTexs: ReadonlySet<THREE.Texture>,
  sharedMats: ReadonlySet<THREE.Material>,
  closed: Set<object>,
): boolean => {
  forEachMatTexture(mat, (raw) => closeTexIfOwned(raw, protectedTexs, closed));
  return sharedMats.has(mat);
};

const releaseMeshMaterials = (
  mesh: THREE.Mesh,
  protectedTexs: ReadonlySet<THREE.Texture>,
  sharedMats: ReadonlySet<THREE.Material>,
  closed: Set<object>,
): void => {
  const matOrArr = mesh.material;
  if (!Array.isArray(matOrArr)) {
    if (matOrArr && releaseSingleMaterial(matOrArr, protectedTexs, sharedMats, closed)) {
      mesh.material = [];
    }
    return;
  }
  let hasShared = false;
  for (let i = 0; i < matOrArr.length; i += 1) {
    const mat = matOrArr[i];
    if (mat && releaseSingleMaterial(mat, protectedTexs, sharedMats, closed)) hasShared = true;
  }
  if (!hasShared) return;
  mesh.material = matOrArr.filter((m) => m && !sharedMats.has(m));
};

/**
 * Releases unshared ImageBitmaps on an evicted template scene and detaches materials still
 * owned by `worldRoot.__ashfoxSharedWorldMats` so `templates.release` cannot dispose live peers.
 */
export const releaseEvictedTemplate = (scene: THREE.Object3D, worldRoot: THREE.Object3D): void => {
  const cache = getWorldProtectionCache(worldRoot);
  const closed = new Set<object>();
  scene.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      releaseMeshMaterials(obj as THREE.Mesh, cache.texs, cache.mats, closed);
    }
  });
};

const chunkBoxScratch = new THREE.Box3();
const chunkFrustumScratch = new THREE.Frustum();
const chunkProjScreenScratch = new THREE.Matrix4();

const resolveActiveFrustum = (cameraOrPos: AshfoxCameraTarget): THREE.Frustum | null => {
  if (!(cameraOrPos as { isCamera?: boolean }).isCamera) return null;
  const cam = cameraOrPos as THREE.Camera;
  cam.updateWorldMatrix(true, false);
  chunkProjScreenScratch.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  chunkFrustumScratch.setFromProjectionMatrix(chunkProjScreenScratch);
  return chunkFrustumScratch;
};

const chunkInFrustum = (meta: AshfoxWorldChunkMeta, frustum: THREE.Frustum | null): boolean => {
  if (!frustum) return false;
  chunkBoxScratch.min.set(meta.boundsMin[0], meta.boundsMin[1], meta.boundsMin[2]);
  chunkBoxScratch.max.set(meta.boundsMax[0], meta.boundsMax[1], meta.boundsMax[2]);
  return frustum.intersectsBox(chunkBoxScratch);
};

const fetchChunkSidecars = (
  fetchFn: typeof fetch | undefined,
  worldBaseUrl: string | undefined,
  key: string,
  cx: number,
  cz: number,
  meta: AshfoxWorldChunkMeta,
  chunksWithHeight: ReadonlySet<string>,
  streamSidecars: boolean,
  signal: AbortSignal,
) => {
  const navRes = meta.navRes ?? 0;
  return {
    navPromise:
      streamSidecars && navRes > 0
        ? fetchNavSidecar(fetchFn, worldBaseUrl, cx, cz, navRes, signal)
        : Promise.resolve(undefined),
    hPromise:
      streamSidecars && chunksWithHeight.has(key)
        ? fetchSidecarBytes(
            fetchFn,
            resolveRelUrl(worldChunkFile(cx, cz, 'height'), worldBaseUrl),
            'height',
            signal,
          )
        : Promise.resolve(undefined),
    subPromise:
      streamSidecars && meta.subBinPath
        ? fetchSidecarBytes(fetchFn, resolveRelUrl(meta.subBinPath, worldBaseUrl), 'sub', signal)
        : Promise.resolve(undefined),
  };
};

const linkAbortController = (parent?: AbortSignal) => {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (parent?.aborted) ctrl.abort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  return {
    controller: ctrl,
    cleanup: () => parent?.removeEventListener('abort', onAbort),
  };
};

interface LoadedChunkEntry {
  readonly handle: AshfoxWorldChunkHandle;
  readonly release: () => void;
  readonly bytes: number;
  lastUsed: number;
}

const collectStreamCandidates = (
  normalizedChunks: readonly AshfoxWorldChunkMeta[],
  retryBackoff: ReadonlyMap<string, { attempts: number; retryAtMs: number }>,
  pos: THREE.Vector3,
  rSq: number,
  nowMs: number,
  score: (x: number, z: number) => number,
) => {
  const candidates: {
    readonly key: string;
    readonly meta: AshfoxWorldChunkMeta;
    readonly priority: number;
  }[] = [];
  for (const meta of normalizedChunks) {
    if (chunkDistSq(meta, pos) > rSq) continue;
    const key = `${meta.cx}_${meta.cz}`;
    const backoff = retryBackoff.get(key);
    if (backoff && nowMs < backoff.retryAtMs) continue;
    candidates.push({
      key,
      meta,
      priority: score(
        (meta.boundsMin[0] + meta.boundsMax[0]) * 0.5,
        (meta.boundsMin[2] + meta.boundsMax[2]) * 0.5,
      ),
    });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates;
};

const evictDetachedChunksLru = (
  loaded: ReadonlyMap<string, LoadedChunkEntry>,
  pos: THREE.Vector3,
  rSq: number,
  dropSq: number,
  frustum: THREE.Frustum | null,
  nextUse: () => number,
  unload: (cx: number, cz: number) => boolean,
): boolean => {
  let unloadedAny = false;
  let farVictims: LoadedChunkEntry[] | undefined;
  let outside: LoadedChunkEntry[] | undefined;
  let outsideBytes = 0;
  for (const entry of loaded.values()) {
    const distSq = chunkDistSq(entry.handle.meta, pos);
    if (distSq > dropSq) {
      (farVictims ??= []).push(entry);
    } else if (distSq <= rSq || chunkInFrustum(entry.handle.meta, frustum)) {
      entry.lastUsed = nextUse();
    } else {
      (outside ??= []).push(entry);
      outsideBytes += entry.bytes;
    }
  }
  if (farVictims) {
    for (let i = 0; i < farVictims.length; i += 1) {
      const victim = farVictims[i]!;
      if (unload(victim.handle.cx, victim.handle.cz)) unloadedAny = true;
    }
  }
  if (
    outside &&
    (outside.length > DETACHED_CHUNK_MAX_COUNT || outsideBytes > DETACHED_CHUNK_MAX_BYTES)
  ) {
    outside.sort((a, b) => a.lastUsed - b.lastUsed);
    let idx = 0;
    while (
      idx < outside.length &&
      (outside.length - idx > DETACHED_CHUNK_MAX_COUNT || outsideBytes > DETACHED_CHUNK_MAX_BYTES)
    ) {
      const victim = outside[idx++]!;
      if (unload(victim.handle.cx, victim.handle.cz)) {
        unloadedAny = true;
        outsideBytes -= victim.bytes;
      }
    }
  }
  return unloadedAny;
};

const mountChunkLod = (
  chunkRoot: THREE.Object3D,
  meta: AshfoxWorldChunkMeta,
  worldRoot: THREE.Group,
  now: () => number,
  getCamera: () => THREE.Camera | undefined,
  setCamera: (camera: THREE.Camera) => void,
  getRenderer: () => THREE.WebGLRenderer | undefined,
  getQuality: () => LookQualityTier | undefined,
): THREE.LOD | undefined => {
  const lod = buildChunkLodGroup(chunkRoot);
  if (!lod) return undefined;
  const ashfoxLod = findAshfoxLodMeta(chunkRoot, lod.parent);
  if (meta.lodErrors && lod.parent) {
    const ud = lod.parent.userData as { ashfoxLod?: Record<string, unknown> };
    ud.ashfoxLod = { ...(ud.ashfoxLod ?? ashfoxLod ?? {}), errors: meta.lodErrors };
  }
  configureChunkLod(
    lod,
    meta,
    ashfoxLod?.distances,
    ashfoxLod?.hysteresis ?? 0.15,
    (camera, forceImmediate) => {
      setCamera(camera);
      updateChunkLodByBounds(lod, meta, worldRoot, camera, {
        nowMs: now(),
        forceImmediate,
        renderer: getRenderer(),
        quality: getQuality(),
      });
    },
    getCamera(),
  );
  return lod;
};

const decodeRequiredSub = (bytes: Uint8Array | undefined): AshfoxSubChunkData | undefined => {
  if (bytes === undefined) return undefined;
  const decoded = decodeAshfoxSubSpans(bytes);
  if (!decoded) throw new Error('Invalid world ASUB sidecar');
  return decoded;
};

const fetchNavSidecar = (
  fetchFn: typeof fetch | undefined,
  worldBaseUrl: string | undefined,
  cx: number,
  cz: number,
  navRes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> =>
  fetchSidecarBytes(
    fetchFn,
    resolveRelUrl(worldChunkFile(cx, cz, 'nav'), worldBaseUrl),
    'nav',
    signal,
  ).then((bytes) => {
    const expected = Math.ceil((navRes * navRes) / 8);
    if (bytes.byteLength !== expected)
      throw new Error(`World nav sidecar holds ${bytes.byteLength} bytes, expected ${expected}`);
    return bytes;
  });

const normalizeChunkList = (manifest: AshfoxWorldManifest) => {
  const chunkKeyByCoord = new Map<number, Map<number, string>>();
  const chunksWithHeight = new Set<string>();
  const origin = -manifest.size * 0.5;
  const normalizedChunks = manifest.chunks.map((meta) => {
    const key = `${meta.cx}_${meta.cz}`;
    if (meta.heightMin !== undefined && meta.heightMax !== undefined) chunksWithHeight.add(key);
    const minX = origin + meta.cx * manifest.chunkSize;
    const minZ = origin + meta.cz * manifest.chunkSize;
    const heightMin = meta.heightMin ?? manifest.heightMin;
    const heightMax = meta.heightMax ?? manifest.heightMax;
    const norm: AshfoxWorldChunkMeta =
      meta.boundsMin && meta.boundsMax
        ? meta
        : {
            ...meta,
            boundsMin: [minX, heightMin, minZ],
            boundsMax: [minX + manifest.chunkSize, heightMax, minZ + manifest.chunkSize],
            heightMin,
            heightMax,
          };
    let col = chunkKeyByCoord.get(norm.cx);
    if (!col) {
      col = new Map();
      chunkKeyByCoord.set(norm.cx, col);
    }
    col.set(norm.cz, key);
    return norm;
  });
  return { chunkKeyByCoord, chunksWithHeight, normalizedChunks };
};

const chunkDistSq = (meta: AshfoxWorldChunkMeta, pos: THREE.Vector3): number => {
  const dx = Math.max(meta.boundsMin[0] - pos.x, 0, pos.x - meta.boundsMax[0]);
  const dz = Math.max(meta.boundsMin[2] - pos.z, 0, pos.z - meta.boundsMax[2]);
  return dx * dx + dz * dz;
};

export function createWorldStreamer(deps: {
  readonly manifest: AshfoxWorldManifest;
  readonly worldBaseUrl: string | undefined;
  readonly templates: AshfoxTemplateCache;
  readonly fetchFn: typeof fetch | undefined;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly scene?: THREE.Scene;
  readonly root: THREE.Group;
  readonly waterMeshes: Set<THREE.Mesh>;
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
  readonly onChunkCommit?: (chunk: AshfoxWorldChunkHandle) => void;
  readonly onChunkUnload?: (cx: number, cz: number, key: string) => void;
  readonly isDisposed: () => boolean;
  readonly bindWindowMaterials: (
    root: THREE.Object3D,
    meshes?: readonly THREE.Mesh[],
  ) => (() => void) | void;
  readonly quality?: LookQualityTier;
}) {
  const { manifest, worldBaseUrl, templates, fetchFn, root, waterMeshes } = deps;
  const loaded = new Map<string, LoadedChunkEntry>();
  let useSeq = 0;
  const nextUse = () => ++useSeq;
  const { chunkKeyByCoord, chunksWithHeight, normalizedChunks } = normalizeChunkList(manifest);
  const chunkByKey = new Map(normalizedChunks.map((meta) => [`${meta.cx}_${meta.cz}`, meta]));
  const chunkAt = (wx: number, wz: number): AshfoxWorldChunkHandle | undefined => {
    const [cx, cz] = wetShelterChunkAt(manifest, wx, wz);
    const key = chunkKeyByCoord.get(cx)?.get(cz);
    return key === undefined ? undefined : loaded.get(key)?.handle;
  };
  const hasSubSidecars = normalizedChunks.some((meta) => !!meta.subBinPath);
  const now = deps.now ?? (() => Date.now());
  const retryBackoff = new Map<string, { attempts: number; retryAtMs: number }>();
  const recordFailure = (key: string): void => {
    if (deps.isDisposed() || deps.signal?.aborted) return;
    const attempts = (retryBackoff.get(key)?.attempts ?? 0) + 1;
    const delayMs = Math.min(CHUNK_RETRY_MAX_MS, CHUNK_RETRY_BASE_MS * 2 ** (attempts - 1));
    retryBackoff.set(key, { attempts, retryAtMs: now() + delayMs });
  };
  const shelterSampler = (subAt: (key: string) => AshfoxSubChunkData | undefined) =>
    createWetShelterSampler(manifest, (cx, cz) => {
      const key = `${cx}_${cz}`;
      const meta = chunkByKey.get(key);
      return (
        meta && { cx, cz, boxColliders: meta.boxColliders ?? NO_SHELTER_BOXES, subData: subAt(key) }
      );
    });
  const queryWetExposure = shelterSampler((key) => loaded.get(key)?.handle.subData);
  const occluderChunkScratch = {
    cx: 0,
    cz: 0,
    boxColliders: NO_SHELTER_BOXES as NonNullable<AshfoxWorldChunkMeta['boxColliders']>,
    subData: undefined as AshfoxSubChunkData | undefined,
  };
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

  const fetchSub = (path: string, signal?: AbortSignal) =>
    fetchSidecarBytes(fetchFn, resolveRelUrl(path, worldBaseUrl), 'sub', signal ?? deps.signal);
  // A quantized translation can land across the owner chunk's seam. Resolve
  // its cave data directly, even when that neighbor's scene is not mounted.
  const loadScatterShelter = async (
    scene: THREE.Object3D,
    ownKey: string,
    ownSub: Promise<Uint8Array | undefined>,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, AshfoxSubChunkData | undefined>> => {
    const pending = new Map<string, Promise<Uint8Array | undefined>>();
    if (hasSubSidecars && !signal?.aborted) {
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
            pending.set(
              key,
              key === ownKey && deps.streamSidecars ? ownSub : fetchSub(path, signal),
            );
        }
      });
    }
    const entries = await Promise.all(
      [...pending].map(async ([key, bytes]) => [key, decodeRequiredSub(await bytes)] as const),
    );
    return new Map(entries);
  };

  const chunkGen = createGenerationTracker();
  let lastCamera: THREE.Camera | undefined;
  const inFlight = new Map<
    string,
    {
      readonly promise: Promise<AshfoxWorldChunkHandle | undefined>;
      readonly gen: number;
      readonly meta: AshfoxWorldChunkMeta;
      readonly abort: AbortController;
    }
  >();
  const scheduler = createChunkScheduler(() => deps.onCommitBatch(new Set(loaded.keys())));

  const commitSingleChunk = (
    key: string,
    cx: number,
    cz: number,
    meta: AshfoxWorldChunkMeta,
    glbUrl: string,
    template: AshfoxTemplate,
    navBytes: Uint8Array | undefined,
    heightBytes: Uint8Array | undefined,
    heightField: WorldHeightField | undefined,
    subBytes: Uint8Array | undefined,
    subData: AshfoxSubChunkData | undefined,
    scatterSub: ReadonlyMap<string, AshfoxSubChunkData | undefined>,
  ): AshfoxWorldChunkHandle => {
    const chunkRoot = cloneAshfoxScene(template.scene);
    chunkRoot.name = `c_${cx}_${cz}`;
    let releaseScatter: (() => void) | undefined;
    let boundWater: readonly THREE.Mesh[] = [];
    let releaseWindows: (() => void) | void;
    let activeLod: THREE.LOD | undefined;
    let released = false;
    const teardown = (releaseTemplate: boolean): void => {
      if (released) return;
      released = true;
      releaseLodTransition(activeLod);
      deps.onChunkUnload?.(cx, cz, key);
      for (const mesh of boundWater) waterMeshes.delete(mesh);
      releaseWindows?.();
      deps.getAtmosphere()?.releaseRoot(chunkRoot);
      releaseScatter?.();
      chunkRoot.removeFromParent();
      if (releaseTemplate) {
        releaseEvictedTemplate(template.scene, root);
        templates.release(template);
        templates.invalidate(glbUrl);
      }
    };
    try {
      releaseScatter = bindStaticScatterWetExposure(
        chunkRoot,
        shelterSampler((k) => scatterSub.get(k)),
      );
      const getCam = () => lastCamera;
      const setCam = (c: THREE.Camera) => (lastCamera = c);
      const getQual = () => deps.quality;
      const lod = mountChunkLod(
        chunkRoot,
        meta,
        root,
        now,
        getCam,
        setCam,
        deps.getRenderer,
        getQual,
      );
      activeLod = lod;
      const meshes = collectRootMeshes(chunkRoot);
      bindWorldRootPom(
        chunkRoot,
        root,
        { quality: deps.quality, sunElevation: deps.sunElevation },
        meshes,
      );
      deduplicateWorldMaterials(chunkRoot, root, meshes);
      root.add(chunkRoot);
      boundWater = bindChunkWaterMeshes(
        chunkRoot,
        waterMeshes,
        null,
        deps.adoptExportedConfig,
        meshes,
      );
      bindChunkFloraMeshes(
        chunkRoot,
        deps.floraTimeUniform,
        deps.floraClones,
        deps.floraSunDirUniform,
        deps.floraEnvironment,
        meshes,
      );
      // Atmosphere must patch the final window materials after the lighting controller clones them.
      releaseWindows = deps.bindWindowMaterials(chunkRoot, meshes);
      initPartTextures(chunkRoot, deps.getRenderer(), root, meshes);
      const handle: AshfoxWorldChunkHandle = {
        cx,
        cz,
        meta,
        root: chunkRoot,
        boxColliders: meta.boxColliders ?? NO_SHELTER_BOXES,
        ...(lod ? { lod } : {}),
        ...(navBytes ? { navBytes } : {}),
        ...(heightBytes ? { heightBytes } : {}),
        ...(heightField ? { heightField } : {}),
        ...(subBytes ? { subBytes } : {}),
        ...(subData ? { subData } : {}),
      };
      const prev = loaded.get(key);
      if (prev) (loaded.delete(key), prev.release());
      const bytes = estimateObjectBytes(
        chunkRoot,
        root,
        (navBytes?.byteLength ?? 0) + (heightBytes?.byteLength ?? 0) + (subBytes?.byteLength ?? 0),
      );
      loaded.set(key, { handle, release: () => teardown(true), bytes, lastUsed: nextUse() });
      deps.getAtmosphere()?.prepareRoot(chunkRoot, meshes);
      deps.onChunkCommit?.(handle);
      return handle;
    } catch (error) {
      loaded.delete(key);
      teardown(false);
      throw error;
    }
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
    const linked = linkAbortController(deps.signal);
    const chunkSignal = linked.controller.signal;
    const current = () =>
      !deps.isDisposed() && !chunkSignal.aborted && chunkGen.isCurrent(key, gen);
    const load = async () => {
      let acquiredTpl: AshfoxTemplate | undefined;
      let loadEnded = false;
      const releaseTemplate = (t: AshfoxTemplate): void => (
        releaseEvictedTemplate(t.scene, root),
        templates.release(t),
        templates.invalidate(glbUrl)
      );
      try {
        const task = await scheduler.decode(key, priority, async () => {
          const tplPromise = templates.acquire(glbUrl).then((t) => {
            if (loadEnded) {
              releaseTemplate(t);
              return t;
            }
            acquiredTpl = t;
            return t;
          });
          const { navPromise, hPromise, subPromise } = fetchChunkSidecars(
            fetchFn,
            worldBaseUrl,
            key,
            cx,
            cz,
            meta,
            chunksWithHeight,
            deps.streamSidecars,
            chunkSignal,
          );
          const scatterSubPromise = tplPromise.then((tpl) =>
            loadEnded || !current()
              ? new Map<string, AshfoxSubChunkData | undefined>()
              : loadScatterShelter(tpl.scene, key, subPromise, chunkSignal),
          );
          const [template, navBytes, heightBytes, subBytes, scatterSub] = await Promise.all([
            tplPromise,
            navPromise,
            hPromise,
            subPromise,
            scatterSubPromise,
          ]);
          const heightField =
            heightBytes !== undefined
              ? decodeWorldHeightBin(heightBytes, manifest.heightBin)
              : undefined;
          const subData = decodeRequiredSub(subBytes);
          return [
            template,
            navBytes,
            heightBytes,
            heightField,
            subBytes,
            subData,
            scatterSub,
          ] as const;
        });
        if (!task || !current()) return;
        return await scheduler.commit(key, () => {
          if (!current()) return;
          const result = commitSingleChunk(key, cx, cz, meta, glbUrl, ...task);
          acquiredTpl = undefined;
          retryBackoff.delete(key);
          return result;
        });
      } catch (error) {
        if (current()) throw error;
      } finally {
        loadEnded = true;
        linked.cleanup();
        if (inFlight.get(key)?.gen === gen) inFlight.delete(key);
        if (acquiredTpl) {
          const tpl = acquiredTpl;
          acquiredTpl = undefined;
          releaseTemplate(tpl);
        }
      }
    };
    const pending = load();
    inFlight.set(key, { promise: pending, gen, meta, abort: linked.controller });
    return pending;
  };

  const unloadChunkInternal = (cx: number, cz: number, commit: boolean): boolean => {
    const key = `${cx}_${cz}`;
    chunkGen.invalidate(key);
    const active = inFlight.get(key);
    inFlight.delete(key);
    active?.abort.abort();
    retryBackoff.delete(key);
    scheduler.cancel(key);
    const entry = loaded.get(key);
    if (!entry) {
      deps.onChunkUnload?.(cx, cz, key);
      return false;
    }
    loaded.delete(key);
    entry.release();
    if (commit) deps.onCommitBatch(new Set(loaded.keys()));
    return true;
  };
  const unloadChunk = (cx: number, cz: number): boolean => unloadChunkInternal(cx, cz, true);

  const streamAround = async (
    cameraOrPos: AshfoxCameraTarget,
    viewRadius = 152,
  ): Promise<readonly AshfoxWorldChunkHandle[]> => {
    if (deps.isDisposed() || deps.signal?.aborted) return [];
    const activeFrustum = resolveActiveFrustum(cameraOrPos);
    if (activeFrustum) lastCamera = cameraOrPos as THREE.Camera;
    const pos = resolveWorldPos(cameraOrPos, CAM_SCRATCH);
    const rSq = viewRadius * viewRadius;
    const dropSq = Math.pow(viewRadius + manifest.chunkSize * 0.5, 2);
    const score = chunkPriority(pos, cameraOrPos);
    const nowMs = now();
    for (const key of retryBackoff.keys()) {
      const meta = chunkByKey.get(key);
      if (!meta || chunkDistSq(meta, pos) > dropSq) retryBackoff.delete(key);
    }
    const unloadedAny = evictDetachedChunksLru(
      loaded,
      pos,
      rSq,
      dropSq,
      activeFrustum,
      nextUse,
      (cx, cz) => unloadChunkInternal(cx, cz, false),
    );
    for (const e of [...inFlight.values()])
      if (chunkDistSq(e.meta, pos) > dropSq) unloadChunkInternal(e.meta.cx, e.meta.cz, false);
    if (unloadedAny) deps.onCommitBatch(new Set(loaded.keys()));
    const candidates = collectStreamCandidates(
      normalizedChunks,
      retryBackoff,
      pos,
      rSq,
      nowMs,
      score,
    );
    const loads = candidates.map((c) =>
      loadChunk(c.meta.cx, c.meta.cz, c.priority).catch(() => {
        recordFailure(c.key);
        return undefined;
      }),
    );
    return (await Promise.all(loads)).filter((h): h is AshfoxWorldChunkHandle => h !== undefined);
  };

  return {
    loaded,
    chunkAt,
    loadChunk,
    unloadChunk,
    queryWetExposure,
    queryOccluderTop,
    streamAround,
    dispose() {
      chunkGen.invalidateAll();
      for (const e of inFlight.values()) e.abort.abort();
      inFlight.clear();
      retryBackoff.clear();
      scheduler.dispose();
      for (const e of [...loaded.values()]) e.release();
      loaded.clear();
    },
  };
}
