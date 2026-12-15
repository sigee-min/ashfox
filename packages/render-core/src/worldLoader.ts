import * as THREE from 'three';
import {
  readWorldManifest,
  worldChunkFile,
  type WorldHeightField,
  type WorldManifestWire,
} from '@ashfox/engine-core/exports/worldSdk';
import {
  type AshfoxWorldStateMeta,
  type AshfoxWorldChunkMeta,
  applyWorldInitialLod0,
  attachFloraWindHook,
  bindHorizonTiles,
  bindWorldRootPom,
  createWorldLighting,
  chunkPriority,
  createChunkScheduler,
  deduplicateWorldMaterials,
  getWorldLighting,
  initPartTextures,
  resolveRelUrl,
} from '../../../packages/library/sdk/three/adapters/v185';
import { loadWorldHeightBins } from './worldBins';
import { chunkDistSqXZ, createChunkGrid, type ChunkStreamEntry } from './chunkGrid';
import { createProgressTracker } from './worldProgress';
import { createChunkRetryBackoff } from './chunkBackoff';
import { disposeGlbTree } from './glbLoad';
import {
  placeSettlementStructures,
  type SettlementLoadOptions,
  type SettlementPlacement,
} from './worldSettle';

const WORLD_DETAIL_LAYER = 1;
const WORLD_VIEW_RADIUS_M = 152;
/** Render-core view of a manifest validated by the canonical `readWorldManifest` wire schema. */
interface WorldManifestDoc extends WorldManifestWire {
  readonly chunks: readonly Pick<AshfoxWorldChunkMeta, 'cx' | 'cz' | 'boxColliders'>[];
  readonly playableBounds?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly settlements?: readonly {
    readonly theme?: SettlementPlacement['theme'];
    readonly placements?: readonly Omit<SettlementPlacement, 'theme'>[];
  }[];
  readonly worldState?: AshfoxWorldStateMeta;
}

interface LoadWorldOptions extends SettlementLoadOptions {
  readonly quality?: import('../../library/sdk/spec/look').LookQualityTier;
  readonly onProgress?: (progress: number) => void;
  readonly camera?: THREE.Camera;
  readonly focus?: THREE.Vector3;
  readonly viewRadius?: number;
  readonly onPartialMount?: (root: THREE.Group) => void;
  readonly now?: () => number;
}

interface LoadedWorldBundle {
  readonly scene: THREE.Group;
  readonly animations: readonly THREE.AnimationClip[];
  readonly manifest: WorldManifestDoc;
  readonly heightBins: Map<string, WorldHeightField>;
}

type InitialManifestParts = Pick<LoadedWorldBundle, 'heightBins'> & {
  readonly structures: THREE.Group;
};

const buildChunkEntries = (manifest: WorldManifestDoc, manifestUrl: string): ChunkStreamEntry[] => {
  const { chunkSize } = manifest;
  const origin = -manifest.size * 0.5;
  return manifest.chunks.map((chunk) => {
    const minX = origin + chunk.cx * chunkSize;
    const minZ = origin + chunk.cz * chunkSize;
    return {
      key: `${chunk.cx}_${chunk.cz}`,
      name: `c_${chunk.cx}_${chunk.cz}`,
      url: resolveRelUrl(worldChunkFile(chunk.cx, chunk.cz, 'glb'), manifestUrl),
      cx: chunk.cx,
      cz: chunk.cz,
      minX,
      maxX: minX + chunkSize,
      minZ,
      maxZ: minZ + chunkSize,
      state: 'unloaded',
    };
  });
};

const collectBaseFiles = (manifest: WorldManifestDoc, manifestUrl: string) => {
  const baseItems: { readonly name: string; readonly url: string }[] = [];
  if (manifest.horizonFile) {
    baseItems.push({
      name: 'world_horizon',
      url: resolveRelUrl(manifest.horizonFile, manifestUrl),
    });
  }
  if (manifest.canopyFile) {
    baseItems.push({
      name: 'world_canopy',
      url: resolveRelUrl(manifest.canopyFile, manifestUrl),
    });
  }
  return baseItems;
};

const selectInitialChunks = (
  entries: readonly ChunkStreamEntry[],
  opts: LoadWorldOptions,
  spawn: readonly [number, number, number] | undefined,
  viewRadius: number,
): ChunkStreamEntry[] => {
  const pos =
    opts.camera?.getWorldPosition(new THREE.Vector3()) ??
    opts.focus ??
    new THREE.Vector3(...(spawn ?? []));
  const score = chunkPriority(pos, opts.camera);
  const rSq = viewRadius * viewRadius;
  const filtered =
    opts.camera || opts.focus
      ? entries.filter((entry) => chunkDistSqXZ(entry, pos.x, pos.z) <= rSq)
      : entries;
  return filtered
    .map((entry) => ({
      entry,
      score: score((entry.minX + entry.maxX) * 0.5, (entry.minZ + entry.maxZ) * 0.5),
    }))
    .sort((a, b) => a.score - b.score || a.entry.cz - b.entry.cz || a.entry.cx - b.entry.cx)
    .map((s) => s.entry);
};

