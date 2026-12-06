import * as THREE from 'three';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  type WorldAtmoStateInput,
} from '@ashfox/engine-core/exports/worldSdk';
import {
  applyInitialLod0,
  assignLoaderReflectionLayers,
  attachFloraWindHook,
  deduplicateWorldMaterials,
  initPartTextures,
  stripInteriorHorizonOverlap,
} from './worldLoadHelp';
import { bindWorldRootPom } from './worldWaterPom';

const MAX_CONCURRENT_DECODES = 4;
const FRAME_COMMIT_BUDGET_MS = 2.5;
const MAX_CHUNKS_PER_FRAME = 2;

interface WorldManifestChunk {
  readonly cx: number;
  readonly cz: number;
}

interface WorldManifestPlacement {
  readonly structure: string;
  readonly alias?: string;
  readonly position: readonly [number, number, number];
  readonly facingDeg?: number;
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
  readonly settlements?: readonly { readonly placements?: readonly WorldManifestPlacement[] }[];
  readonly worldState?: WorldAtmoStateInput;
}

interface LoadWorldOptions {
  readonly onProgress?: (progress: number) => void;
  readonly signal?: AbortSignal;
  readonly structures?: Readonly<Record<string, string>>;
  readonly camera?: THREE.Camera;
  readonly renderer?: THREE.WebGLRenderer;
  readonly onPartialMount?: (root: THREE.Group) => void;
  readonly loadGlb: (
    url: string,
    opts?: { readonly signal?: AbortSignal; readonly onProgress?: (p: number) => void },
  ) => Promise<{ readonly scene: THREE.Object3D }>;
}

interface LoadedWorldBundle {
  readonly scene: THREE.Group;
  readonly animations: readonly THREE.AnimationClip[];
  readonly manifest: WorldManifestDoc;
  readonly heightBins: Map<string, Uint16Array>;
}

const resolveRelativeUrl = (relPath: string, baseUrl: string): string => {
  if (/^(https?:|blob:|data:)/i.test(relPath)) return relPath;
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const origin = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const base = baseUrl ? new URL(baseUrl, origin) : new URL(origin);
  const resolved = new URL(relPath, base);
  if (base.search && !resolved.search) resolved.search = base.search;
  return resolved.href;
};

interface WorldFileRequest {
  readonly name: string;
  readonly url: string;
  readonly cx?: number;
  readonly cz?: number;
}

const collectWorldFiles = (manifest: WorldManifestDoc, manifestUrl: string) => {
  const baseItems: WorldFileRequest[] = [];
  const chunkItems: WorldFileRequest[] = [];
  const chunks = manifest.chunks ?? [];
  if (manifest.horizonFile) {
    baseItems.push({
      name: 'world_horizon',
      url: resolveRelativeUrl(manifest.horizonFile, manifestUrl),
    });
  }
  if (manifest.canopyFile) {
    baseItems.push({
      name: 'world_canopy',
      url: resolveRelativeUrl(manifest.canopyFile, manifestUrl),
    });
  }
  for (const chunk of chunks) {
    chunkItems.push({
      name: `c_${chunk.cx}_${chunk.cz}`,
      url: resolveRelativeUrl(`chunks/c_${chunk.cx}_${chunk.cz}.glb`, manifestUrl),
      cx: chunk.cx,
      cz: chunk.cz,
    });
  }
  return { baseItems, chunkItems };
};

const loadPlayableMeta = async (glbUrl: string, signal?: AbortSignal): Promise<unknown> => {
  const u = new URL(glbUrl);
  if (!u.pathname.endsWith('.glb')) return null;
  u.pathname = `${u.pathname.slice(0, -'.glb'.length)}.structure.json`;
  const res = await fetch(u.href, { signal });
  return res.ok ? res.json() : null;
};

const STRUCTURE_SHELL_MESH_RE = /(?:_voxels|_lod1_voxels|_lod2|_lod2_horizon|_mesh)$/i;

interface InteriorPropRef {
  readonly obj: THREE.Object3D;
  readonly pos: THREE.Vector3;
  readonly cullDistSq?: number;
}

