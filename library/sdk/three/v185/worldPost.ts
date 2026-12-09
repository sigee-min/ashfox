import * as THREE from 'three';
import worldGradeVertRaw from './shaders/worldGrade.vert.glsl';
import worldGradeFragRaw from './shaders/worldGrade.frag.glsl';
import { buildGradeTuningHeader } from './shaderHeaders';
import {
  ASHFOX_WATER_COMPOSITE_LAYER,
  SDK_DEFAULT_GRADE_SPEC,
  SDK_DEFAULT_WATER_TUNING,
  type AshfoxWaterTuningSpec,
} from './tuning';
import type { AshfoxWorldPost } from './worldTypes';

export interface AshfoxWorldPostOptions {
  readonly spec?: typeof SDK_DEFAULT_GRADE_SPEC;
  readonly waterTuning?: AshfoxWaterTuningSpec;
}

interface ResolvedStageBloom {
  readonly bloomStrength: number;
  readonly bloomThreshold: number;
}

/** Night and golden-hour bloom floors (strength) and ceilings (threshold) per world family. */
const STAGE_BLOOM: Readonly<
  Record<'urban' | 'medieval', Readonly<Record<string, ResolvedStageBloom>>>
> = {
  urban: {
    night: { bloomStrength: 0.34, bloomThreshold: 0.82 },
    golden_hour: { bloomStrength: 0.2, bloomThreshold: 1.05 },
  },
  medieval: {
    night: { bloomStrength: 0.28, bloomThreshold: 0.9 },
    golden_hour: { bloomStrength: 0.2, bloomThreshold: 1.05 },
  },
};

/**
 * Resolves single-pass bloom threshold and strength for the active diurnal stage.
 * Daytime keeps the grade's high threshold/low strength; night and golden hour gain controlled
 * halation so lamp heads, hearths, neon signs and lit shopfronts bloom in every world family.
 */
export function resolvePostBloomForStage(
  spec: Pick<typeof SDK_DEFAULT_GRADE_SPEC, 'bloomStrength' | 'bloomThreshold'>,
  stage?: string,
  urban = false,
): ResolvedStageBloom {
  const table = STAGE_BLOOM[urban ? 'urban' : 'medieval'];
  const floor = stage && Object.hasOwn(table, stage) ? table[stage] : undefined;
  if (!floor) {
    return {
      bloomStrength: spec.bloomStrength,
      bloomThreshold: spec.bloomThreshold,
    };
  }
  return {
    bloomStrength: Math.max(spec.bloomStrength, floor.bloomStrength),
    bloomThreshold: Math.min(spec.bloomThreshold, floor.bloomThreshold),
  };
}

interface AshfoxWaterPostRegistry {
  readonly meshes: Set<THREE.Mesh>;
  readonly mats: Set<THREE.ShaderMaterial>;
}

const WATER_COMPOSITE_LAYER = ASHFOX_WATER_COMPOSITE_LAYER;

function buildWorldGradeFragmentShader(
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
): string {
  return `${buildGradeTuningHeader(waterTuning)}${worldGradeFragRaw}`;
}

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

function createPostTarget(
  w: number,
  h: number,
  withDepth: boolean,
): THREE.WebGLRenderTarget {
  const dt = withDepth ? createDepthTexture(w, h) : undefined;
  return new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    samples: 0,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: Boolean(dt),
    ...(dt ? { depthTexture: dt } : {}),
  });
}

function disposeTarget(rt: THREE.WebGLRenderTarget | null): void {
  if (!rt) return;
  rt.depthTexture?.dispose();
  rt.dispose();
}

function blitTargetBuffers(
  r: THREE.WebGLRenderer,
  srcColorRT: THREE.WebGLRenderTarget,
  dstColorRT: THREE.WebGLRenderTarget,
  srcDepthRT: THREE.WebGLRenderTarget | null,
  w: number,
  h: number,
): boolean {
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
  if (!colorSrcFbo || !colorDstFbo) return false;
  const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const scissorWasOn = typeof gl.isEnabled === 'function' && gl.isEnabled(gl.SCISSOR_TEST);
  if (scissorWasOn) gl.disable(gl.SCISSOR_TEST);
  try {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, colorSrcFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, colorDstFbo);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    if (srcDepthRT === srcColorRT && dstColorRT.depthTexture) {
      gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    }
    return true;
  } finally {
    if (scissorWasOn) gl.enable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
  }
}

function isPostObjectVisible(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
}

