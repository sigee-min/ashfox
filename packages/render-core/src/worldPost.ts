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

const WATER_COMPOSITE_LAYER = 2;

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
  waterPass: RenderPass | null;
  grade: ShaderPass | null;
  opaqueRT: THREE.WebGLRenderTarget | null;
  opaqueW: number;
  opaqueH: number;
  activeWater: THREE.Mesh[];
  disposables: { dispose?: () => void }[];
  enabled: boolean;
  savedTone: THREE.ToneMapping | null;
  savedExposure: number | null;
}

const isPostWaterMesh = (obj: THREE.Object3D): obj is THREE.Mesh => {
  const mesh = obj as THREE.Mesh;
  if (!mesh.isMesh) return false;
  if (mesh.name.endsWith('_water') || /_water_\d+$/.test(mesh.name)) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m?.name === 'world_water' || m?.name === 'world_water_cascade');
};

const collectPostWater = (
  scene: THREE.Scene,
): { readonly meshes: THREE.Mesh[]; readonly mats: THREE.ShaderMaterial[] } => {
  const meshes: THREE.Mesh[] = [];
  const matSet = new Set<THREE.ShaderMaterial>();
  scene.traverse((obj) => {
    if (!obj.visible || !isPostWaterMesh(obj)) return;
    meshes.push(obj);
    const list = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of list) {
      const sh = m as THREE.ShaderMaterial;
      if (sh?.isShaderMaterial && sh.uniforms?.uSceneColorMap) matSet.add(sh);
    }
  });
  return { meshes, mats: [...matSet] };
};

const ensureOpaqueTarget = (st: PostState, w: number, h: number): THREE.WebGLRenderTarget => {
  if (st.opaqueRT && st.opaqueW === w && st.opaqueH === h) return st.opaqueRT;
  st.opaqueRT?.depthTexture?.dispose();
  st.opaqueRT?.dispose();
  const depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  depthTexture.minFilter = THREE.NearestFilter;
  depthTexture.magFilter = THREE.NearestFilter;
  depthTexture.generateMipmaps = false;
  st.opaqueRT = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples: 0,
    depthBuffer: true,
    depthTexture,
  });
  st.opaqueW = w;
  st.opaqueH = h;
  return st.opaqueRT;
};

const setWaterDepthFlag = (mats: readonly THREE.ShaderMaterial[], flag: number): void => {
  for (const m of mats) {
    if (m.uniforms.uHasSceneDepth) m.uniforms.uHasSceneDepth.value = flag;
  }
};

const captureOpaqueScene = (
  st: PostState,
  camera: THREE.Camera,
  meshes: readonly THREE.Mesh[],
  mats: readonly THREE.ShaderMaterial[],
): void => {
  st.activeWater = [];
  if (
    meshes.length === 0 ||
    mats.length === 0 ||
    isSoftwareWebGl(st.renderer) ||
    st.renderer.capabilities?.isWebGL2 === false ||
    typeof THREE.DepthTexture !== 'function'
  ) {
    setWaterDepthFlag(mats, 0);
    return;
  }
  st.renderer.getSize(st.size);
  const pr = st.renderer.getPixelRatio();
  const w = Math.max(1, Math.round(st.size.x * pr));
  const h = Math.max(1, Math.round(st.size.y * pr));
  const rt = ensureOpaqueTarget(st, w, h);
  for (const m of meshes) {
    m.layers.enable(WATER_COMPOSITE_LAYER);
    m.visible = false;
    st.activeWater.push(m);
  }
  const prevTarget = st.renderer.getRenderTarget();
  const prevAuto = st.renderer.autoClear;
  try {
    st.renderer.setRenderTarget(rt);
    st.renderer.autoClear = true;
    st.renderer.clear(true, true, true);
    st.renderer.render(st.scene, camera);
  } finally {
    st.renderer.setRenderTarget(prevTarget);
    st.renderer.autoClear = prevAuto;
  }
  const persp = camera as THREE.PerspectiveCamera;
  const near = typeof persp.near === 'number' ? persp.near : 0.25;
  const far = typeof persp.far === 'number' ? persp.far : 1000;
  for (const m of mats) {
    m.uniforms.uSceneColorMap!.value = rt.texture;
    m.uniforms.uSceneDepthMap!.value = rt.depthTexture;
    m.uniforms.uHasSceneDepth!.value = 1;
    m.uniforms.uCameraNear!.value = near;
    m.uniforms.uCameraFar!.value = far;
    (m.uniforms.uResolution!.value as THREE.Vector2).set(w, h);
  }
};

