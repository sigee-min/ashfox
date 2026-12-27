/** A slot owns one tile's draw list and vegetation. Retired slots cannot be
 * reissued until the context which drew them signals completion. */
import type * as THREE from 'three';
import { geometryBytes, type RegionalTileData } from './regionalTile';

interface RegionalDrawSlot {
  generation: number;
  data?: RegionalTileData;
}

interface Retirement {
  gl: WebGL2RenderingContext;
  fence: WebGLSync;
  done: (reusable: boolean) => void;
}

function release(slot: RegionalDrawSlot) {
  for (const mesh of slot.data!.meshes) mesh.geometry.dispose();
  slot.data = undefined;
}

export class RegionalSlots {
  retired = 0;
  private readonly active = new WeakMap<RegionalTileData, RegionalDrawSlot>();
  private readonly updates = new WeakMap<RegionalTileData, (() => void)[]>();
  private readonly free: RegionalDrawSlot[] = [];
  private readonly pending: Retirement[] = [];

  constructor(private readonly context: () => WebGL2RenderingContext | undefined) {}

  mount(data: RegionalTileData) {
    this.collect();
    const slot = this.free.pop() ?? { generation: 0 };
    slot.generation++;
    slot.data = data;
    this.active.set(data, slot);
  }

  capture(data: RegionalTileData) {
    const slot = this.active.get(data)!;
    const generation = slot.generation;
    return () => slot.generation === generation && slot.data === data && this.active.has(data);
  }

  prepare(old: RegionalTileData, next: RegionalTileData) {
    if (old.meshes === next.meshes || !fitsTile(old, next)) return next;
    const bytes = next.meshes.reduce(
      (n, m, i) => n + geometryBytes(old.meshes[i]!.geometry) - geometryBytes(m.geometry),
      next.bytes,
    );
    const data = { ...next, bytes };
    this.updates.set(
      data,
      next.meshes.map((mesh, i) => prepareGeometry(old.meshes[i]!.geometry, mesh.geometry)),
    );
    return data;
  }

  /** Keep the draw slot and the existing GPU names while every span fits. */
  replace(old: RegionalTileData, next: RegionalTileData) {
    const slot = this.active.get(old)!;
    const writes = this.updates.get(next);
    if (old.meshes !== next.meshes && !writes) {
      this.mount(next);
      this.retire(old);
      return;
    }
    this.active.delete(old);
    slot.generation++;
    slot.data = next;
    this.active.set(next, slot);
    if (writes) {
      for (const write of writes) write();
      this.updates.delete(next);
    }
  }

  retire(data: RegionalTileData) {
    this.retired++;
    const slot = this.active.get(data)!;
    this.active.delete(data);
    this.defer((reusable) => {
      release(slot);
      if (reusable) this.free.push(slot);
    });
  }

  defer(done: (reusable: boolean) => void) {
    const gl = this.context();
    const fence = gl?.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (gl && fence) {
      this.pending.push({ gl, fence, done });
      return;
    }
    // A failed fence leaves reclamation to WebGL. Never recycle its names.
    done(!gl);
  }

  collect() {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const { gl, fence, done } = this.pending[i]!;
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) continue;
      gl.deleteSync(fence);
      this.pending.splice(i, 1);
      done(status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED);
    }
  }

  dispose() {
    for (const { gl, fence, done } of this.pending) {
      gl.deleteSync(fence);
      done(false);
    }
    this.pending.length = this.free.length = 0;
  }
}

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

const fits = (held: Attribute | undefined, next: Attribute) =>
  held &&
  held.itemSize === next.itemSize &&
  held.normalized === next.normalized &&
  held.array.constructor === next.array.constructor &&
  held.array.length >= next.array.length;

function fitsTile(old: RegionalTileData, next: RegionalTileData) {
  return (
    old.meshes.length === next.meshes.length &&
    next.meshes.every((m, i) => fitsMesh(old.meshes[i]!.geometry, m.geometry))
  );
}

function fitsMesh(held: THREE.BufferGeometry, next: THREE.BufferGeometry) {
  return (
    fits(held.index!, next.index!) &&
    Object.keys(held.attributes).length === Object.keys(next.attributes).length &&
    Object.entries(next.attributes).every(([name, attribute]) =>
      fits(held.attributes[name], attribute),
    )
  );
}

// Reuse Three's upload identity. Compare the bytes, including signed zero, and
// narrow bufferSubData to the first and last changed components of each plane.
function changedRange(held: Attribute, next: Attribute) {
  const bytes = (a: Attribute) =>
    new Uint8Array(a.array.buffer, a.array.byteOffset, a.array.byteLength);
  const from = bytes(next),
    to = bytes(held);
  let start = 0,
    end = from.length;
  while (start < end && from[start] === to[start]) start++;
  if (start === end) return;
  while (end > start && from[end - 1] === to[end - 1]) end--;
  const unit = held.array.BYTES_PER_ELEMENT;
  const first = Math.floor(start / unit);
  const buffer = held as THREE.BufferAttribute;
  return () => {
    to.set(from.subarray(start, end), start);
    buffer.addUpdateRange(first, Math.ceil(end / unit) - first);
    buffer.needsUpdate = true;
  };
}

function prepareGeometry(held: THREE.BufferGeometry, next: THREE.BufferGeometry) {
  // Vertex planes are immutable while the old revision is drawn. Closing walls
  // may still rotate the index prefix as neighbours stream in before publication.
  const planes = Object.entries(held.attributes).map(([name, attribute]) => ({
    name,
    attribute,
    write: changedRange(attribute, next.attributes[name]!),
  }));
  return () => {
    next.setDrawRange(0, next.index!.count);
    changedRange(held.index!, next.index!)?.();
    next.setIndex(held.index);
    held.setIndex(null);
    for (const { name, attribute, write } of planes) {
      write?.();
      next.setAttribute(name, attribute);
      held.deleteAttribute(name);
    }
    held.dispose();
  };
}