function hasVisibleWaterInFrustum(
  reg: AshfoxWaterPostRegistry | undefined,
  camera: THREE.Camera,
  frustum: THREE.Frustum,
  projScreenMatrix: THREE.Matrix4,
  boxScratch: THREE.Box3,
): boolean {
  if (!reg || reg.meshes.size === 0) return false;
  camera.updateMatrixWorld();
  projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  frustum.setFromProjectionMatrix(projScreenMatrix);
  for (const mesh of reg.meshes) {
    if (!isPostObjectVisible(mesh)) continue;
    mesh.updateWorldMatrix(true, false);
    if (mesh.geometry) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox) {
        boxScratch.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
      } else {
        boxScratch.setFromObject(mesh);
      }
    } else {
      boxScratch.setFromObject(mesh);
    }
    if (!boxScratch.isEmpty() && frustum.intersectsBox(boxScratch)) return true;
  }
  return false;
}

function syncWaterUniforms(
  mats: Set<THREE.ShaderMaterial>,
  camera: THREE.Camera,
  refRt: THREE.WebGLRenderTarget,
  depthTex: THREE.DepthTexture | null | undefined,
  hasDepth: boolean,
  w: number,
  h: number,
): void {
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
}

function createFullscreenTriangle(): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
  return geo;
}

function isolateWaterLayer(reg: AshfoxWaterPostRegistry | undefined): [THREE.Mesh, number][] {
  const saved: [THREE.Mesh, number][] = [];
  if (!reg) return saved;
  for (const m of reg.meshes) {
    saved.push([m, m.layers.mask]);
    m.layers.set(WATER_COMPOSITE_LAYER);
  }
  return saved;
}

function restoreWaterLayer(saved: readonly [THREE.Mesh, number][]): void {
  for (const [m, mask] of saved) m.layers.mask = mask;
}

function createUberCompositeMaterial(
  spec: typeof SDK_DEFAULT_GRADE_SPEC,
  gradeFrag: string,
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: spec.name,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      tDiffuse: { value: null },
      uTexelSize: { value: new THREE.Vector2(1 / 64, 1 / 64) },
      uBloomStrength: { value: spec.bloomStrength },
      uBloomThreshold: { value: spec.bloomThreshold },
      uVibrance: { value: spec.vibrance },
      uContrast: { value: spec.contrast },
      uShadowTint: { value: new THREE.Color(spec.shadowTint) },
      uHighlightTint: { value: new THREE.Color(spec.highlightTint) },
      uVignette: { value: spec.vignette },
      uUnderwater: { value: 0 },
      uUnderwaterTime: { value: 0 },
      uExposure: { value: spec.acesExposure },
    },
    vertexShader: worldGradeVertRaw,
    fragmentShader: gradeFrag,
  });
}