const prepareWorldPart = (
  part: { readonly name: string; readonly scene: THREE.Object3D },
  floraUniforms: Set<{ value: number }>,
  camera: THREE.Camera | undefined,
): void => {
  part.scene.name = part.name;
  applyWorldInitialLod0(part.scene);
  attachFloraWindHook(
    part.scene,
    floraUniforms,
    undefined,
    camera ? WORLD_DETAIL_LAYER : undefined,
  );
};

const commitSinglePart = (
  part: { readonly name: string; readonly scene: THREE.Object3D },
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
  opts: LoadWorldOptions,
): void => {
  root.add(part.scene);
  bindWorldRootPom(part.scene, root);
  if (part.name.startsWith('c_')) deduplicateWorldMaterials(part.scene, root);
  getWorldLighting(root)?.bindWindows(part.scene);
  prepareWorldPart(part, floraUniforms, opts.camera);
  initPartTextures(part.scene, opts.renderer, root);
  const ud = root.userData as { __ashfoxLodEpoch?: number };
  ud.__ashfoxLodEpoch = (ud.__ashfoxLodEpoch ?? 0) + 1;
};

const createBaseWorldRoot = (manifest: WorldManifestDoc): THREE.Group => {
  const root = new THREE.Group();
  root.name = `world_${manifest.id}`;
  const { size, heightMin, heightMax } = manifest;
  const half = size * 0.5;
  root.userData.worldMeta = {
    size,
    edge: manifest.edge ?? 'landlocked',
    seaLevel: manifest.seaLevel,
    heightMin,
    heightMax,
    playableBounds: manifest.playableBounds ?? {
      min: [-half, heightMin, -half],
      max: [half, heightMax, half],
    },
    ...(manifest.cameraSpawn ? { cameraSpawn: manifest.cameraSpawn } : {}),
    ...(manifest.atmosphere ? { atmosphere: manifest.atmosphere } : {}),
    ...(manifest.water ? { water: manifest.water } : {}),
    waterFlowSpeed: manifest.waterFlowSpeed,
    worldState: manifest.worldState || null,
  };
  return root;
};

const bindWorldHorizonTiles = (root: THREE.Group, manifest: WorldManifestDoc) => {
  const hz = root.getObjectByName('world_horizon');
  if (!hz) return null;
  let hasIndexed = false;
  hz.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.index) hasIndexed = true;
  });
  if (!hasIndexed) return null;
  return bindHorizonTiles(hz, manifest);
};

const loadBasePart =
  (opts: LoadWorldOptions, reportPart: (i: number, v: number) => void) =>
  async ({ name, url }: { readonly name: string; readonly url: string }, i: number) => {
    const { scene } = await opts.loadGlb(url, {
      signal: opts.signal,
      onProgress: (p) => reportPart(i, p),
    });
    return { name, scene };
  };

const createViewerChunks = (
  root: THREE.Group,
  opts: LoadWorldOptions,
  floraUniforms: Set<{ value: number }>,
  horizonTiles: ReturnType<typeof bindWorldHorizonTiles>,
) => {
  const scheduler = createChunkScheduler();
  const activeKeys = new Set<string>();
  const backoff = createChunkRetryBackoff<ChunkStreamEntry>({ now: opts.now });
  const staged = new Set<THREE.Object3D>();
  const dispose = () => {
    scheduler.dispose();
    backoff.dispose();
    opts.signal?.removeEventListener('abort', dispose);
    staged.forEach(disposeGlbTree);
    staged.clear();
  };
  opts.signal?.throwIfAborted();
  opts.signal?.addEventListener('abort', dispose, { once: true });

  const decode = (entry: ChunkStreamEntry, onProgress?: (p: number) => void) => {
    entry.state = 'loading';
    return scheduler.decode(entry.key, 0, async () => {
      const { scene } = await opts.loadGlb(entry.url, {
        signal: opts.signal,
        onProgress,
      });
      if (scheduler.disposed) disposeGlbTree(scene);
      else staged.add(scene);
      return scene;
    });
  };
  const mount = (entry: ChunkStreamEntry, scene: THREE.Object3D) => {
    staged.delete(scene);
    commitSinglePart({ name: entry.name, scene }, root, floraUniforms, opts);
    entry.state = 'loaded';
    activeKeys.add(entry.key);
  };
  // Camera additions mount on decode completion. Only the initial batch waits for frames.
  const request = async (entry: ChunkStreamEntry, onMounted?: (scene: THREE.Object3D) => void) => {
    try {
      const scene = await decode(entry);
      if (!scene || scheduler.disposed) return;
      mount(entry, scene);
      root.userData.__ashfoxWaterMountChunk?.(scene);
      backoff.recordSuccess(entry);
      horizonTiles?.refresh(activeKeys);
      onMounted?.(scene);
    } catch {
      if (entry.state === 'loading') entry.state = 'unloaded';
      if (!scheduler.disposed) backoff.recordFailure(entry);
    }
  };
  return { scheduler, activeKeys, backoff, dispose, decode, mount, request };
};

