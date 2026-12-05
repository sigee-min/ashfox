import type * as THREE from 'three';

const softwareCache = new WeakMap<THREE.WebGLRenderer, boolean>();
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software/i;

/** Lightweight gradient sky shader replacing volumetric FBM clouds on software WebGL previews. */
export const FAST_WORLD_SKY_FRAGMENT_GLSL = [
  'varying vec3 vDir; uniform vec3 uZenith, uHorizon, uHaze, uGround, uSunDir, uSunColor;',
  'void main() { vec3 d = normalize(vDir);',
  'vec3 c = d.y >= 0.0 ? mix(uHorizon, uZenith, pow(clamp(d.y, 0.0, 1.0), 0.55)) : mix(uHaze, uGround, clamp(-d.y * 3.0, 0.0, 1.0));',
  'gl_FragColor = vec4(c + uSunColor * pow(max(dot(d, normalize(uSunDir)), 0.0), 64.0) * 0.6, 1.0); }',
].join('\n');

/**
 * Detects CPU/software WebGL rasterizers (such as SwiftShader or llvmpipe) so heavy
 * multi-pass post/POM effects can gracefully scale down without degrading hardware GPUs.
 */
export const isSoftwareWebGl = (renderer: THREE.WebGLRenderer | null | undefined): boolean => {
  if (!renderer || typeof renderer.getContext !== 'function') return false;
  const cached = softwareCache.get(renderer);
  if (cached !== undefined) return cached;
  let software = false;
  try {
    const gl = renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const unmasked = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : '';
    const glRenderer = String(gl.getParameter(gl.RENDERER) ?? '');
    software = SOFTWARE_RENDERER_RE.test(unmasked) || SOFTWARE_RENDERER_RE.test(glRenderer);
  } catch {
    software = false;
  }
  softwareCache.set(renderer, software);
  return software;
};
