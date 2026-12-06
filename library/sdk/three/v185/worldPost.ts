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
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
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

export interface AshfoxWaterPostRegistry {
  readonly meshes: Set<THREE.Mesh>;
  readonly mats: Set<THREE.ShaderMaterial>;
}

const WATER_COMPOSITE_LAYER = ASHFOX_WATER_COMPOSITE_LAYER;

export function buildWorldGradeFragmentShader(
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): string {
  return `${buildGradeTuningHeader(waterTuning)}${worldGradeFragRaw}`;
}

interface RendererFboProps {
  readonly get?: (target: object) => { __webglFramebuffer?: WebGLFramebuffer } | undefined;
}

function blitTargetBuffers(
  r: THREE.WebGLRenderer,
  srcColorRT: THREE.WebGLRenderTarget,
  dstColorRT: THREE.WebGLRenderTarget,
  srcDepthRT: THREE.WebGLRenderTarget | null,
  w: number,
  h: number,
): boolean {
  if (r.capabilities?.isWebGL2 === false) return false;
  const gl =
    typeof r.getContext === 'function' ? (r.getContext() as WebGL2RenderingContext | null) : null;
  const props = (r as unknown as { readonly properties?: RendererFboProps }).properties;
  if (!gl || typeof gl.blitFramebuffer !== 'function' || !props?.get) return false;
  if (!props.get(dstColorRT)?.__webglFramebuffer) {
    const prevT = r.getRenderTarget();
    r.setRenderTarget(dstColorRT);
    r.setRenderTarget(prevT);
  }
  const colorSrcFbo = props.get(srcColorRT)?.__webglFramebuffer;
  const colorDstFbo = props.get(dstColorRT)?.__webglFramebuffer;
  const depthSrcFbo = srcDepthRT ? props.get(srcDepthRT)?.__webglFramebuffer : undefined;
  if (!colorSrcFbo || !colorDstFbo) return false;
  const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const scissorWasOn =
    typeof gl.isEnabled === 'function' ? gl.isEnabled(gl.SCISSOR_TEST) : false;
  if (scissorWasOn) gl.disable(gl.SCISSOR_TEST);
  try {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, colorSrcFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, colorDstFbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    if (srcDepthRT && srcDepthRT !== srcColorRT && depthSrcFbo) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, depthSrcFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, colorSrcFbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    } else if (srcDepthRT === srcColorRT && dstColorRT.depthTexture) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, colorSrcFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, colorDstFbo);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    }
    return true;
  } finally {
    if (scissorWasOn) gl.enable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
  }
}