const isInteriorPropsGroup = (obj: THREE.Object3D): boolean => {
  const ud = obj.userData as { ashfoxRole?: string } | undefined;
  return ud?.ashfoxRole === 'interior_props' || /_interior_props$/i.test(obj.name || '');
};

const markMeshNoShadow = (mesh: THREE.Mesh): void => {
  mesh.castShadow = false;
  (mesh.userData as { __ashfoxNoCastShadow?: boolean }).__ashfoxNoCastShadow = true;
};

const addInteriorGroup = (
  obj: THREE.Object3D,
  list: InteriorPropRef[],
  tagged: Set<THREE.Object3D>,
): void => {
  const grpUd = obj.userData as { cullDistanceM?: number; castShadowInWorld?: boolean };
  const noShadow = grpUd.castShadowInWorld !== true;
  const dist =
    typeof grpUd.cullDistanceM === 'number' && grpUd.cullDistanceM > 0 ? grpUd.cullDistanceM : 28;
  list.push({ obj, pos: obj.getWorldPosition(new THREE.Vector3()), cullDistSq: dist * dist });
  obj.traverse((sub) => {
    tagged.add(sub);
    const mesh = sub as THREE.Mesh;
    if (mesh.isMesh && noShadow) markMeshNoShadow(mesh);
  });
};

const registerStructureInteriorProps = (building: THREE.Object3D, root: THREE.Group): void => {
  building.updateMatrixWorld(true);
  const ud = root.userData as { __ashfoxInteriorProps?: InteriorPropRef[] };
  const list = (ud.__ashfoxInteriorProps ??= []);
  const tagged = new Set<THREE.Object3D>();
  building.traverse((obj) => {
    if (isInteriorPropsGroup(obj)) addInteriorGroup(obj, list, tagged);
  });
  building.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || tagged.has(mesh)) return;
    if (
      STRUCTURE_SHELL_MESH_RE.test(mesh.name || '') ||
      /_LOD[12]$/i.test(mesh.parent?.name || '')
    ) {
      return;
    }
    markMeshNoShadow(mesh);
    list.push({ obj: mesh, pos: mesh.getWorldPosition(new THREE.Vector3()), cullDistSq: 28 * 28 });
  });
};

const placeSettlementStructures = async (
  manifest: WorldManifestDoc,
  opts: LoadWorldOptions,
  root: THREE.Group,
): Promise<THREE.Group> => {
  const group = new THREE.Group();
  group.name = 'settlement_structures';
  const placements = (manifest.settlements ?? []).flatMap((s) => s.placements ?? []);
  const ids = [...new Set(placements.map((p) => p.structure))].filter(
    (id) => opts.structures?.[id],
  );
  if (ids.length === 0) return group;
  const entries = await Promise.all(
    ids.map(async (id): Promise<[string, { scene: THREE.Object3D; playable: unknown }]> => {
      const url = resolveRelativeUrl(opts.structures![id]!, '');
      const [gltf, playable] = await Promise.all([
        opts.loadGlb(url, { signal: opts.signal }),
        loadPlayableMeta(url, opts.signal),
      ]);
      bindWorldRootPom(gltf.scene, root);
      deduplicateWorldMaterials(gltf.scene, root);
      initPartTextures(gltf.scene, opts.renderer, root);
      return [id, { scene: gltf.scene, playable }];
    }),
  );
  const templates = new Map(entries);
  for (const p of placements) {
    const tpl = templates.get(p.structure);
    if (!tpl) continue;
    const building = tpl.scene.clone(true);
    applyInitialLod0(building);
    if (tpl.playable) building.userData.playable = tpl.playable;
    building.name = `structure_${p.alias ?? p.structure}`;
    building.position.set(p.position[0], p.position[1], p.position[2]);
    building.rotation.y = THREE.MathUtils.degToRad(p.facingDeg ?? 0);
    building.userData.placement = p.alias;
    registerStructureInteriorProps(building, root);
    group.add(building);
  }
  return group;
};

