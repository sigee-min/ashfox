import * as THREE from 'three';
import type { ThreeRendererBridge } from '../../core/adapter';
import { createPointShadowRenderer } from './pointShadowFace';

interface RendererFboProps {
  readonly get?: (target: object) => { __webglFramebuffer?: WebGLFramebuffer } | undefined;
}

function createDepthTexture(w: number, h: number): THREE.DepthTexture {
  const dt = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  dt.minFilter = THREE.NearestFilter;
  dt.magFilter = THREE.NearestFilter;
  dt.generateMipmaps = false;
  return dt;
}

function createHdrTarget(
  w: number,
  h: number,
  withDepth: boolean,
  samples = 0,
): THREE.WebGLRenderTarget {
  const dt = withDepth ? createDepthTexture(w, h) : undefined;
  return new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: withDepth,
    ...(dt ? { depthTexture: dt } : {}),
  });
}

function ensureFramebuffer(
  r: THREE.WebGLRenderer,
  props: Required<RendererFboProps>,
  target: THREE.WebGLRenderTarget,
): void {
  if (props.get(target)?.__webglFramebuffer) return;
  const prev = r.getRenderTarget();
  r.setRenderTarget(target);
  r.setRenderTarget(prev);
}

// WebGL2 blit of colour (plus depth when `dst` samples it); false when the context cannot.
function blitTargets(
  r: THREE.WebGLRenderer,
  src: THREE.WebGLRenderTarget,
  dst: THREE.WebGLRenderTarget,
  w: number,
  h: number,
): boolean {
  const gl =
    typeof r.getContext === 'function' ? (r.getContext() as WebGL2RenderingContext | null) : null;
  const props = (r as unknown as { readonly properties?: RendererFboProps }).properties;
  if (!gl || typeof gl.blitFramebuffer !== 'function' || !props?.get) return false;
  ensureFramebuffer(r, props as Required<RendererFboProps>, dst);
  const srcFbo = props.get(src)?.__webglFramebuffer;
  const dstFbo = props.get(dst)?.__webglFramebuffer;
  if (!srcFbo || !dstFbo) return false;
  const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const scissorWasOn = typeof gl.isEnabled === 'function' && gl.isEnabled(gl.SCISSOR_TEST);
  if (scissorWasOn) gl.disable(gl.SCISSOR_TEST);
  try {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    if (dst.depthTexture)
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    return true;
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
  supportsDepthTexture: typeof THREE.DepthTexture === 'function',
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
