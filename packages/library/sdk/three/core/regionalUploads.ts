/** WebGL stays on the renderer thread. One allowance covers texture writes,
 * program setup and tile publication between consecutive animation frames. */
import * as THREE from 'three';

export class RegionalUploads {
  private readonly stage = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly surface = new THREE.MeshBasicMaterial();
  private readonly proxy = new THREE.Mesh(undefined, this.surface);
  private readonly pending = new Set<() => void>();
  private frame?: number;
  private paused = false;
  private disposed = false;
  private last = 0;
  private spent = 0;
  private tiles = 0;
  private bytes = 0;
  tileAvailable(count: number, bytes: number) {
    return this.available && this.tiles < count && this.bytes < bytes;
  }
  chargeTile(bytes: number) {
    if (typeof requestAnimationFrame === 'undefined') return;
    this.tiles++;
    this.bytes += bytes;
    this.schedule();
  }
  private allowance = 4;
  private largest = 0;
  private overruns = 0;

  constructor() {
    this.surface.visible = false;
    this.proxy.frustumCulled = false;
    this.stage.add(this.proxy);
  }

  /** Three uploads geometry during projection, before testing material visibility.
   * Visit one mesh at a time without submitting fragments or clearing the host target. */
  async geometry(
    renderer: THREE.WebGLRenderer,
    meshes: readonly THREE.Mesh[],
    signal: AbortSignal,
    current: () => boolean,
  ) {
    if (!renderer.render) return;
    for (const mesh of meshes) {
      if (!current()) return;
      await this.write(signal, () => {
        if (!current()) return;
        const clear = renderer.autoClear;
        const reset = renderer.info.autoReset;
        const original = this.proxy.geometry;
        try {
          this.proxy.geometry = mesh.geometry;
          renderer.autoClear = false;
          renderer.info.autoReset = false;
          renderer.render(this.stage, this.camera);
        } finally {
          renderer.autoClear = clear;
          renderer.info.autoReset = reset;
          this.proxy.geometry = original;
        }
      });
    }
  }

  async texture(renderer: THREE.WebGLRenderer, texture: THREE.Texture, signal: AbortSignal) {
    if (
      !(texture instanceof THREE.CompressedTexture) ||
      texture instanceof THREE.CompressedArrayTexture
    )
      return this.write(signal, () => renderer.initTexture(texture));

    // Allocate immutable storage without Three submitting every mip in one call.
    // Keep the source intact for context restoration and other clones.
    await this.write(signal, () => {
      texture.source.dataReady = false;
      try {
        renderer.initTexture(texture);
      } finally {
        texture.source.dataReady = true;
      }
    });
    await writeRegionalLayer(renderer, this, signal, texture, undefined, texture);
  }

  pause() {
    this.paused = true;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
  }

  resume() {
    if (this.disposed) return;
    this.paused = false;
    this.schedule();
  }

  private schedule() {
    if (!this.paused && (this.pending.size || this.spent || this.tiles))
      this.frame ??= requestAnimationFrame(this.advance);
  }

  get available() {
    return !this.paused && this.spent < this.allowance;
  }

  stats() {
    return {
      uploadMs: this.spent,
      uploadAllowanceMs: this.allowance,
      peakUploadMs: this.largest,
      uploadOverruns: this.overruns,
      queuedUploads: this.pending.size,
    };
  }

  private readonly advance = (now: number) => {
    this.frame = undefined;
    const elapsed = this.last ? now - this.last : 0;
    this.allowance = Math.max(2, Math.min(4, 1000 / 60 - elapsed + this.spent));
    this.spent = 0;
    this.tiles = 0;
    this.bytes = 0;
    this.last = now;
    for (const resume of this.pending) {
      if (!this.available) break;
      resume();
    }
  };

  measure<T>(run: () => T): T {
    if (this.paused || typeof requestAnimationFrame === 'undefined') return run();
    const start = performance.now();
    try {
      return run();
    } finally {
      const before = this.spent;
      this.spent += performance.now() - start;
      this.largest = Math.max(this.largest, this.spent);
      if (before <= 4 && this.spent > 4) this.overruns++;
      this.schedule();
    }
  }