export function createAshfoxWorldPost(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: AshfoxWorldPostOptions,
): AshfoxWorldPost {
  const spec = options?.spec ?? SDK_DEFAULT_GRADE_SPEC;
  const gradeFrag = buildWorldGradeFragmentShader(options?.waterTuning);
  const triGeo = createFullscreenTriangle();
  const gradeMat = createUberCompositeMaterial(spec, gradeFrag);
  const triMesh = new THREE.Mesh(triGeo, gradeMat);
  triMesh.frustumCulled = false;
  const postScene = new THREE.Scene();
  postScene.add(triMesh);
  const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  let sceneRT: THREE.WebGLRenderTarget | null = null;
  let sceneW = 0;
  let sceneH = 0;
  let refractRT: THREE.WebGLRenderTarget | null = null;
  let refractW = 0;
  let refractH = 0;
  let enabled = false;
  let savedToneMapping: THREE.ToneMapping | null = null;
  let savedExposure: number | null = null;
  const size = new THREE.Vector2();
  const frustum = new THREE.Frustum();
  const projScreenMatrix = new THREE.Matrix4();
  const boxScratch = new THREE.Box3();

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

  const ensureSceneRT = (w: number, h: number): THREE.WebGLRenderTarget => {
    if (sceneRT && sceneW === w && sceneH === h) return sceneRT;
    disposeTarget(sceneRT);
    const hasDepth = typeof THREE.DepthTexture === 'function';
    sceneRT = createPostTarget(w, h, hasDepth);
    sceneW = w;
    sceneH = h;
    return sceneRT;
  };

  const ensureRefract = (w: number, h: number): THREE.WebGLRenderTarget => {
    if (refractRT && refractW === w && refractH === h) return refractRT;
    disposeTarget(refractRT);
    const hasDepth = typeof THREE.DepthTexture === 'function';
    refractRT = createPostTarget(w, h, hasDepth);
    refractW = w;
    refractH = h;
    return refractRT;
  };

  const renderWaterPass = (
    reg: AshfoxWaterPostRegistry,
    camera: THREE.Camera,
    target: THREE.WebGLRenderTarget,
    w: number,
    h: number,
  ): void => {
    const refRt = ensureRefract(w, h);
    const blitOk = blitTargetBuffers(renderer, target, refRt, target, w, h);
    const depthTex = refRt.depthTexture ?? target.depthTexture;
    syncWaterUniforms(reg.mats, camera, refRt, depthTex, blitOk && Boolean(depthTex), w, h);
    const prevBg = scene.background;
    scene.background = null;
    camera.layers.set(WATER_COMPOSITE_LAYER);
    try {
      renderer.setRenderTarget(target);
      renderer.autoClear = false;
      renderer.render(scene, camera);
    } finally {
      scene.background = prevBg;
    }
  };

  const renderFrame = (camera: THREE.Camera): void => {
    const ud = scene.userData as {
      __ashfoxBeforeRender?: Array<(r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) => void>;
      __ashfoxUnderwater?: number;
      __ashfoxUnderwaterTime?: number;
      __ashfoxWaterPostRegistry?: AshfoxWaterPostRegistry;
      __ashfoxStage?: string;
      __ashfoxAtmosphereProfile?: 'modern_urban';
    };
    const stageBloom = resolvePostBloomForStage(
      spec,
      ud.__ashfoxStage,
      ud.__ashfoxAtmosphereProfile === 'modern_urban',
    );
    gradeMat.uniforms.uBloomStrength!.value = stageBloom.bloomStrength;
    gradeMat.uniforms.uBloomThreshold!.value = stageBloom.bloomThreshold;
    if (ud.__ashfoxBeforeRender) {
      for (const fn of ud.__ashfoxBeforeRender) fn(renderer, scene, camera);
    }
    renderer.getSize(size);
    const pr = typeof renderer.getPixelRatio === 'function' ? renderer.getPixelRatio() : 1;
    const w = Math.max(1, Math.round(size.x * pr));
    const h = Math.max(1, Math.round(size.y * pr));
    const target = ensureSceneRT(w, h);
    const reg = ud.__ashfoxWaterPostRegistry;
    const waterVisible = hasVisibleWaterInFrustum(reg, camera, frustum, projScreenMatrix, boxScratch);
    const savedWaterMasks = isolateWaterLayer(reg);
    const prevRT = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevCamMask = camera.layers.mask;
    try {
      camera.layers.disable(WATER_COMPOSITE_LAYER);
      renderer.setRenderTarget(target);
      renderer.autoClear = true;
      renderer.render(scene, camera);
      if (waterVisible && reg) renderWaterPass(reg, camera, target, w, h);
      gradeMat.uniforms.tDiffuse!.value = target.texture;
      (gradeMat.uniforms.uTexelSize!.value as THREE.Vector2).set(1 / w, 1 / h);
      gradeMat.uniforms.uUnderwater!.value = ud.__ashfoxUnderwater ?? 0;
      gradeMat.uniforms.uUnderwaterTime!.value = ud.__ashfoxUnderwaterTime ?? 0;
      camera.layers.mask = prevCamMask;
      renderer.setRenderTarget(null);
      renderer.autoClear = true;
      renderer.render(postScene, postCam);
    } finally {
      camera.layers.mask = prevCamMask;
      renderer.setRenderTarget(prevRT);
      renderer.autoClear = prevAutoClear;
      restoreWaterLayer(savedWaterMasks);
    }
  };

  return {
    render(camera) {
      if (!enabled || !camera) return false;
      applyTone(true);
      try {
        renderFrame(camera);
      } finally {
        applyTone(false);
      }
      return true;
    },
    setSize(w, h) {
      size.set(w, h);
    },
    setEnabled(next) {
      enabled = Boolean(next);
      if (!enabled) applyTone(false);
    },
    isEnabled: () => enabled,
    dispose() {
      applyTone(false);
      disposeTarget(sceneRT);
      disposeTarget(refractRT);
      sceneRT = null;
      refractRT = null;
      sceneW = 0;
      sceneH = 0;
      refractW = 0;
      refractH = 0;
      triGeo.dispose();
      gradeMat.dispose();
    },
  };
}
