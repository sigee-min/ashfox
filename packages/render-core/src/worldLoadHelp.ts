import type * as THREE from 'three';

export {
  applyInitialLod0,
  assignLoaderReflectionLayers,
  attachFloraWindHook,
  computePlayableWorldBounds,
  computeWorldFrustumPlanes,
  deduplicateWorldMaterials,
  initPartTextures,
  stripInteriorHorizonOverlap,
  type WorldMetaView,
} from '../../../library/sdk/three/v185/worldFlora';
export { bindHorizonTiles } from '../../../library/sdk/three/v185/worldQuery';

const LOD_TIER_RE = /(?:^|_)LOD([0-2])$/i;

/** Resolves LOD tier index (`0 | 1 | 2`) from `extras.ashfoxTier`, `extras.ashfoxLod`, or `*_LOD[0-2]` node naming. */
export const resolveAshfoxLodTier = (obj: THREE.Object3D): 0 | 1 | 2 | null => {
  const ud = obj.userData as { ashfoxTier?: unknown; ashfoxLod?: unknown } | undefined;
  if (ud?.ashfoxTier === 0 || ud?.ashfoxTier === 1 || ud?.ashfoxTier === 2) return ud.ashfoxTier;
  const raw = ud?.ashfoxLod;
  if (raw === 0 || raw === 1 || raw === 2) return raw;
  if (typeof raw === 'string') {
    const sm = /^(?:LOD)?([0-2])$/i.exec(raw.trim());
    if (sm) return Number(sm[1]) as 0 | 1 | 2;
  }
  if (raw && typeof raw === 'object') {
    const t = (raw as { tier?: unknown }).tier;
    if (t === 0 || t === 1 || t === 2) return t;
  }
  const m = LOD_TIER_RE.exec(obj.name || '');
  return m ? (Number(m[1]) as 0 | 1 | 2) : null;
};

/** Walks children of `root`, stopping descent at any tier root (`ashfoxTier`, `ashfoxLod`, or `*_LOD[0-2]`). */
export const visitTierRoots = (
  root: THREE.Object3D,
  onTier: (obj: THREE.Object3D, tier: 0 | 1 | 2) => void,
): void => {
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj) continue;
    const tier = obj === root ? null : resolveAshfoxLodTier(obj);
    if (tier !== null) {
      onTier(obj, tier);
      continue;
    }
    for (let i = obj.children.length - 1; i >= 0; i -= 1) stack.push(obj.children[i]!);
  }
};

/** Sets initial LOD0 visibility across both `extras.ashfoxLod` and `MSFT_lod` subtrees. */
export const applyWorldInitialLod0 = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    const tier = resolveAshfoxLodTier(obj);
    if (tier !== null) obj.visible = tier === 0;
  });
};

export interface MeshGeomStats {
  triangles: number;
  vertices: number;
}

const addMeshStats = (obj: THREE.Object3D, acc: MeshGeomStats): void => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh || !mesh.geometry) return;
  const pos = mesh.geometry.attributes?.position;
  if (!pos) return;
  const inst = mesh as THREE.InstancedMesh;
  const count = inst.isInstancedMesh ? inst.count : 1;
  acc.vertices += pos.count * count;
  acc.triangles += mesh.geometry.index
    ? Math.round((mesh.geometry.index.count / 3) * count)
    : Math.round((pos.count / 3) * count);
};

export const measureNodesGeometry = (nodes: readonly THREE.Object3D[]): MeshGeomStats => {
  const acc: MeshGeomStats = { triangles: 0, vertices: 0 };
  for (const root of nodes) root.traverse((obj) => addMeshStats(obj, acc));
  return acc;
};

export const resolveWorldRelativeUrl = (relPath: string, baseUrl = ''): string => {
  if (/^(https?:|blob:|data:)/i.test(relPath)) return relPath;
  const rawOrigin = typeof window !== 'undefined' ? window.location.href : '';
  const origin = /^https?:/i.test(rawOrigin) ? rawOrigin : 'http://127.0.0.1/';
  const base = baseUrl ? new URL(baseUrl, origin) : new URL(origin);
  const resolved = new URL(relPath, base);
  if (base.search && !resolved.search) resolved.search = base.search;
  return resolved.href;
};

export const loadWorldHeightBins = async (
  chunks: readonly { readonly cx: number; readonly cz: number }[],
  manifestUrl: string,
  signal?: AbortSignal,
): Promise<Map<string, Uint16Array>> => {
  const heightBins = new Map<string, Uint16Array>();
  await Promise.all(
    chunks.map(async (chunk) => {
      const url = resolveWorldRelativeUrl(
        `chunks/c_${chunk.cx}_${chunk.cz}.height.bin`,
        manifestUrl,
      );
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

export const measureBaseGeometry = (
  root: THREE.Object3D | undefined,
  excludedRoots: ReadonlySet<THREE.Object3D>,
): MeshGeomStats => {
  const acc: MeshGeomStats = { triangles: 0, vertices: 0 };
  if (!root) return acc;
  const stack: THREE.Object3D[] = [root];
  while (stack.length > 0) {
    const obj = stack.pop();
    if (!obj || !obj.visible || excludedRoots.has(obj)) continue;
    addMeshStats(obj, acc);
    for (const child of obj.children) stack.push(child);
  }
  return acc;
};

/** Runs async `worker` over `items` with bounded concurrency `limit`. */
export const runWithConcurrency = async <T, R>(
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
