import * as THREE from 'three';
import { resolveTargetFramebuffer, withRenderPassState } from '../depthSurface/index';

const isContextLostOf = (renderer: THREE.WebGLRenderer): boolean => {
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  return Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
};

const eventCanvasOf = (renderer: THREE.WebGLRenderer): EventTarget | null => {
  const dom = (renderer as { domElement?: unknown }).domElement;
  return dom && typeof (dom as EventTarget).addEventListener === 'function'
    ? (dom as EventTarget)
    : null;
};

class SunDepthTarget {
  readonly target: THREE.WebGLRenderTarget;
  readonly framebuffer: WebGLFramebuffer | null;

  constructor(
    readonly renderer: THREE.WebGLRenderer,
    width: number,
    height: number,
    name: 'ashfoxSunDepthAtlas' | 'ashfoxShaftSceneDepthCopy',
  ) {
    const depthTex = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
    depthTex.name = name;
    depthTex.format = THREE.DepthFormat;
    depthTex.compareFunction = null;
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    this.target = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
      depthTexture: depthTex,
    });
    const gl = renderer.getContext() as WebGL2RenderingContext;
    this.framebuffer = withRenderPassState(renderer, () => {
      renderer.setRenderTarget(this.target);
      const framebuffer = resolveTargetFramebuffer(renderer, this.target, 0, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
      if (name === 'ashfoxSunDepthAtlas') gl.clearBufferfv(gl.DEPTH, 0, [1.0]);
      return framebuffer;
    });
  }

  matches(renderer: THREE.WebGLRenderer, width: number, height: number): boolean {
    return (
      this.renderer === renderer && this.target.width === width && this.target.height === height
    );
  }

  dispose(): void {
    this.target.depthTexture?.dispose();
    this.target.dispose();
  }
}

export { SunDepthTarget, eventCanvasOf, isContextLostOf };