  write(signal: AbortSignal, run: () => void) {
    return new Promise<void>((done, fail) => {
      // Only deferred work needs a listener. A frame, abort or shutdown
      // takes ownership of the same continuation and settles it once.
      const resume = () => {
        if (this.pending.delete(resume)) signal.removeEventListener('abort', resume);
        try {
          signal.throwIfAborted();
          if (this.disposed) throw new DOMException('Disposed', 'AbortError');
          done(this.measure(run));
        } catch (error) {
          fail(error);
        }
      };
      if (this.available || signal.aborted || this.disposed) return resume();
      this.pending.add(resume);
      this.schedule();
      signal.addEventListener('abort', resume, { once: true });
    });
  }

  dispose() {
    this.disposed = true;
    this.surface.dispose();
    this.proxy.geometry.dispose();
    this.pause();
    for (const resume of this.pending) resume();
  }
}

// WebGL compressed sRGB counterparts of the four Basis targets.
const regionalSrgbFormats = new Map<number, number>([
  [THREE.RGBA_ASTC_4x4_Format, 0x93d0],
  [THREE.RGBA_BPTC_Format, 0x8e8d],
  [THREE.RGBA_ETC2_EAC_Format, 0x9279],
  [THREE.RGBA_S3TC_DXT5_Format, 0x8c4f],
]);

/** Three owns storage and its binding cache. Split writes at compressed block
 * rows, including the final partial block at the two smallest mips. */
export async function writeRegionalLayer(
  renderer: THREE.WebGLRenderer,
  uploads: RegionalUploads,
  signal: AbortSignal,
  texture: THREE.CompressedTexture,
  layer: number | undefined,
  decoded: THREE.CompressedTexture,
) {
  const format: number = texture.format;
  const rgba = format === THREE.RGBAFormat;
  const internal =
    texture.colorSpace === THREE.SRGBColorSpace ? regionalSrgbFormats.get(format) : format;
  if (!rgba && !internal) throw new Error('Unsupported regional compressed texture');
  const write = regionalRowWriter(renderer, texture, layer, rgba ? undefined : internal);
  const block = rgba ? 1 : 4;
  for (const [level, mip] of decoded.mipmaps.entries()) {
    const { width, height, data } = mip;
    const target = texture.mipmaps[level]!;
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const offset = bytes.length * (layer ?? 0);
    const rows = Math.ceil(height / block);
    const pitch = bytes.length / rows;
    const step = Math.max(1, Math.floor((64 << 10) / pitch));
    for (let row = 0; row < rows; row += step) {
      const first = row * pitch;
      const part = bytes.subarray(first, first + step * pitch);
      const y = row * block;
      const count = Math.min(height - y, step * block);
      await uploads.write(signal, () => {
        if (layer !== undefined)
          new Uint8Array(
            target.data.buffer,
            target.data.byteOffset + offset + first,
            part.length,
          ).set(part);
        write(level, y, width, count, part);
      });
    }
  }
}

function regionalRowWriter(
  renderer: THREE.WebGLRenderer,
  texture: THREE.CompressedTexture,
  layer: number | undefined,
  internal: number | undefined,
) {
  return (level: number, y: number, width: number, count: number, part: Uint8Array) => {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    // A row can resume on a restored context. Three reinitializes its storage
    // from the retained mip planes before the pending rows continue in order.
    const storage = renderer.properties.get(texture) as { __webglTexture?: WebGLTexture };
    if (!storage.__webglTexture) renderer.initTexture(texture);
    const handle = storage.__webglTexture;
    if (!handle || gl.isContextLost()) throw new Error('Regional texture storage lost');
    renderer.state.bindTexture(layer === undefined ? gl.TEXTURE_2D : gl.TEXTURE_2D_ARRAY, handle);
    try {
      if (layer === undefined) {
        if (internal === undefined)
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            level,
            0,
            y,
            width,
            count,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            part,
          );
        else gl.compressedTexSubImage2D(gl.TEXTURE_2D, level, 0, y, width, count, internal, part);
      } else if (internal === undefined)
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          level,
          0,
          y,
          layer,
          width,
          count,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          part,
        );
      else
        gl.compressedTexSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          level,
          0,
          y,
          layer,
          width,
          count,
          1,
          internal,
          part,
        );
    } finally {
      renderer.state.unbindTexture();
    }
  };
}
