import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import {
  WORLD_GRADE_FRAGMENT_GLSL,
  WORLD_GRADE_SHADER_SPEC,
  WORLD_GRADE_VERTEX_GLSL,
} from '@ashfox/engine-core/exports/worldSdk';
import { isSoftwareWebGl } from './webglSoftware';

interface WorldPostChain {
  render(camera: THREE.Camera): boolean;
  setSize(w: number, h: number): void;
  setEnabled(next: boolean): void;
  isEnabled(): boolean;
  dispose(): void;
}

interface PostState {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly fastSoftware: boolean;
  readonly size: THREE.Vector2;
  composer: EffectComposer | null;
  renderPass: RenderPass | null;
  gtao: GTAOPass | null;
  grade: ShaderPass | null;
  disposables: { dispose?: () => void }[];
  enabled: boolean;
  savedTone: THREE.ToneMapping | null;
  savedExposure: number | null;
}

const createGradePass = (): ShaderPass =>
  new ShaderPass({
    name: WORLD_GRADE_SHADER_SPEC.name,
    uniforms: {
      tDiffuse: { value: null },
      uVibrance: { value: WORLD_GRADE_SHADER_SPEC.vibrance },
      uContrast: { value: WORLD_GRADE_SHADER_SPEC.contrast },
      uShadowTint: { value: new THREE.Color(WORLD_GRADE_SHADER_SPEC.shadowTint) },
      uHighlightTint: { value: new THREE.Color(WORLD_GRADE_SHADER_SPEC.highlightTint) },
      uVignette: { value: WORLD_GRADE_SHADER_SPEC.vignette },
      uUnderwater: { value: 0 },
      uUnderwaterTime: { value: 0 },
    },
    vertexShader: WORLD_GRADE_VERTEX_GLSL,
    fragmentShader: WORLD_GRADE_FRAGMENT_GLSL,
  });

const createGtaoPass = (
  scene: THREE.Scene,
  camera: THREE.Camera,
  w: number,
  h: number,
): GTAOPass => {
  const gtao = new GTAOPass(scene, camera, Math.max(1, w * 0.5), Math.max(1, h * 0.5));
  gtao.output = GTAOPass.OUTPUT.Default;
  gtao.blendIntensity = WORLD_GRADE_SHADER_SPEC.gtaoBlendIntensity;
  gtao.updateGtaoMaterial({
    radius: WORLD_GRADE_SHADER_SPEC.gtaoRadius,
    distanceExponent: WORLD_GRADE_SHADER_SPEC.gtaoDistanceExponent,
    thickness: WORLD_GRADE_SHADER_SPEC.gtaoThickness,
    scale: WORLD_GRADE_SHADER_SPEC.gtaoScale,
    samples: WORLD_GRADE_SHADER_SPEC.gtaoSamples,
    distanceFallOff: WORLD_GRADE_SHADER_SPEC.gtaoDistanceFalloff,
    screenSpaceRadius: false,
  });
  gtao.updatePdMaterial({
    lumaPhi: 10,
    depthPhi: 2,
    normalPhi: 3,
    radius: 5,
    rings: 2,
    samples: 12,
  });
  return gtao;
};

const applyPostTone = (st: PostState, on: boolean): void => {
  if (on) {
    if (st.savedTone === null) {
      st.savedTone = st.renderer.toneMapping;
      st.savedExposure = st.renderer.toneMappingExposure;
    }
    st.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    st.renderer.toneMappingExposure = WORLD_GRADE_SHADER_SPEC.acesExposure;
    return;
  }
  if (st.savedTone === null) return;
  st.renderer.toneMapping = st.savedTone;
  st.renderer.toneMappingExposure = st.savedExposure ?? 1;
  st.savedTone = null;
  st.savedExposure = null;
};

