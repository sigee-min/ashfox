import type * as THREE from 'three';

// Preserve the real draw order and targets. Each fence ends a group of new pipelines,
// including nested shadow and post draws. The last one covers the tail of the frame.
export class FrameBatches {
  private readonly pending: WebGLSync[] = [];
  private completed = 0;

  private readonly gl: WebGL2RenderingContext;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly canvas: HTMLCanvasElement,
    private readonly release?: () => void,
  ) {
    this.gl = renderer.getContext() as WebGL2RenderingContext;
  }

  get count(): number {
    return this.pending.length + this.completed;
  }

  async finish() {
    for (let i = 1; i <= this.count; i++) await this.wait(i);
    return this.read();
  }

  read() {
    try {
      if (!this.ready) throw new Error('Capture frame not ready');
      return {
        mime: 'image/png' as const,
        data: this.canvas.toDataURL('image/png').split(',')[1]!,
      };
    } finally {
      this.dispose();
    }
  }

  private mark(): void {
    const fence = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) throw new Error('Cannot fence capture frame');
    this.pending.push(fence);
    this.gl.flush();
  }

  async submit(render: () => Promise<void>): Promise<this> {
    const { renderer } = this;
    const draw = renderer.renderBufferDirect;
    const seen = new Set<string>();
    renderer.renderBufferDirect = (...args) => {
      draw.apply(renderer, args);
      const [, , , m, object] = args;
      const { currentProgram } = renderer.properties.get(m) as { currentProgram?: { id: number } };
      if (!currentProgram) return;
      const target = renderer.getRenderTarget();
      const key = [
        currentProgram.id,
        m.blending,
        m.transparent,
        m.blendSrc,
        m.blendDst,
        m.blendEquation,
        m.blendSrcAlpha,
        m.blendDstAlpha,
        m.blendEquationAlpha,
        m.premultipliedAlpha,
        m.side,
        object.matrixWorld.determinant() < 0,
        m.depthTest,
        m.depthFunc,
        m.depthWrite,
        m.colorWrite,
        m.polygonOffset,
        target?.textures.map((t) => [t.type, t.format, t.internalFormat]),
        target?.samples,
        target?.depthBuffer,
        target?.stencilBuffer,
      ].join('/');
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size % 3 === 0) this.mark();
    };
    try {
      await render();
      this.mark();
      return this;
    } catch (error) {
      this.dispose();
      throw error;
    } finally {
      renderer.renderBufferDirect = draw;
    }
  }

  private get ready(): boolean {
    return this.completed > 0 && this.pending.length === 0 && !this.gl.isContextLost();
  }

  async wait(index: number): Promise<number> {
    try {
      return await this.waitNext(index);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private async waitNext(index: number): Promise<number> {
    const fence = this.pending[0];
    if (!fence || index !== this.completed + 1) throw new Error('Unexpected capture batch');
    const { gl } = this;
    for (;;) {
      const state = gl.clientWaitSync(fence, 0, 0);
      if (state === gl.WAIT_FAILED || gl.isContextLost()) throw new Error('Capture batch failed');
      if (state !== gl.TIMEOUT_EXPIRED) break;
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
    gl.deleteSync(fence);
    this.pending.shift();
    return ++this.completed;
  }

  dispose(): void {
    for (const fence of this.pending) this.gl.deleteSync(fence);
    this.pending.length = 0;
    this.release?.();
  }
}
