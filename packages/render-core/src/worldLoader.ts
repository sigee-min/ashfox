import * as THREE from 'three';
import { ASHFOX_REFL_DETAIL_LAYER } from '@ashfox/engine-core/exports/worldSdk';
import { applyWorldInitialLod0, resolveRelUrl } from '../../../library/sdk/three/v185/helpers';
import {
  assignLoaderReflectionLayers,
  attachFloraWindHook,
  deduplicateWorldMaterials,
  initPartTextures,
} from '../../../library/sdk/three/v185/worldFlora';
import { createWorldLighting, getWorldLighting } from '../../../library/sdk/three/v185/worldLights';
import type { AshfoxWorldStateMeta } from '../../../library/sdk/three/v185/worldTypes';
import { bindHorizonTiles } from '../../../library/sdk/three/v185/worldQuery';
import { bindWorldRootPom } from '../../../library/sdk/three/v185/worldWaterPom';
import { loadWorldHeightBins, requireWorldManifestSize, runWithConcurrency } from './worldBins';
import {
  placeSettlementStructures,
  type SettlementLoadOptions,
  type SettlementPlacement,
} from './worldSettle';

const WORLD_VIEW_RADIUS_M = 152;
const MAX_CONCURRENT_DECODES = 4;
const FRAME_COMMIT_BUDGET_MS = 2.5;
const MAX_CHUNKS_PER_FRAME = 2;

interface WorldManifestChunk {
  readonly cx: number;
  readonly cz: number;
}

interface WorldManifestDoc {
  readonly id?: string;
  readonly edge?: string;
  readonly size?: number;
  readonly chunkSize?: number;
  readonly seaLevel?: number;
  readonly heightMin?: number;
  readonly heightMax?: number;
  readonly playableBounds?: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly cameraSpawn?: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
    readonly fovDeg: number;
    readonly minDistance: number;
    readonly maxDistance: number;
  };
  readonly horizonFile?: string;
  readonly canopyFile?: string;
  readonly textureFiles?: readonly string[];
  readonly chunks?: readonly WorldManifestChunk[];
  readonly settlements?: readonly {
    readonly placements?: readonly SettlementPlacement[];
  }[];
  readonly worldState?: AshfoxWorldStateMeta;
}

interface LoadWorldOptions extends SettlementLoadOptions {
  readonly onProgress?: (progress: number) => void;
  readonly camera?: THREE.Camera;
  readonly focus?: THREE.Vector3;
  readonly viewRadius?: number;
  readonly onPartialMount?: (root: THREE.Group) => void;
}

interface LoadedWorldBundle {
  readonly scene: THREE.Group;
  readonly animations: readonly THREE.AnimationClip[];
  readonly manifest: WorldManifestDoc;
  readonly heightBins: Map<string, Uint16Array>;
}

type InitialManifestParts = Pick<LoadedWorldBundle, 'heightBins'> & {
  readonly structures: THREE.Group;
};

interface ChunkStreamEntry {
  readonly key: string;
  readonly name: string;
  readonly url: string;
  readonly cx: number;
  readonly cz: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  state: 'unloaded' | 'loading' | 'loaded';
  scene?: THREE.Object3D;
}

interface CameraBasis2D {
  readonly x: number;
  readonly z: number;
  readonly fwdX: number;
  readonly fwdZ: number;
  readonly hasFwd: boolean;
}

const chunkDistSqXZ = (c: ChunkStreamEntry, x: number, z: number): number => {
  const dx = Math.max(c.minX - x, 0, x - c.maxX);
  const dz = Math.max(c.minZ - z, 0, z - c.maxZ);
  return dx * dx + dz * dz;
};

