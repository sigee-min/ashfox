/**
 * Canonical Three.js outdoor world post-processing chain:
 * half-res GTAO ground-contact occlusion, restrained HDR bloom, linear color grading,
 * and ACES filmic tone mapping via OutputPass.
 */
import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_ATMO_TUNING;
const W = WORLD_WATER_TUNING;
const f = formatShaderFloat;
const UW_TINT = W.underwaterTint.map(f).join(', ');

export const WORLD_GRADE_VERTEX_GLSL = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`.trim();

export const WORLD_GRADE_FRAGMENT_GLSL = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uVibrance;
uniform float uContrast;
uniform vec3 uShadowTint;
uniform vec3 uHighlightTint;
uniform float uVignette;
uniform float uUnderwater;
uniform float uUnderwaterTime;
varying vec2 vUv;

void main() {
  vec4 src = texture2D(tDiffuse, vUv);
  vec3 c = max(src.rgb, 0.0);
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));

  float maxc = max(c.r, max(c.g, c.b));
  float minc = min(c.r, min(c.g, c.b));
  float sat = maxc - minc;
  c = mix(vec3(luma), c, 1.0 + uVibrance * (1.0 - clamp(sat * 1.6, 0.0, 1.0)));

  float t = smoothstep(0.02, 0.9, luma / (luma + 0.35));
  c *= mix(uShadowTint, uHighlightTint, t);

  vec3 p = c / (c + 0.18);
  p = clamp((p - 0.5) * uContrast + 0.5, 0.0, 0.9999);
  c = 0.18 * p / (1.0 - p);

  if (uUnderwater > 0.001) {
    vec3 uwTint = vec3(${UW_TINT});
    float beam = pow(max(0.0, 0.5 + 0.5 * sin(vUv.x * 16.0 + vUv.y * 4.0 + uUnderwaterTime * 0.9) * cos(vUv.x * 9.0 - uUnderwaterTime * 0.6)), 2.2);
    float rayBand = smoothstep(0.15, 0.95, vUv.y) * beam * 0.085;
    vec3 uwColor = mix(c * vec3(0.45, 0.88, 0.96), uwTint * 1.35, 0.28) + vec3(0.12, 0.38, 0.44) * rayBand;
    c = mix(c, uwColor, clamp(uUnderwater, 0.0, 1.0));
  }

  vec2 d = vUv - 0.5;
  float vig = 1.0 - uVignette * smoothstep(0.25, 0.85, dot(d, d) * 2.2);
  gl_FragColor = vec4(c * vig, src.a);
}
`.trim();

export const WORLD_GRADE_SHADER_SPEC = Object.freeze({
  name: 'AshfoxWorldGradeShader',
  vibrance: T.gradeVibrance,
  contrast: T.gradeContrast,
  shadowTint: T.gradeShadowTint,
  highlightTint: T.gradeHighlightTint,
  vignette: T.gradeVignette,
  bloomStrength: T.bloomStrength,
  bloomRadius: T.bloomRadius,
  bloomThreshold: T.bloomThreshold,
  gtaoRadius: T.gtaoRadius,
  gtaoDistanceExponent: T.gtaoDistanceExponent,
  gtaoThickness: T.gtaoThickness,
  gtaoScale: T.gtaoScale,
  gtaoSamples: T.gtaoSamples,
  gtaoDistanceFalloff: T.gtaoDistanceFalloff,
  gtaoBlendIntensity: T.gtaoBlendIntensity,
  acesExposure: T.acesExposure,
});

export const THREE_WORLD_POST_TYPES = [
  'export interface AshfoxWorldPost {',
  '  render(camera: THREE.Camera): boolean;',
  '  setSize(w: number, h: number): void;',
  '  setEnabled(next: boolean): void;',
  '  isEnabled(): boolean;',
  '  dispose(): void;',
  '}',
].join('\n');