const createWaterCompositePass = (st: PostState, camera: THREE.Camera): RenderPass => {
  const pass = new RenderPass(st.scene, camera);
  pass.needsSwap = false;
  pass.render = (renderer, _writeBuffer, readBuffer) => {
    if (st.activeWater.length === 0) return;
    for (const w of st.activeWater) {
      w.visible = true;
      w.layers.enable(WATER_COMPOSITE_LAYER);
    }
    const prevBg = st.scene.background;
    const prevTarget = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    const prevMask = pass.camera.layers.mask;
    st.scene.background = null;
    pass.camera.layers.set(WATER_COMPOSITE_LAYER);
    try {
      renderer.setRenderTarget(readBuffer);
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(st.scene, pass.camera);
    } finally {
      pass.camera.layers.mask = prevMask;
      st.scene.background = prevBg;
      renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAuto;
    }
  };
  return pass;
};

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
    st.waterPass = createWaterCompositePass(st, camera);
    const bloom = new UnrealBloomPass(
      new THREE.Vector2(st.size.x, st.size.y),
      WORLD_GRADE_SHADER_SPEC.bloomStrength,
      WORLD_GRADE_SHADER_SPEC.bloomRadius,
      WORLD_GRADE_SHADER_SPEC.bloomThreshold,
    );
    st.composer.addPass(st.gtao);
    st.composer.addPass(st.waterPass);
    st.composer.addPass(bloom);
    st.disposables.push(st.gtao, st.waterPass, bloom);
  } else {
    st.waterPass = createWaterCompositePass(st, camera);
    st.composer.addPass(st.waterPass);
    st.disposables.push(st.waterPass);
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

const renderWorldPostFrame = (st: PostState, camera: THREE.Camera | null | undefined): boolean => {
  if (!st.enabled || !camera || st.fastSoftware) return false;
  applyPostTone(st, true);
  try {
    runPostBeforeRender(st, camera);
    const water = collectPostWater(st.scene);
    captureOpaqueScene(st, camera, water.meshes, water.mats);
    st.renderPass!.camera = camera;
    if (st.gtao) st.gtao.camera = camera;
    if (st.waterPass) st.waterPass.camera = camera;
    st.composer!.render();
  } finally {
    for (const w of st.activeWater) w.visible = true;
    st.activeWater = [];
    applyPostTone(st, false);
  }
  return true;
};

const disposeWorldPostState = (st: PostState): void => {
  applyPostTone(st, false);
  st.composer?.dispose();
  st.opaqueRT?.depthTexture?.dispose();
  st.opaqueRT?.dispose();
  st.opaqueRT = null;
  for (const item of st.disposables) item.dispose?.();
  st.disposables = [];
  st.composer = null;
  st.renderPass = null;
  st.gtao = null;
  st.waterPass = null;
  st.grade = null;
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
    waterPass: null,
    grade: null,
    opaqueRT: null,
    opaqueW: 0,
    opaqueH: 0,
    activeWater: [],
    disposables: [],
    enabled: false,
    savedTone: null,
    savedExposure: null,
  };
  return {
    render: (camera) => renderWorldPostFrame(st, camera),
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
    dispose: () => disposeWorldPostState(st),
  };
};