const buildChunkEntries = (manifest: WorldManifestDoc, manifestUrl: string): ChunkStreamEntry[] => {
  const worldSize = requireWorldManifestSize(manifest.size);
  const chunkSize = manifest.chunkSize || worldSize / 4;
  const origin = -worldSize * 0.5;
  return (manifest.chunks ?? []).map((chunk) => {
    const minX = origin + chunk.cx * chunkSize;
    const minZ = origin + chunk.cz * chunkSize;
    return {
      key: `${chunk.cx}_${chunk.cz}`,
      name: `c_${chunk.cx}_${chunk.cz}`,
      url: resolveRelUrl(`chunks/c_${chunk.cx}_${chunk.cz}.glb`, manifestUrl),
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

const readCameraBasis = (
  camera?: THREE.Camera,
  focus?: THREE.Vector3,
  fallbackPos?: readonly [number, number, number],
): CameraBasis2D => {
  if (!camera) {
    return {
      x: focus?.x ?? fallbackPos?.[0] ?? 0,
      z: focus?.z ?? fallbackPos?.[2] ?? 0,
      fwdX: 0,
      fwdZ: 0,
      hasFwd: false,
    };
  }
  const camPos = camera.getWorldPosition(new THREE.Vector3());
  const camFwd = camera.getWorldDirection(new THREE.Vector3());
  const len = Math.hypot(camFwd.x, camFwd.z);
  if (len <= 1e-4) return { x: camPos.x, z: camPos.z, fwdX: 0, fwdZ: 0, hasFwd: false };
  return {
    x: camPos.x,
    z: camPos.z,
    fwdX: camFwd.x / len,
    fwdZ: camFwd.z / len,
    hasFwd: true,
  };
};

const scoreChunkPriority = (entry: ChunkStreamEntry, basis: CameraBasis2D): number => {
  const dx = (entry.minX + entry.maxX) * 0.5 - basis.x;
  const dz = (entry.minZ + entry.maxZ) * 0.5 - basis.z;
  const dist = Math.hypot(dx, dz);
  const dot = basis.hasFwd && dist > 1e-4 ? (dx * basis.fwdX + dz * basis.fwdZ) / dist : 0;
  return dist * (dot > 0 ? 1 - 0.35 * dot : 1);
};

const selectInitialChunks = (
  entries: readonly ChunkStreamEntry[],
  basis: CameraBasis2D,
  viewRadius: number,
  filterByRadius: boolean,
): ChunkStreamEntry[] => {
  const rSq = viewRadius * viewRadius;
  const filtered = filterByRadius
    ? entries.filter((entry) => chunkDistSqXZ(entry, basis.x, basis.z) <= rSq)
    : entries;
  return filtered
    .map((entry) => ({ entry, score: scoreChunkPriority(entry, basis) }))
    .sort((a, b) => a.score - b.score || a.entry.cz - b.entry.cz || a.entry.cx - b.entry.cx)
    .map((s) => s.entry);
};

const prepareWorldPart = (
  part: { readonly name: string; readonly scene: THREE.Object3D },
  floraUniforms: Set<{ value: number }>,
): void => {
  part.scene.name = part.name;
  applyWorldInitialLod0(part.scene);
  attachFloraWindHook(part.scene, floraUniforms);
  assignLoaderReflectionLayers(part.scene);
};

const commitSinglePart = (
  part: { readonly name: string; readonly scene: THREE.Object3D },
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
  renderer?: THREE.WebGLRenderer,
): void => {
  root.add(part.scene);
  bindWorldRootPom(part.scene, root);
  if (part.name.startsWith('c_')) deduplicateWorldMaterials(part.scene, root);
  getWorldLighting(root)?.bindWindows(part.scene);
  prepareWorldPart(part, floraUniforms);
  initPartTextures(part.scene, renderer, root);
  const ud = root.userData as { __ashfoxLodEpoch?: number };
  ud.__ashfoxLodEpoch = (ud.__ashfoxLodEpoch ?? 0) + 1;
};

const commitPartsWithBudget = async (
  parts: readonly {
    readonly entry: ChunkStreamEntry;
    readonly scene: THREE.Object3D;
  }[],
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
  opts: LoadWorldOptions,
  activeKeys: Set<string>,
): Promise<void> => {
  if (parts.length === 0) return;
  const commitItem = (item: {
    readonly entry: ChunkStreamEntry;
    readonly scene: THREE.Object3D;
  }) => {
    commitSinglePart(
      { name: item.entry.name, scene: item.scene },
      root,
      floraUniforms,
      opts.renderer,
    );
    item.entry.state = 'loaded';
    item.entry.scene = item.scene;
    activeKeys.add(item.entry.key);
  };
  if (typeof requestAnimationFrame !== 'function') {
    for (const part of parts) commitItem(part);
    return;
  }
  let idx = 0;
  while (idx < parts.length) {
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        const t0 = performance.now();
        let committed = 0;
        while (
          idx < parts.length &&
          committed < MAX_CHUNKS_PER_FRAME &&
          (committed === 0 || performance.now() - t0 < FRAME_COMMIT_BUDGET_MS)
        ) {
          commitItem(parts[idx++]!);
          committed += 1;
        }
        resolve();
      }),
    );
  }
};

const createBaseWorldRoot = (manifest: WorldManifestDoc): THREE.Group => {
  const root = new THREE.Group();
  root.name = `world_${manifest.id || 'scene'}`;
  const size = requireWorldManifestSize(manifest.size);
  const half = size * 0.5;
  const heightMin = manifest.heightMin ?? -20;
  const heightMax = manifest.heightMax ?? 90;
  root.userData.worldMeta = {
    size,
    edge: manifest.edge ?? 'landlocked',
    seaLevel: manifest.seaLevel ?? 0,
    heightMin,
    heightMax,
    playableBounds: manifest.playableBounds ?? {
      min: [-half, heightMin, -half],
      max: [half, heightMax, half],
    },
    ...(manifest.cameraSpawn ? { cameraSpawn: manifest.cameraSpawn } : {}),
    worldState: manifest.worldState || null,
  };
  return root;
};

const createProgressTracker = (totalCount: number, onProgress?: (p: number) => void) => {
  const progress = new Float64Array(Math.max(1, totalCount));
  return (index: number, p: number): void => {
    progress[index] = p;
    if (!onProgress || totalCount === 0) return;
    let sum = 0;
    for (let i = 0; i < totalCount; i += 1) sum += progress[i]!;
    onProgress(0.08 + 0.92 * (sum / totalCount));
  };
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
  const size = requireWorldManifestSize(manifest.size);
  const chunkSize = manifest.chunkSize || size / 4;
  return bindHorizonTiles(hz, { size, chunkSize } as Parameters<typeof bindHorizonTiles>[1]);
};

interface QueuedChunkDecode {
  readonly entry: ChunkStreamEntry;
  readonly onMounted?: (s: THREE.Object3D) => void;
}

const decodeQueuedChunk = (
  next: QueuedChunkDecode,
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
  opts: LoadWorldOptions,
  activeKeys: Set<string>,
  refreshHorizon: () => void,
  onDone: () => void,
): void => {
  void opts
    .loadGlb(next.entry.url, { signal: opts.signal })
    .then((gltf) => {
      if (opts.signal?.aborted) return;
      commitSinglePart(
        { name: next.entry.name, scene: gltf.scene },
        root,
        floraUniforms,
        opts.renderer,
      );
      (
        root.userData as {
          __ashfoxWaterMountChunk?: (c: THREE.Object3D) => void;
        }
      ).__ashfoxWaterMountChunk?.(gltf.scene);
      next.entry.scene = gltf.scene;
      next.entry.state = 'loaded';
      activeKeys.add(next.entry.key);
      refreshHorizon();
      next.onMounted?.(gltf.scene);
    })
    .catch(() => {
      if (next.entry.state === 'loading') next.entry.state = 'unloaded';
    })
    .finally(onDone);
};

const attachDynamicChunkStreamer = (
  root: THREE.Group,
  entries: readonly ChunkStreamEntry[],
  viewRadius: number,
  floraUniforms: Set<{ value: number }>,
  opts: LoadWorldOptions,
  activeKeys: Set<string>,
  refreshHorizon: () => void,
): void => {
  const rSq = viewRadius * viewRadius;
  let activeDecodes = 0;
  const queue: QueuedChunkDecode[] = [];
  const pump = (): void => {
    while (activeDecodes < MAX_CONCURRENT_DECODES && queue.length > 0 && !opts.signal?.aborted) {
      const next = queue.shift()!;
      activeDecodes += 1;
      decodeQueuedChunk(next, root, floraUniforms, opts, activeKeys, refreshHorizon, () => {
        activeDecodes = Math.max(0, activeDecodes - 1);
        pump();
      });
    }
  };
  root.userData.__ashfoxChunkStreamer = {
    viewRadius,
    activeKeys,
    requestInRadius(cameraPos: THREE.Vector3, onMounted?: (scene: THREE.Object3D) => void) {
      if (opts.signal?.aborted) return;
      for (const entry of entries) {
        if (entry.state === 'unloaded' && chunkDistSqXZ(entry, cameraPos.x, cameraPos.z) <= rSq) {
          entry.state = 'loading';
          queue.push({ entry, onMounted });
        }
      }
      pump();
    },
  };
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
  const basis = readCameraBasis(opts.camera, opts.focus, manifest.cameraSpawn?.position);
  const initialChunks = selectInitialChunks(
    chunkEntries,
    basis,
    viewRadius,
    Boolean(opts.camera || opts.focus),
  );
  const reportPart = createProgressTracker(
    baseItems.length + initialChunks.length,
    opts.onProgress,
  );
  opts.onProgress?.(0.08);
  const baseParts = await Promise.all(baseItems.map(loadBasePart(opts, reportPart)));
  for (const part of baseParts) commitSinglePart(part, root, floraUniforms, opts.renderer);
  const horizonTiles = bindWorldHorizonTiles(root, manifest);
  if (horizonTiles) root.userData.__ashfoxHorizonTiles = horizonTiles;
  if (baseParts.length > 0) opts.onPartialMount?.(root);
  const placements = (manifest.settlements ?? []).flatMap((s) => s.placements ?? []);
  const [heightBins, structures, chunkParts] = await Promise.all([
    loadWorldHeightBins(manifest.chunks ?? [], manifestUrl, opts.signal),
    placeSettlementStructures(placements, opts, root),
    runWithConcurrency(initialChunks, MAX_CONCURRENT_DECODES, opts.signal, async (entry, i) => ({
      entry,
      scene: (
        await opts.loadGlb(entry.url, {
          signal: opts.signal,
          onProgress: (p) => reportPart(baseItems.length + i, p),
        })
      ).scene,
    })),
  ]);
  if (root.userData.heightBins === undefined) root.userData.heightBins = heightBins;
  const activeKeys = new Set<string>();
  await commitPartsWithBudget(chunkParts, root, floraUniforms, opts, activeKeys);
  const refreshHorizon = () => horizonTiles?.refresh(activeKeys);
  refreshHorizon();
  attachDynamicChunkStreamer(
    root,
    chunkEntries,
    viewRadius,
    floraUniforms,
    opts,
    activeKeys,
    refreshHorizon,
  );
  return { heightBins, structures };
};

/** Loads a compiled `.world.json` manifest, base horizon/canopy, radius-filtered chunks, height bins, and instanced structures. */
export const loadWorldFromManifestUrl = async (
  manifestUrl: string,
  opts: LoadWorldOptions,
): Promise<LoadedWorldBundle> => {
  const res = await fetch(manifestUrl, { signal: opts.signal });
  if (!res.ok) throw new Error(`Failed to fetch world manifest (${res.status}): ${manifestUrl}`);
  const manifest = (await res.json()) as WorldManifestDoc;
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  opts.camera?.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
  const root = createBaseWorldRoot(manifest);
  const lighting = createWorldLighting(root, manifest.worldState);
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
