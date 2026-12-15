import * as THREE from 'three';
import type { AshfoxCameraTarget } from './types';

/** Snapshot the bearing once per selection. Callers retain their own radius and tie order. */
export function chunkPriority(pos: THREE.Vector3, target?: AshfoxCameraTarget) {
  const forward = new THREE.Vector3();
  if (target && 'getWorldDirection' in target) target.getWorldDirection(forward);
  const length = Math.hypot(forward.x, forward.z);
  const fx = length > 1e-4 ? forward.x / length : 0;
  const fz = length > 1e-4 ? forward.z / length : 0;
  return (x: number, z: number) => {
    const dx = x - pos.x;
    const dz = z - pos.z;
    const dist = Math.hypot(dx, dz);
    const dot = dist > 1e-4 ? (dx * fx + dz * fz) / dist : 0;
    return dist * (dot > 0 ? 1 - 0.35 * dot : 1);
  };
}

interface ScheduledChunk {
  key: string;
  cancel: () => void;
}

/** Decode slots end before frame admission. Running decodes retain ownership until they settle. */
export function createChunkScheduler(onBatch?: () => void) {
  const decodes: (ScheduledChunk & { priority: number; start: () => Promise<void> })[] = [];
  const commits: (ScheduledChunk & { mount: () => boolean })[] = [];
  let active = 0;
  let frame: number | undefined;
  let disposed = false;

  function decode<T>(key: string, priority: number, run: () => Promise<T>) {
    return new Promise<T | undefined>((resolve, reject) => {
      if (disposed) return resolve(undefined);
      const start = async () => {
        active++;
        try {
          resolve(await run());
        } catch (error) {
          reject(error);
        } finally {
          active--;
          void decodes.shift()?.start();
        }
      };
      if (active < 4) return void start();
      const last = decodes[decodes.length - 1];
      decodes.push({ key, priority, start, cancel: () => resolve(undefined) });
      if (last && priority < last.priority) decodes.sort((a, b) => a.priority - b.priority);
    });
  }

  function drain() {
    const start = performance.now();
    let count = 0;
    while (commits.length && count < 2 && (!count || performance.now() - start < 2.5)) {
      if (!commits.shift()!.mount()) break;
      count++;
    }
    frame = undefined;
    if (count) onBatch?.();
    if (commits.length) frame ??= requestAnimationFrame(drain);
  }

  function commit<T>(key: string, run: () => T) {
    if (disposed) return Promise.resolve(undefined);
    if (typeof requestAnimationFrame !== 'function') {
      const result = run();
      onBatch?.();
      return Promise.resolve(result);
    }
    return new Promise<T | undefined>((resolve, reject) => {
      const mount = () => {
        try {
          resolve(run());
          return true;
        } catch (error) {
          reject(error);
          return false;
        }
      };
      commits.push({ key, mount, cancel: () => resolve(undefined) });
      frame ??= requestAnimationFrame(drain);
    });
  }

  function cancel(key?: string) {
    for (const queue of [decodes, commits]) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (key === undefined || queue[i]!.key === key) queue.splice(i, 1)[0]!.cancel();
      }
    }
    if (!commits.length && frame !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      frame = undefined;
    }
  }

  return {
    decode,
    commit,
    cancel,
    get disposed() {
      return disposed;
    },
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