const loadHeightBins = async (
  manifest: WorldManifestDoc,
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<Map<string, Uint16Array>> => {
  const heightBins = new Map<string, Uint16Array>();
  await Promise.all(
    (manifest.chunks ?? []).map(async (chunk) => {
      const url = resolveRelativeUrl(`chunks/c_${chunk.cx}_${chunk.cz}.height.bin`, manifestUrl);
      try {
        const binRes = await fetch(url, { signal });
        if (binRes.ok) {
          heightBins.set(`${chunk.cx}_${chunk.cz}`, new Uint16Array(await binRes.arrayBuffer()));
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
      }
    }),
  );
  return heightBins;
};

interface CameraBasis2D {
  readonly x: number;
  readonly z: number;
  readonly fwdX: number;
  readonly fwdZ: number;
  readonly hasFwd: boolean;
}

const readCameraBasis = (camera?: THREE.Camera): CameraBasis2D => {
  if (!camera) return { x: 0, z: 0, fwdX: 0, fwdZ: 0, hasFwd: false };
  const camPos = camera.getWorldPosition(new THREE.Vector3());
  const camFwd = camera.getWorldDirection(new THREE.Vector3());
  const len = Math.hypot(camFwd.x, camFwd.z);
  if (len <= 1e-4) return { x: camPos.x, z: camPos.z, fwdX: 0, fwdZ: 0, hasFwd: false };
  return { x: camPos.x, z: camPos.z, fwdX: camFwd.x / len, fwdZ: camFwd.z / len, hasFwd: true };
};

const scoreChunkPriority = (
  item: WorldFileRequest,
  worldSize: number,
  chunkSize: number,
  basis: CameraBasis2D,
): number => {
  const dx = -worldSize * 0.5 + ((item.cx ?? 0) + 0.5) * chunkSize - basis.x;
  const dz = -worldSize * 0.5 + ((item.cz ?? 0) + 0.5) * chunkSize - basis.z;
  const dist = Math.hypot(dx, dz);
  const dot = basis.hasFwd && dist > 1e-4 ? (dx * basis.fwdX + dz * basis.fwdZ) / dist : 0;
  return dist * (dot > 0 ? 1 - 0.35 * dot : 1);
};

const sortChunksByCameraPriority = (
  chunkItems: readonly WorldFileRequest[],
  manifest: WorldManifestDoc,
  camera?: THREE.Camera,
): WorldFileRequest[] => {
  const worldSize = manifest.size || 256;
  const chunkSize = manifest.chunkSize || worldSize / 4;
  const basis = readCameraBasis(camera);
  return chunkItems
    .map((item) => ({ item, score: scoreChunkPriority(item, worldSize, chunkSize, basis) }))
    .sort(
      (a, b) =>
        a.score - b.score ||
        (a.item.cz ?? 0) - (b.item.cz ?? 0) ||
        (a.item.cx ?? 0) - (b.item.cx ?? 0),
    )
    .map((s) => s.item);
};

const runWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
};

const chunkCoverageHalf = (manifest: WorldManifestDoc, worldSize: number): number => {
  const chunkSize = manifest.chunkSize || worldSize / 4;
  let half = 0;
  for (const { cx, cz } of manifest.chunks ?? []) {
    const x0 = cx * chunkSize - worldSize * 0.5;
    const z0 = cz * chunkSize - worldSize * 0.5;
    half = Math.max(
      half,
      Math.abs(x0),
      Math.abs(x0 + chunkSize),
      Math.abs(z0),
      Math.abs(z0 + chunkSize),
    );
  }
  return half;
};

const prepareWorldPart = (
  part: { readonly name: string; readonly scene: THREE.Object3D },
  floraUniforms: Set<{ value: number }>,
): void => {
  part.scene.name = part.name;
  applyInitialLod0(part.scene);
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
  prepareWorldPart(part, floraUniforms);
  initPartTextures(part.scene, renderer, root);
};

const commitPartsWithBudget = async (
  parts: readonly { readonly name: string; readonly scene: THREE.Object3D }[],
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
  opts: LoadWorldOptions,
): Promise<void> => {
  if (parts.length === 0) return;
  if (typeof requestAnimationFrame !== 'function') {
    for (const part of parts) commitSinglePart(part, root, floraUniforms, opts.renderer);
    return;
  }
  let idx = 0;
  while (idx < parts.length) {
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        const t0 = performance.now();
        let committed = 0;
        while (
          idx < parts.length &&
          committed < MAX_CHUNKS_PER_FRAME &&
          (committed === 0 || performance.now() - t0 < FRAME_COMMIT_BUDGET_MS)
        ) {
          commitSinglePart(parts[idx++]!, root, floraUniforms, opts.renderer);
          committed += 1;
        }
        resolve();
      });
    });
  }
};

