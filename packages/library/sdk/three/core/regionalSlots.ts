/** A slot owns one tile's draw list and vegetation. Retired slots cannot be
 * reissued until the context which drew them signals completion. */
import { type RegionalTileData } from './regionalTile';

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
    // A context is lost before its event arrives, and a fence made then fails every later wait.
    const fence = gl?.isContextLost?.() ? null : gl?.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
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
