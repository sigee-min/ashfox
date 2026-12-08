import * as THREE from 'three';
import { createChunkRetryBackoff, type ChunkRetryBackoff } from './chunkBackoff';
import { disposeGlbTree } from './glbLoad';

const MAX_CONCURRENT_STREAM_DECODES = 4;

export interface ChunkStreamEntry {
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

export const chunkDistSqXZ = (c: ChunkStreamEntry, x: number, z: number): number => {
  const dx = Math.max(c.minX - x, 0, x - c.maxX);
  const dz = Math.max(c.minZ - z, 0, z - c.maxZ);
  return dx * dx + dz * dz;
};

interface QueuedChunkDecode {
  readonly entry: ChunkStreamEntry;
  readonly onMounted?: (s: THREE.Object3D) => void;
}

interface ChunkStreamerDeps {
  readonly root: THREE.Group;
  readonly entries: readonly ChunkStreamEntry[];
  readonly viewRadius: number;
  readonly activeKeys: Set<string>;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly loadGlb: (
    url: string,
    opts?: { readonly signal?: AbortSignal },
  ) => Promise<{ readonly scene: THREE.Object3D }>;
  readonly commitPart: (part: { readonly name: string; readonly scene: THREE.Object3D }) => void;
  readonly refreshHorizon: () => void;
}

const decodeQueuedChunk = (
  next: QueuedChunkDecode,
  deps: ChunkStreamerDeps,
  backoff: ChunkRetryBackoff,
  isDisposed: () => boolean,
  onDone: () => void,
): void => {
  void deps
    .loadGlb(next.entry.url, { signal: deps.signal })
    .then((gltf) => {
      if (deps.signal?.aborted || isDisposed()) {
        disposeGlbTree(gltf.scene);
        return;
      }
      deps.commitPart({ name: next.entry.name, scene: gltf.scene });
      (
        deps.root.userData as {
          __ashfoxWaterMountChunk?: (c: THREE.Object3D) => void;
        }
      ).__ashfoxWaterMountChunk?.(gltf.scene);
      backoff.recordSuccess(next.entry.key);
      next.entry.scene = gltf.scene;
      next.entry.state = 'loaded';
      deps.activeKeys.add(next.entry.key);
      deps.refreshHorizon();
      next.onMounted?.(gltf.scene);
    })
    .catch(() => {
      if (next.entry.state === 'loading') next.entry.state = 'unloaded';
      if (!deps.signal?.aborted && !isDisposed()) backoff.recordFailure(next.entry.key);
    })
    .finally(onDone);
};

const enqueueChunksInRadius = (
  entries: readonly ChunkStreamEntry[],
  cameraPos: THREE.Vector3,
  rSq: number,
  backoff: ChunkRetryBackoff,
  queue: QueuedChunkDecode[],
  onMounted?: (scene: THREE.Object3D) => void,
): void => {
  for (const entry of entries) {
    if (entry.state !== 'unloaded') continue;
    if (chunkDistSqXZ(entry, cameraPos.x, cameraPos.z) > rSq) {
      backoff.evict(entry.key);
      continue;
    }
    if (!backoff.canAttempt(entry.key)) continue;
    entry.state = 'loading';
    queue.push({ entry, onMounted });
  }
};

/** Attaches a bounded-backoff radius chunk streamer to `deps.root.userData.__ashfoxChunkStreamer`. */
export const attachDynamicChunkStreamer = (deps: ChunkStreamerDeps): void => {
  const rSq = deps.viewRadius * deps.viewRadius;
  const backoff = createChunkRetryBackoff({ now: deps.now });
  let disposed = false;
  let activeDecodes = 0;
  const queue: QueuedChunkDecode[] = [];
  const dispose = (): void => {
    disposed = true;
    queue.length = 0;
    backoff.dispose();
    deps.signal?.removeEventListener('abort', dispose);
  };
  deps.signal?.addEventListener('abort', dispose, { once: true });
  const pump = (): void => {
    while (
      activeDecodes < MAX_CONCURRENT_STREAM_DECODES &&
      queue.length > 0 &&
      !deps.signal?.aborted &&
      !disposed
    ) {
      const next = queue.shift()!;
      activeDecodes += 1;
      decodeQueuedChunk(
        next,
        deps,
        backoff,
        () => disposed,
        () => {
          activeDecodes = Math.max(0, activeDecodes - 1);
          pump();
        },
      );
    }
  };
  deps.root.userData.__ashfoxChunkStreamer = {
    viewRadius: deps.viewRadius,
    activeKeys: deps.activeKeys,
    dispose,
    failureCount: () => backoff.size(),
    requestInRadius(cameraPos: THREE.Vector3, onMounted?: (scene: THREE.Object3D) => void) {
      if (deps.signal?.aborted || disposed) return;
      enqueueChunksInRadius(deps.entries, cameraPos, rSq, backoff, queue, onMounted);
      pump();
    },
  };
};