const loadWorldManifestParts = async (
  manifest: WorldManifestDoc,
  manifestUrl: string,
  opts: LoadWorldOptions,
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
): Promise<InitialManifestParts> => {
  const viewRadius = opts.viewRadius ?? WORLD_VIEW_RADIUS_M;
  const baseItems = collectBaseFiles(manifest, manifestUrl);
  const chunkEntries = buildChunkEntries(manifest, manifestUrl);
  const initialChunks = selectInitialChunks(
    chunkEntries,
    opts,
    manifest.cameraSpawn?.position,
    viewRadius,
  );
  const reportPart = createProgressTracker(
    baseItems.length + initialChunks.length,
    opts.onProgress,
  );
  opts.onProgress?.(0.08);
  const baseParts = await Promise.all(baseItems.map(loadBasePart(opts, reportPart)));
  baseParts.forEach((part) => commitSinglePart(part, root, floraUniforms, opts));
  const horizonTiles = bindWorldHorizonTiles(root, manifest);
  if (horizonTiles) root.userData.__ashfoxHorizonTiles = horizonTiles;
  if (baseParts.length > 0) opts.onPartialMount?.(root);
  const placements = (manifest.settlements ?? []).flatMap(
    ({ placements, theme }) => placements?.map((placement) => ({ ...placement, theme })) ?? [],
  );
  const chunks = createViewerChunks(root, opts, floraUniforms, horizonTiles);
  const { scheduler, activeKeys, backoff, dispose, decode, mount, request } = chunks;
  let parts: InitialManifestParts;
  try {
    const [heightBins, structures, scenes] = await Promise.all([
      loadWorldHeightBins(manifest, manifestUrl, opts.signal),
      placeSettlementStructures(placements, opts, root),
      Promise.all(
        initialChunks.map((entry, i) => decode(entry, (p) => reportPart(baseItems.length + i, p))),
      ),
    ]);
    if (root.userData.heightBins === undefined) root.userData.heightBins = heightBins;
    opts.signal?.throwIfAborted();
    await Promise.all(
      initialChunks.map((entry, i) => scheduler.commit(entry.key, () => mount(entry, scenes[i]!))),
    );
    opts.signal?.throwIfAborted();
    horizonTiles?.refresh(activeKeys);
    parts = { heightBins, structures };
  } catch (error) {
    dispose();
    throw error;
  }

  const candidates = createChunkGrid(chunkEntries);
  const rSq = viewRadius * viewRadius;
  root.userData.__ashfoxChunkStreamer = {
    viewRadius,
    activeKeys,
    dispose,
    failureCount: () => backoff.size(),
    requestInRadius({ x, z }: THREE.Vector3, onMounted?: (scene: THREE.Object3D) => void) {
      if (scheduler.disposed) return;
      backoff.evictWhere((entry) => entry.state === 'unloaded' && chunkDistSqXZ(entry, x, z) > rSq);
      for (const entry of candidates(x, z, rSq)) {
        if (backoff.canAttempt(entry)) void request(entry, onMounted);
      }
    },
  };
  return parts;
};

/** Loads a compiled `.world.json` manifest, base horizon/canopy, radius-filtered chunks, height bins, and instanced structures. */
export const loadWorldFromManifestUrl = async (
  manifestUrl: string,
  opts: LoadWorldOptions,
): Promise<LoadedWorldBundle> => {
  const res = await fetch(manifestUrl, { signal: opts.signal });
  if (!res.ok) throw new Error(`Failed to fetch world manifest (${res.status}): ${manifestUrl}`);
  // Sections beyond the wire envelope are typed by the render-core view, not re-validated here.
  const manifest = readWorldManifest(await res.json()) as WorldManifestDoc;
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  opts.camera?.layers.enable(WORLD_DETAIL_LAYER);
  const root = createBaseWorldRoot(manifest);
  const lighting = createWorldLighting(root, manifest.worldState, { quality: opts.quality });
  const floraUniforms = new Set<{ value: number }>();
  root.userData.updateFlora = (dt: number) => {
    if (!(dt > 0)) return;
    for (const u of floraUniforms) u.value += dt;
  };
  const { heightBins, structures } = await loadWorldManifestParts(
    manifest,
    manifestUrl,
    opts,
    root,
    floraUniforms,
  ).catch((error: unknown) => {
    lighting.dispose();
    throw error;
  });
  root.add(structures);
  lighting.update(opts.camera, 0);
  opts.onProgress?.(1);
  return { scene: root, animations: [], manifest, heightBins };
};
