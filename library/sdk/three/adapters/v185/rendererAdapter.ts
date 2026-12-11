import * as THREE from 'three';
import type { ThreeRendererBridge } from '../../core/adapter';
import { createPointShadowRenderer } from './pointShadowFace';

interface HdrTargetProperties {
  readonly __webglFramebuffer?: WebGLFramebuffer;
}

function createDepthTexture(w: number, h: number): THREE.DepthTexture {
  const dt = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  dt.minFilter = THREE.NearestFilter;
  dt.magFilter = THREE.NearestFilter;
  dt.generateMipmaps = false;
  return dt;
}

function selectHdrSamples(renderer: THREE.WebGLRenderer, requested: number): number {
  if (requested === 0) return 0;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const color: Int32Array = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA16F, gl.SAMPLES);
  const depth: Int32Array = gl.getInternalformatParameter(
    gl.RENDERBUFFER,
    gl.DEPTH_COMPONENT24,
    gl.SAMPLES,
  );
  // WebGL reports supported counts in descending order.
  return (
    color.find(
      (count) =>
        count <= requested && count <= renderer.capabilities.maxSamples && depth.includes(count),
    ) ?? 0
  );
}

function createHdrTarget(w: number, h: number, samples = 0): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthTexture: createDepthTexture(w, h),
  });
}

function resolvedFramebuffer(
  r: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
): WebGLFramebuffer {
  const props = r.properties.get(target) as HdrTargetProperties;
  if (!props.__webglFramebuffer) {
    const prev = r.getRenderTarget();
    r.setRenderTarget(target);
    r.setRenderTarget(prev);
  }
  if (!props.__webglFramebuffer) throw new Error('Missing HDR resolve framebuffer');
  return props.__webglFramebuffer;
}

// Copy the resolved opaque color and depth to a single-sample draw target.
function blitTargets(
  r: THREE.WebGLRenderer,
  src: THREE.WebGLRenderTarget,
  dst: THREE.WebGLRenderTarget,
): void {
  const gl = r.getContext() as WebGL2RenderingContext;
  const srcFbo = resolvedFramebuffer(r, src);
  const dstFbo = resolvedFramebuffer(r, dst);
  const { width: w, height: h } = src;
  const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const scissorWasOn = gl.isEnabled(gl.SCISSOR_TEST);
  if (scissorWasOn) gl.disable(gl.SCISSOR_TEST);
  try {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
  } finally {
    if (scissorWasOn) gl.enable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
  }
}

/** r185 WebGL renderer bridge: ACES tone mapping, sRGB encoding, half-float and depth targets. */
export const THREE_V185_RENDERER: ThreeRendererBridge = Object.freeze({
  createPointShadowRenderer,
  halfFloatType: THREE.HalfFloatType,
  selectHdrSamples,
  createHdrTarget,
  blitTargets,
  applyFilmicToneMapping(renderer: THREE.WebGLRenderer, exposure: number): void {
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = exposure;
  },
  setColorSpace(texture: THREE.Texture, srgb: boolean): void {
    texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  },
});
