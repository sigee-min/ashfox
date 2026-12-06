import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import worldGradeVertRaw from './shaders/worldGrade.vert.glsl';
import worldGradeFragRaw from './shaders/worldGrade.frag.glsl';
import { buildGradeTuningHeader } from './shaderHeaders';
import {
  SDK_DEFAULT_GRADE_SPEC,
  SDK_DEFAULT_WATER_TUNING,
  type AshfoxWaterTuningSpec,
} from './tuning';
import type { AshfoxWorldPost } from './worldTypes';

export interface AshfoxWorldPostOptions {
  readonly software?: boolean;
  readonly fastSoftware?: boolean;
  readonly spec?: typeof SDK_DEFAULT_GRADE_SPEC;
  readonly waterTuning?: AshfoxWaterTuningSpec;
}

const WATER_COMPOSITE_LAYER = 2;

export function buildWorldGradeFragmentShader(
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): string {
  return `${buildGradeTuningHeader(waterTuning)}${worldGradeFragRaw}`;
}

function collectPostWater(scene: THREE.Scene): {
  readonly meshes: THREE.Mesh[];
  readonly mats: THREE.ShaderMaterial[];
} {
  const meshes: THREE.Mesh[] = [];
  const matSet = new Set<THREE.ShaderMaterial>();
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!obj.visible || !mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const isW =
      mesh.name.endsWith('_water') ||
      /_water_\d+$/.test(mesh.name) ||
      mats.some((m) => m?.name === 'world_water' || m?.name === 'world_water_cascade');
    if (!isW) return;
    meshes.push(mesh);
    for (const m of mats) {
      const sh = m as THREE.ShaderMaterial;
      if (sh?.isShaderMaterial && sh.uniforms?.uSceneColorMap) matSet.add(sh);
    }
  });
  return { meshes, mats: [...matSet] };
}