function runComposerWithWaterLayer(
  scene: THREE.Scene,
  composer: EffectComposer,
): void {
  const reg = (scene.userData as { __ashfoxWaterPostRegistry?: AshfoxWaterPostRegistry })
    .__ashfoxWaterPostRegistry;
  if (!reg || reg.meshes.size === 0) {
    composer.render();
    return;
  }
  const saved: [THREE.Mesh, number][] = [];
  for (const m of reg.meshes) {
    saved.push([m, m.layers.mask]);
    m.layers.set(WATER_COMPOSITE_LAYER);
  }
  try {
    composer.render();
  } finally {
    for (const [m, mask] of saved) m.layers.mask = mask;
  }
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
  let opaqueDepthRT: THREE.WebGLRenderTarget | null = null;
  let refractRT: THREE.WebGLRenderTarget | null = null;
  let refractW = 0;
  let refractH = 0;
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

  const ensureRefract = (w: number, h: number): THREE.WebGLRenderTarget => {
    if (refractRT && refractW === w && refractH === h) return refractRT;
    refractRT?.depthTexture?.dispose();
    refractRT?.dispose();
    let dt: THREE.DepthTexture | undefined;
    if (software && renderer.capabilities?.isWebGL2 !== false && typeof THREE.DepthTexture === 'function') {
      dt = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
      dt.minFilter = THREE.NearestFilter;
      dt.magFilter = THREE.NearestFilter;
      dt.generateMipmaps = false;
    }
    refractRT = new THREE.WebGLRenderTarget(w, h, {
      type: software ? THREE.UnsignedByteType : THREE.HalfFloatType,
      samples: 0,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: Boolean(dt),
      ...(dt ? { depthTexture: dt } : {}),
    });
    refractW = w;
    refractH = h;
    return refractRT;
  };

  const syncWaterUniforms = (
    mats: Set<THREE.ShaderMaterial>,
    camera: THREE.Camera,
    refRt: THREE.WebGLRenderTarget,
    depthTex: THREE.DepthTexture | null | undefined,
    hasDepth: boolean,
    w: number,
    h: number,
  ): void => {
    const persp = camera as THREE.PerspectiveCamera;
    const near = typeof persp.near === 'number' ? persp.near : 0.25;
    const far = typeof persp.far === 'number' ? persp.far : 1000;
    for (const m of mats) {
      if (!m.uniforms?.uSceneColorMap) continue;
      m.uniforms.uSceneColorMap.value = hasDepth ? refRt.texture : null;
      if (m.uniforms.uSceneDepthMap) m.uniforms.uSceneDepthMap.value = hasDepth ? (depthTex ?? null) : null;
      if (m.uniforms.uHasSceneDepth) m.uniforms.uHasSceneDepth.value = hasDepth ? 1 : 0;
      if (m.uniforms.uCameraNear) m.uniforms.uCameraNear.value = near;
      if (m.uniforms.uCameraFar) m.uniforms.uCameraFar.value = far;
      if (m.uniforms.uResolution?.value) (m.uniforms.uResolution.value as THREE.Vector2).set(w, h);
    }
  };

  const build = (camera: THREE.Camera): void => {
    renderer.getSize(size);
    const pr = renderer.getPixelRatio();
    const w = Math.max(1, Math.round(size.x * pr));
    const h = Math.max(1, Math.round(size.y * pr));
    const isWebGL2 = renderer.capabilities?.isWebGL2 !== false;
    let dt: THREE.DepthTexture | undefined;
    if (isWebGL2 && typeof THREE.DepthTexture === 'function') {
      dt = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
      dt.minFilter = THREE.NearestFilter;
      dt.magFilter = THREE.NearestFilter;
      dt.generateMipmaps = false;
    }
    const target = new THREE.WebGLRenderTarget(w, h, {
      type: software ? THREE.UnsignedByteType : THREE.HalfFloatType,
      samples: 0,
      ...(dt ? { depthBuffer: true, depthTexture: dt } : {}),
    });
    composer = new EffectComposer(renderer, target);
    composer.setPixelRatio(pr);
    composer.setSize(size.x, size.y);
    renderPass = new RenderPass(scene, camera);
    const baseSceneRender = renderPass.render.bind(renderPass);
    renderPass.render = (r, wb, rb, delta, mask) => {
      opaqueDepthRT = rb;
      const prevMask = renderPass!.camera.layers.mask;
      renderPass!.camera.layers.disable(WATER_COMPOSITE_LAYER);
      try {
        baseSceneRender(r, wb, rb, delta, mask);
      } finally {
        renderPass!.camera.layers.mask = prevMask;
      }
    };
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
      const baseGtaoRender = gtao.render.bind(gtao);
      gtao.render = (r, wb, rb, delta, mask) => {
        const prevMask = gtao!.camera.layers.mask;
        gtao!.camera.layers.disable(ASHFOX_REFL_DETAIL_LAYER);
        gtao!.camera.layers.disable(WATER_COMPOSITE_LAYER);
        try {
          baseGtaoRender(r, wb, rb, delta, mask);
        } finally {
          gtao!.camera.layers.mask = prevMask;
        }
      };
      composer.addPass(gtao);
      disposables.push(gtao);
    }
    waterPass = new RenderPass(scene, camera);
    waterPass.needsSwap = false;
    waterPass.render = (r, _w, readBuffer) => {
      const reg = (scene.userData as { __ashfoxWaterPostRegistry?: AshfoxWaterPostRegistry })
        .__ashfoxWaterPostRegistry;
      if (!reg || reg.meshes.size === 0) return;
      const rw = readBuffer?.width > 0 ? readBuffer.width : Math.max(1, Math.round(size.x * r.getPixelRatio()));
      const rh = readBuffer?.height > 0 ? readBuffer.height : Math.max(1, Math.round(size.y * r.getPixelRatio()));
      const refRt = ensureRefract(rw, rh);
      const depthRT = opaqueDepthRT;
      const blitOk = blitTargetBuffers(r, readBuffer, refRt, depthRT, rw, rh);
      const depthTex =
        depthRT && depthRT !== readBuffer ? depthRT.depthTexture : refRt.depthTexture;
      syncWaterUniforms(
        reg.mats,
        waterPass!.camera,
        refRt,
        depthTex,
        blitOk && Boolean(depthTex),
        rw,
        rh,
      );
      const prevBg = scene.background;
      const prevT = r.getRenderTarget();
      const prevA = r.autoClear;
      const prevMask = waterPass!.camera.layers.mask;
      scene.background = null;
      waterPass!.camera.layers.set(WATER_COMPOSITE_LAYER);
      try {
        r.setRenderTarget(readBuffer);
        r.autoClear = false;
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
        new THREE.Vector2(Math.max(1, Math.floor(size.x * 0.5)), Math.max(1, Math.floor(size.y * 0.5))),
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
        renderPass!.camera = camera;
        if (gtao) gtao.camera = camera;
        if (waterPass) waterPass.camera = camera;
        runComposerWithWaterLayer(scene, composer!);
      } finally {
        applyTone(false);
      }
      return true;
    },
    setSize(w, h) {
      size.set(w, h);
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
      composer?.renderTarget1?.depthTexture?.dispose();
      composer?.renderTarget2?.depthTexture?.dispose();
      composer?.dispose();
      refractRT?.depthTexture?.dispose();
      refractRT?.dispose();
      refractRT = null;
      opaqueDepthRT = null;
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