const buildPostComposer = (st: PostState, camera: THREE.Camera): void => {
  st.renderer.getSize(st.size);
  const pr = st.renderer.getPixelRatio();
  const software = isSoftwareWebGl(st.renderer);
  const target = new THREE.WebGLRenderTarget(
    Math.max(1, st.size.x * pr),
    Math.max(1, st.size.y * pr),
    {
      type: software ? THREE.UnsignedByteType : THREE.HalfFloatType,
      samples: software ? 0 : 4,
    },
  );
  st.composer = new EffectComposer(st.renderer, target);
  st.composer.setPixelRatio(pr);
  st.composer.setSize(st.size.x, st.size.y);
  st.renderPass = new RenderPass(st.scene, camera);
  st.composer.addPass(st.renderPass);
  st.disposables = [target, st.renderPass];
  if (!software) {
    st.gtao = createGtaoPass(st.scene, camera, st.size.x, st.size.y);
    const bloom = new UnrealBloomPass(
      new THREE.Vector2(st.size.x, st.size.y),
      WORLD_GRADE_SHADER_SPEC.bloomStrength,
      WORLD_GRADE_SHADER_SPEC.bloomRadius,
      WORLD_GRADE_SHADER_SPEC.bloomThreshold,
    );
    st.composer.addPass(st.gtao);
    st.composer.addPass(bloom);
    st.disposables.push(st.gtao, bloom);
  }
  const grade = createGradePass();
  const output = new OutputPass();
  st.grade = grade;
  st.composer.addPass(grade);
  st.composer.addPass(output);
  st.disposables.push(grade, output);
};

const runPostBeforeRender = (st: PostState, camera: THREE.Camera): void => {
  const ud = st.scene.userData as {
    __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void>;
    __ashfoxUnderwater?: number;
    __ashfoxUnderwaterTime?: number;
  };
  if (ud.__ashfoxBeforeRender) {
    for (const fn of ud.__ashfoxBeforeRender) fn(st.renderer, st.scene, camera);
  }
  if (!st.composer) buildPostComposer(st, camera);
  if (st.grade) {
    st.grade.uniforms.uUnderwater!.value = ud.__ashfoxUnderwater ?? 0;
    st.grade.uniforms.uUnderwaterTime!.value = ud.__ashfoxUnderwaterTime ?? 0;
  }
};

/**
 * Mounts the canonical `@ashfox/engine-core` Three.js outdoor post chain:
 * half-res GTAO, restrained HDR bloom, linear color grading, and ACES tone mapping.
 */
export const createWorldPost = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: { readonly fastSoftware?: boolean },
): WorldPostChain => {
  const st: PostState = {
    renderer,
    scene,
    fastSoftware: Boolean(options?.fastSoftware && isSoftwareWebGl(renderer)),
    size: new THREE.Vector2(),
    composer: null,
    renderPass: null,
    gtao: null,
    grade: null,
    disposables: [],
    enabled: false,
    savedTone: null,
    savedExposure: null,
  };
  return {
    render(camera) {
      if (!st.enabled || !camera || st.fastSoftware) return false;
      applyPostTone(st, true);
      try {
        runPostBeforeRender(st, camera);
        st.renderPass!.camera = camera;
        if (st.gtao) st.gtao.camera = camera;
        st.composer!.render();
      } finally {
        applyPostTone(st, false);
      }
      return true;
    },
    setSize(w, h) {
      if (!st.composer) return;
      st.composer.setPixelRatio(st.renderer.getPixelRatio());
      st.composer.setSize(w, h);
      st.gtao?.setSize(Math.max(1, w * 0.5), Math.max(1, h * 0.5));
    },
    setEnabled(next) {
      st.enabled = Boolean(next);
      if (!st.enabled) applyPostTone(st, false);
    },
    isEnabled: () => st.enabled,
    dispose() {
      applyPostTone(st, false);
      st.composer?.dispose();
      for (const item of st.disposables) item.dispose?.();
      st.disposables = [];
      st.composer = null;
      st.renderPass = null;
      st.gtao = null;
      st.grade = null;
    },
  };
};