export function createAshfoxWorldPost(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: AshfoxWorldPostOptions,
): AshfoxWorldPost {
  const spec = options?.spec ?? SDK_DEFAULT_GRADE_SPEC;
  const software = Boolean(options?.software);
  const fastSoftware = Boolean(options?.fastSoftware);
  const gradeFrag = buildWorldGradeFragmentShader(options?.waterTuning);
  let composer: EffectComposer | null = null;
  let renderPass: RenderPass | null = null;
  let gtao: GTAOPass | null = null;
  let waterPass: RenderPass | null = null;
  let grade: ShaderPass | null = null;
  let opaqueRT: THREE.WebGLRenderTarget | null = null;
  let opaqueW = 0;
  let opaqueH = 0;
  let activeWater: THREE.Mesh[] = [];
  let disposables: { dispose?: () => void }[] = [];
  let enabled = false;
  let savedToneMapping: THREE.ToneMapping | null = null;
  let savedExposure: number | null = null;
  const size = new THREE.Vector2();

  const applyTone = (on: boolean): void => {
    if (on) {
      if (savedToneMapping === null) {
        savedToneMapping = renderer.toneMapping;
        savedExposure = renderer.toneMappingExposure;
      }
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = spec.acesExposure;
    } else if (savedToneMapping !== null) {
      renderer.toneMapping = savedToneMapping;
      renderer.toneMappingExposure = savedExposure ?? 1;
      savedToneMapping = null;
      savedExposure = null;
    }
  };

  const ensureOpaque = (w: number, h: number): THREE.WebGLRenderTarget => {
    if (opaqueRT && opaqueW === w && opaqueH === h) return opaqueRT;
    opaqueRT?.depthTexture?.dispose();
    opaqueRT?.dispose();
    const dt = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    dt.minFilter = THREE.NearestFilter;
    dt.magFilter = THREE.NearestFilter;
    dt.generateMipmaps = false;
    opaqueRT = new THREE.WebGLRenderTarget(w, h, {
      type: software ? THREE.UnsignedByteType : THREE.HalfFloatType,
      samples: 0,
      depthBuffer: true,
      depthTexture: dt,
    });
    opaqueW = w;
    opaqueH = h;
    return opaqueRT;
  };

  const captureOpaque = (camera: THREE.Camera): void => {
    const { meshes, mats } = collectPostWater(scene);
    activeWater = [];
    if (
      meshes.length === 0 ||
      mats.length === 0 ||
      renderer.capabilities?.isWebGL2 === false ||
      typeof THREE.DepthTexture !== 'function'
    ) {
      for (const m of mats) if (m.uniforms.uHasSceneDepth) m.uniforms.uHasSceneDepth.value = 0;
      return;
    }
    renderer.getSize(size);
    const pr = renderer.getPixelRatio();
    const w = Math.max(1, Math.round(size.x * pr));
    const h = Math.max(1, Math.round(size.y * pr));
    const rt = ensureOpaque(w, h);
    for (const m of meshes) {
      m.layers.enable(WATER_COMPOSITE_LAYER);
      m.visible = false;
      activeWater.push(m);
    }
    const prevT = renderer.getRenderTarget();
    const prevA = renderer.autoClear;
    try {
      renderer.setRenderTarget(rt);
      renderer.autoClear = true;
      renderer.clear(true, true, true);
      renderer.render(scene, camera);
    } finally {
      renderer.setRenderTarget(prevT);
      renderer.autoClear = prevA;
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

  const build = (camera: THREE.Camera): void => {
    renderer.getSize(size);
    const pr = renderer.getPixelRatio();
    const target = new THREE.WebGLRenderTarget(
      Math.max(1, size.x * pr),
      Math.max(1, size.y * pr),
      {
        type: software ? THREE.UnsignedByteType : THREE.HalfFloatType,
        samples: software ? 0 : 4,
      },
    );
    composer = new EffectComposer(renderer, target);
    composer.setPixelRatio(pr);
    composer.setSize(size.x, size.y);
    renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);
    disposables = [target, renderPass];
    if (!software) {
      gtao = new GTAOPass(scene, camera, Math.max(1, size.x * 0.5), Math.max(1, size.y * 0.5));
      gtao.output = GTAOPass.OUTPUT.Default;
      gtao.blendIntensity = spec.gtaoBlendIntensity;
      gtao.updateGtaoMaterial({
        radius: spec.gtaoRadius,
        distanceExponent: spec.gtaoDistanceExponent,
        thickness: spec.gtaoThickness,
        scale: spec.gtaoScale,
        samples: spec.gtaoSamples,
        distanceFallOff: spec.gtaoDistanceFalloff,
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
      composer.addPass(gtao);
      disposables.push(gtao);
    }
    waterPass = new RenderPass(scene, camera);
    waterPass.needsSwap = false;
    waterPass.render = (r, _w, readBuffer) => {
      if (activeWater.length === 0) return;
      for (const w of activeWater) {
        w.visible = true;
        w.layers.enable(WATER_COMPOSITE_LAYER);
      }
      const prevBg = scene.background;
      const prevT = r.getRenderTarget();
      const prevA = r.autoClear;
      const prevMask = waterPass!.camera.layers.mask;
      scene.background = null;
      waterPass!.camera.layers.set(WATER_COMPOSITE_LAYER);
      try {
        r.setRenderTarget(readBuffer);
        r.autoClear = false;
        r.clearDepth();
        r.render(scene, waterPass!.camera);
      } finally {
        waterPass!.camera.layers.mask = prevMask;
        scene.background = prevBg;
        r.setRenderTarget(prevT);
        r.autoClear = prevA;
      }
    };
    composer.addPass(waterPass);
    disposables.push(waterPass);
    if (!software) {
      const bloom = new UnrealBloomPass(
        new THREE.Vector2(size.x, size.y),
        spec.bloomStrength,
        spec.bloomRadius,
        spec.bloomThreshold,
      );
      composer.addPass(bloom);
      disposables.push(bloom);
    }
    grade = new ShaderPass({
      name: spec.name,
      uniforms: {
        tDiffuse: { value: null },
        uVibrance: { value: spec.vibrance },
        uContrast: { value: spec.contrast },
        uShadowTint: { value: new THREE.Color(spec.shadowTint) },
        uHighlightTint: { value: new THREE.Color(spec.highlightTint) },
        uVignette: { value: spec.vignette },
        uUnderwater: { value: 0 },
        uUnderwaterTime: { value: 0 },
      },
      vertexShader: worldGradeVertRaw,
      fragmentShader: gradeFrag,
    });
    const output = new OutputPass();
    composer.addPass(grade);
    composer.addPass(output);
    disposables.push(grade, output);
  };

  return {
    render(camera) {
      if (!enabled || !camera || fastSoftware) return false;
      applyTone(true);
      try {
        const ud = scene.userData as {
          __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void>;
          __ashfoxUnderwater?: number;
          __ashfoxUnderwaterTime?: number;
        };
        if (ud.__ashfoxBeforeRender) {
          for (const fn of ud.__ashfoxBeforeRender) fn(renderer, scene, camera);
        }
        if (!composer) build(camera);
        if (grade) {
          grade.uniforms.uUnderwater!.value = ud.__ashfoxUnderwater ?? 0;
          grade.uniforms.uUnderwaterTime!.value = ud.__ashfoxUnderwaterTime ?? 0;
        }
        captureOpaque(camera);
        renderPass!.camera = camera;
        if (gtao) gtao.camera = camera;
        if (waterPass) waterPass.camera = camera;
        composer!.render();
      } finally {
        for (const w of activeWater) w.visible = true;
        activeWater = [];
        applyTone(false);
      }
      return true;
    },
    setSize(w, h) {
      if (!composer) return;
      composer.setPixelRatio(renderer.getPixelRatio());
      composer.setSize(w, h);
      gtao?.setSize(Math.max(1, w * 0.5), Math.max(1, h * 0.5));
    },
    setEnabled(next) {
      enabled = Boolean(next);
      if (!enabled) applyTone(false);
    },
    isEnabled: () => enabled,
    dispose() {
      applyTone(false);
      composer?.dispose();
      opaqueRT?.depthTexture?.dispose();
      opaqueRT?.dispose();
      opaqueRT = null;
      for (const item of disposables) item.dispose?.();
      disposables = [];
      composer = null;
      renderPass = null;
      gtao = null;
      waterPass = null;
      grade = null;
    },
  };
}