export const THREE_WORLD_POST_HELPERS = [
  `const ASHFOX_GRADE_VERTEX = ${JSON.stringify(WORLD_GRADE_VERTEX_GLSL)};`,
  `const ASHFOX_GRADE_FRAGMENT = ${JSON.stringify(WORLD_GRADE_FRAGMENT_GLSL)};`,
  `const ASHFOX_POST_SPEC = ${JSON.stringify(WORLD_GRADE_SHADER_SPEC)};`,
  'export function createAshfoxWorldPost(renderer: THREE.WebGLRenderer, scene: THREE.Scene): AshfoxWorldPost {',
  '  let composer: EffectComposer | null = null;',
  '  let renderPass: RenderPass | null = null;',
  '  let gtao: GTAOPass | null = null;',
  '  let grade: ShaderPass | null = null;',
  '  let disposables: { dispose?: () => void }[] = [];',
  '  let enabled = false;',
  '  let savedToneMapping: THREE.ToneMapping | null = null;',
  '  let savedExposure: number | null = null;',
  '  const size = new THREE.Vector2();',
  '  const applyTone = (on: boolean): void => {',
  '    if (on) {',
  '      if (savedToneMapping === null) { savedToneMapping = renderer.toneMapping; savedExposure = renderer.toneMappingExposure; }',
  '      renderer.toneMapping = THREE.ACESFilmicToneMapping;',
  `      renderer.toneMappingExposure = ${f(T.acesExposure)};`,
  '    } else if (savedToneMapping !== null) {',
  '      renderer.toneMapping = savedToneMapping;',
  '      renderer.toneMappingExposure = savedExposure ?? 1;',
  '      savedToneMapping = null; savedExposure = null;',
  '    }',
  '  };',
  '  const build = (camera: THREE.Camera): void => {',
  '    renderer.getSize(size);',
  '    const pr = renderer.getPixelRatio();',
  '    const target = new THREE.WebGLRenderTarget(Math.max(1, size.x * pr), Math.max(1, size.y * pr), { type: THREE.HalfFloatType, samples: 4 });',
  '    composer = new EffectComposer(renderer, target);',
  '    composer.setPixelRatio(pr); composer.setSize(size.x, size.y);',
  '    renderPass = new RenderPass(scene, camera); composer.addPass(renderPass);',
  '    gtao = new GTAOPass(scene, camera, Math.max(1, size.x * 0.5), Math.max(1, size.y * 0.5));',
  '    gtao.output = GTAOPass.OUTPUT.Default;',
  '    gtao.blendIntensity = ASHFOX_POST_SPEC.gtaoBlendIntensity;',
  '    gtao.updateGtaoMaterial({ radius: ASHFOX_POST_SPEC.gtaoRadius, distanceExponent: ASHFOX_POST_SPEC.gtaoDistanceExponent, thickness: ASHFOX_POST_SPEC.gtaoThickness, scale: ASHFOX_POST_SPEC.gtaoScale, samples: ASHFOX_POST_SPEC.gtaoSamples, distanceFallOff: ASHFOX_POST_SPEC.gtaoDistanceFalloff, screenSpaceRadius: false });',
  '    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 5, rings: 2, samples: 12 });',
  '    composer.addPass(gtao);',
  '    const bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), ASHFOX_POST_SPEC.bloomStrength, ASHFOX_POST_SPEC.bloomRadius, ASHFOX_POST_SPEC.bloomThreshold);',
  '    grade = new ShaderPass({',
  '      name: ASHFOX_POST_SPEC.name,',
  '      uniforms: {',
  '        tDiffuse: { value: null },',
  '        uVibrance: { value: ASHFOX_POST_SPEC.vibrance },',
  '        uContrast: { value: ASHFOX_POST_SPEC.contrast },',
  '        uShadowTint: { value: new THREE.Color(ASHFOX_POST_SPEC.shadowTint) },',
  '        uHighlightTint: { value: new THREE.Color(ASHFOX_POST_SPEC.highlightTint) },',
  '        uVignette: { value: ASHFOX_POST_SPEC.vignette },',
  '        uUnderwater: { value: 0 },',
  '        uUnderwaterTime: { value: 0 },',
  '      },',
  '      vertexShader: ASHFOX_GRADE_VERTEX, fragmentShader: ASHFOX_GRADE_FRAGMENT,',
  '    });',
  '    const output = new OutputPass();',
  '    composer.addPass(bloom); composer.addPass(grade); composer.addPass(output);',
  '    disposables = [target, renderPass, gtao, bloom, grade, output];',
  '  };',
  '  return {',
  '    render(camera) {',
  '      if (!enabled || !camera) return false;',
  '      applyTone(true);',
  '      const hooks = (scene.userData as { __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void> }).__ashfoxBeforeRender;',
  '      if (hooks) for (const fn of hooks) fn(renderer, scene, camera);',
  '      if (!composer) build(camera);',
  '      const ud = scene.userData as { __ashfoxUnderwater?: number; __ashfoxUnderwaterTime?: number };',
  '      if (grade) { grade.uniforms.uUnderwater!.value = ud.__ashfoxUnderwater ?? 0; grade.uniforms.uUnderwaterTime!.value = ud.__ashfoxUnderwaterTime ?? 0; }',
  '      renderPass!.camera = camera; gtao!.camera = camera;',
  '      composer!.render(); return true;',
  '    },',
  '    setSize(w, h) { if (!composer) return; composer.setPixelRatio(renderer.getPixelRatio()); composer.setSize(w, h); gtao?.setSize(Math.max(1, w * 0.5), Math.max(1, h * 0.5)); },',
  '    setEnabled(next) { enabled = Boolean(next); applyTone(enabled); },',
  '    isEnabled: () => enabled,',
  '    dispose() { applyTone(false); composer?.dispose(); for (const item of disposables) item.dispose?.(); disposables = []; composer = null; renderPass = null; gtao = null; grade = null; },',
  '  };',
  '}',
].join('\n');
