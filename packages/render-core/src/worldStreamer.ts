import * as THREE from 'three';
import { createChunkRetryBackoff, type ChunkRetryBackoff } from './chunkBackoff';
import { chunkDistSqXZ, createChunkGrid, type ChunkStreamEntry } from './chunkGrid';
import { disposeGlbTree } from './glbLoad';

const MAX_CONCURRENT_STREAM_DECODES = 4;

interface QueuedChunkDecode {
  readonly entry: ChunkStreamEntry;
  readonly onMounted?: (s: THREE.Object3D) => void;
}

interface ChunkStreamerDeps {
  readonly root: THREE.Group;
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
  backoff: ChunkRetryBackoff<ChunkStreamEntry>,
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
      backoff.recordSuccess(next.entry);
      next.entry.scene = gltf.scene;
      next.entry.state = 'loaded';
      deps.activeKeys.add(next.entry.key);
      deps.refreshHorizon();
      next.onMounted?.(gltf.scene);
    })
    .catch(() => {
      if (next.entry.state === 'loading') next.entry.state = 'unloaded';
      if (!deps.signal?.aborted && !isDisposed()) backoff.recordFailure(next.entry);
    })
    .finally(onDone);
};

const enqueueChunksInRadius = (
  entries: Iterable<ChunkStreamEntry>,
  cameraPos: THREE.Vector3,
  rSq: number,
  backoff: ChunkRetryBackoff<ChunkStreamEntry>,
  queue: QueuedChunkDecode[],
  onMounted?: (scene: THREE.Object3D) => void,
): void => {
  for (const entry of entries) {
    if (entry.state !== 'unloaded') continue;
    if (chunkDistSqXZ(entry, cameraPos.x, cameraPos.z) > rSq) continue;
    if (!backoff.canAttempt(entry)) continue;
    entry.state = 'loading';
    queue.push({ entry, onMounted });
  }
};

/** Attaches a bounded-backoff radius chunk streamer to `deps.root.userData.__ashfoxChunkStreamer`. */
export const attachDynamicChunkStreamer = (
  entries: readonly ChunkStreamEntry[],
  deps: ChunkStreamerDeps,
): void => {
  const rSq = deps.viewRadius * deps.viewRadius;
  const candidates = createChunkGrid(entries);
  const backoff = createChunkRetryBackoff<ChunkStreamEntry>({ now: deps.now });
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
      const { x, z } = cameraPos;
      backoff.evictWhere((entry) => entry.state === 'unloaded' && chunkDistSqXZ(entry, x, z) > rSq);
      enqueueChunksInRadius(candidates(x, z, rSq), cameraPos, rSq, backoff, queue, onMounted);
      pump();
    },
  };
};