const createBaseWorldRoot = (manifest: WorldManifestDoc): THREE.Group => {
  const root = new THREE.Group();
  root.name = `world_${manifest.id || 'scene'}`;
  const size = manifest.size || 256;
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

const mountLoadedParts = (
  parts: readonly { readonly name: string; readonly scene: THREE.Object3D }[],
  root: THREE.Group,
  floraUniforms: Set<{ value: number }>,
  renderer?: THREE.WebGLRenderer,
): void => {
  for (const part of parts) {
    root.add(part.scene);
    bindWorldRootPom(part.scene, root);
    prepareWorldPart(part, floraUniforms);
  }
  initPartTextures(root, renderer, root);
};

/** Loads a compiled `.world.json` manifest, chunks, canopy, height bins, and structures. */
export const loadWorldFromManifestUrl = async (
  manifestUrl: string,
  opts: LoadWorldOptions,
): Promise<LoadedWorldBundle> => {
  const res = await fetch(manifestUrl, { signal: opts.signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch world manifest (${res.status}): ${manifestUrl}`);
  }
  const manifest = (await res.json()) as WorldManifestDoc;
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  opts.camera?.layers.enable(ASHFOX_REFL_DETAIL_LAYER);
  const { baseItems, chunkItems } = collectWorldFiles(manifest, manifestUrl);
  const prioritizedChunks = sortChunksByCameraPriority(chunkItems, manifest, opts.camera);
  const reportPart = createProgressTracker(
    baseItems.length + prioritizedChunks.length,
    opts.onProgress,
  );
  opts.onProgress?.(0.08);
  const loadGlbPart = async (item: WorldFileRequest, pIdx: number) => {
    const gltf = await opts.loadGlb(item.url, {
      signal: opts.signal,
      onProgress: (p) => reportPart(pIdx, p),
    });
    return { name: item.name, scene: gltf.scene };
  };
  const root = createBaseWorldRoot(manifest);
  const floraUniforms = new Set<{ value: number }>();
  root.userData.updateFlora = (dt: number) => {
    if (!(dt > 0)) return;
    for (const u of floraUniforms) u.value += dt;
  };
  const baseParts = await Promise.all(baseItems.map((item, i) => loadGlbPart(item, i)));
  mountLoadedParts(baseParts, root, floraUniforms, opts.renderer);
  if (baseParts.length > 0) opts.onPartialMount?.(root);
  const [heightBins, structures, chunkParts] = await Promise.all([
    loadHeightBins(manifest, manifestUrl, opts.signal),
    placeSettlementStructures(manifest, opts, root),
    runWithConcurrency(prioritizedChunks, MAX_CONCURRENT_DECODES, opts.signal, (item, i) =>
      loadGlbPart(item, baseItems.length + i),
    ),
  ]);
  if (root.userData.heightBins === undefined) root.userData.heightBins = heightBins;
  await commitPartsWithBudget(chunkParts, root, floraUniforms, opts);
  if ((manifest.chunks?.length ?? 0) > 0) {
    const hz = root.getObjectByName('world_horizon');
    if (hz) stripInteriorHorizonOverlap(hz, chunkCoverageHalf(manifest, manifest.size ?? 256));
  }
  root.add(structures);
  opts.onProgress?.(1);
  return { scene: root, animations: [], manifest, heightBins };
};
