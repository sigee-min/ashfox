/**
 * Zero-alloc-per-frame pre-water linear color + depth snapshot pool and SSR handoff binder
 * for Three.js WebGL2 (Look P2-C), owning all per-instance POM scratch and depth proxies.
 */
import * as THREE from 'three';
import { threeAdapter } from '../adapter';
import { bindWaterMedium, createWaterMedium, sceneWaterMedium } from '../worldUnderwater';
import {
  createPomPassState,
  releaseDepthProxies,
  renderDecoupledNearScene,
  restorePomState,
  selectScenePomDepthVariants,
} from './pomVariantPass';

export interface WaterSnapshotStats {
  readonly width: number;
  readonly height: number;
  readonly allocations: number;
  readonly captures: number;
  readonly estimatedBytes: number;
  readonly disposed: boolean;
}

export interface WaterSsrHandoff {
  readonly texture: THREE.Texture | null;
  readonly weight?: number;
}

type ActiveRenderTarget = ReturnType<THREE.WebGLRenderer['getRenderTarget']>;

interface RenderPassState {
  target: ActiveRenderTarget;
  face: number;
  mip: number;
  readFbo: WebGLFramebuffer | null;
  drawFbo: WebGLFramebuffer | null;
  scissorTest: boolean;
  readonly scissorPx: THREE.Vector4;
  readonly viewportPx: THREE.Vector4;
  readonly currentViewport: THREE.Vector4;
  readonly logicalViewport: THREE.Vector4;
  readonly logicalScissor: THREE.Vector4;
  logicalScissorTest: boolean;
  autoClear: boolean;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  background: THREE.Scene['background'] | null;
  hasScene: boolean;
}

type PassStateBoundary = THREE.WebGLState;
type RawBindFramebuffer = (target: number, framebuffer: WebGLFramebuffer | null) => boolean | void;

interface PassStateTracker {
  readonly stack: RenderPassState[];
  depth: number;
  gen: number;
  canvas: EventTarget | null;
  wrappedState: PassStateBoundary | null;
  readFbo: WebGLFramebuffer | null;
  drawFbo: WebGLFramebuffer | null;
  readKnown: boolean;
  drawKnown: boolean;
  scissorTest: boolean;
  readonly scissorPx: THREE.Vector4;
  readonly viewportPx: THREE.Vector4;
  readonly tmpVec4: THREE.Vector4;
  seedPending: boolean;
  readonly onLost: () => void;
  readonly onRestored: () => void;
}

interface TargetFboProps {
  __webglFramebuffer?: unknown;
  __webglMultisampledFramebuffer?: WebGLFramebuffer | null;
  __useDefaultFramebuffer?: boolean;
}

const PASS_TRACKERS = new WeakMap<THREE.WebGLRenderer, PassStateTracker>();
const WRAPPED_STATES = new WeakSet<object>();

function createEmptyPassState(): RenderPassState {
  return {
    target: null,
    face: 0,
    mip: 0,
    readFbo: null,
    drawFbo: null,
    scissorTest: false,
    scissorPx: new THREE.Vector4(),
    viewportPx: new THREE.Vector4(),
    currentViewport: new THREE.Vector4(),
    logicalViewport: new THREE.Vector4(),
    logicalScissor: new THREE.Vector4(),
    logicalScissorTest: false,
    autoClear: true,
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    background: null,
    hasScene: false,
  };
}

function matchesScaledRect(
  actual: THREE.Vector4,
  logical: THREE.Vector4,
  dpr: number,
  mode: 'round' | 'floor',
): boolean {
  const fn = mode === 'round' ? Math.round : Math.floor;
  return (
    actual.x === fn(logical.x * dpr) &&
    actual.y === fn(logical.y * dpr) &&
    actual.z === fn(logical.z * dpr) &&
    actual.w === fn(logical.w * dpr)
  );
}

function seedTrackerFromGl(tracker: PassStateTracker, gl: WebGL2RenderingContext | null): void {
  tracker.seedPending = false;
  if (!gl || gl.isContextLost?.()) {
    tracker.scissorTest = false;
    tracker.scissorPx.set(0, 0, 0, 0);
    tracker.viewportPx.set(0, 0, 0, 0);
    tracker.readFbo = null;
    tracker.drawFbo = null;
    tracker.readKnown = false;
    tracker.drawKnown = false;
    return;
  }
  const vpBox = gl.getParameter(gl.VIEWPORT) as ArrayLike<number> | null;
  if (vpBox && vpBox.length >= 4) {
    tracker.viewportPx.set(vpBox[0]!, vpBox[1]!, vpBox[2]!, vpBox[3]!);
  }
  const box = gl.getParameter(gl.SCISSOR_BOX) as ArrayLike<number> | null;
  if (box && box.length >= 4) {
    tracker.scissorPx.set(box[0]!, box[1]!, box[2]!, box[3]!);
  }
  tracker.scissorTest = Boolean(gl.isEnabled(gl.SCISSOR_TEST));
  if (typeof gl.READ_FRAMEBUFFER === 'number') {
    tracker.readFbo =
      (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null) ?? null;
    tracker.drawFbo =
      (gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null) ?? null;
    tracker.readKnown = true;
    tracker.drawKnown = true;
  }
}

function applyBindFramebuffer(
  tracker: PassStateTracker,
  gl: WebGL2RenderingContext | null,
  origBind: RawBindFramebuffer,
  target: number,
  framebuffer: WebGLFramebuffer | null,
): boolean {
  if (!gl || typeof gl.READ_FRAMEBUFFER !== 'number') return Boolean(origBind(target, framebuffer));
  if (target === gl.READ_FRAMEBUFFER) {
    if (tracker.readKnown && tracker.readFbo === framebuffer) return false;
    if (!origBind(target, framebuffer)) gl.bindFramebuffer(target, framebuffer);
    tracker.readFbo = framebuffer;
    tracker.readKnown = true;
    return true;
  }
  if (target === gl.DRAW_FRAMEBUFFER) {
    if (tracker.drawKnown && tracker.drawFbo === framebuffer) return false;
    if (!origBind(target, framebuffer)) gl.bindFramebuffer(target, framebuffer);
    tracker.drawFbo = framebuffer;
    tracker.drawKnown = true;
    return true;
  }
  if (target === gl.FRAMEBUFFER) {
    const drawDiff = !tracker.drawKnown || tracker.drawFbo !== framebuffer;
    const readDiff = !tracker.readKnown || tracker.readFbo !== framebuffer;
    const bound = Boolean(origBind(target, framebuffer));
    if (!bound && drawDiff) gl.bindFramebuffer(target, framebuffer);
    else if (!bound && readDiff) gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
    tracker.readFbo = framebuffer;
    tracker.drawFbo = framebuffer;
    tracker.readKnown = true;
    tracker.drawKnown = true;
    return bound || drawDiff;
  }
  return Boolean(origBind(target, framebuffer));
}

function syncStateBoundary(tracker: PassStateTracker, renderer: THREE.WebGLRenderer): void {
  const gl = renderer.getContext?.() as WebGL2RenderingContext | null;
  const state = renderer.state;
  if (
    state &&
    typeof state.bindFramebuffer === 'function' &&
    typeof state.viewport === 'function' &&
    typeof state.scissor === 'function' &&
    typeof state.setScissorTest === 'function' &&
    tracker.wrappedState !== state &&
    !WRAPPED_STATES.has(state)
  ) {
    const origEnable = state.enable.bind(state);
    const origDisable = state.disable.bind(state);
    const origBind: RawBindFramebuffer = state.bindFramebuffer.bind(state);
    const origViewport = state.viewport.bind(state);
    const origScissor = state.scissor.bind(state);
    const origSetScissorTest = state.setScissorTest.bind(state);
    const origReset = state.reset.bind(state);
    state.enable = (capability: number): void => {
      if (gl && capability === gl.SCISSOR_TEST) tracker.scissorTest = true;
      origEnable(capability);
    };
    state.disable = (capability: number): void => {
      if (gl && capability === gl.SCISSOR_TEST) tracker.scissorTest = false;
      origDisable(capability);
    };
    state.bindFramebuffer = (target: number, framebuffer: WebGLFramebuffer | null): boolean =>
      applyBindFramebuffer(tracker, gl, origBind, target, framebuffer);
    state.viewport = (viewport: THREE.Vector4): void => {
      tracker.viewportPx.copy(viewport);
      origViewport(viewport);
    };
    state.scissor = (scissor: THREE.Vector4): void => {
      tracker.scissorPx.copy(scissor);
      origScissor(scissor);
    };
    state.setScissorTest = (enabled: boolean): void => {
      const on = Boolean(enabled);
      tracker.scissorTest = on;
      origSetScissorTest(on);
    };
    state.reset = (): void => {
      origReset();
      const cw = gl?.canvas?.width ?? 0;
      const ch = gl?.canvas?.height ?? 0;
      tracker.scissorTest = false;
      tracker.scissorPx.set(0, 0, cw, ch);
      tracker.viewportPx.set(0, 0, cw, ch);
      tracker.readFbo = null;
      tracker.drawFbo = null;
      tracker.readKnown = true;
      tracker.drawKnown = true;
      tracker.seedPending = false;
    };
    WRAPPED_STATES.add(state);
    tracker.wrappedState = state;
    tracker.seedPending = true;
  }
  if (tracker.seedPending) seedTrackerFromGl(tracker, gl);
}

function getPassTracker(renderer: THREE.WebGLRenderer): PassStateTracker {
  let tracker = PASS_TRACKERS.get(renderer);
  const dom = (renderer as { domElement?: unknown }).domElement;
  const canvas =
    dom && typeof (dom as EventTarget).addEventListener === 'function'
      ? (dom as EventTarget)
      : null;
  if (!tracker) {
    const next: PassStateTracker = {
      stack: [],
      depth: 0,
      gen: 0,
      canvas: null,
      wrappedState: null,
      readFbo: null,
      drawFbo: null,
      readKnown: false,
      drawKnown: false,
      scissorTest: false,
      scissorPx: new THREE.Vector4(),
      viewportPx: new THREE.Vector4(),
      tmpVec4: new THREE.Vector4(),
      seedPending: true,
      onLost: () => {
        next.gen += 1;
        next.depth = 0;
        next.readKnown = false;
        next.drawKnown = false;
        next.seedPending = true;
      },
      onRestored: () => {
        next.gen += 1;
        next.depth = 0;
        next.readKnown = false;
        next.drawKnown = false;
        next.seedPending = true;
        syncStateBoundary(next, renderer);
      },
    };
    PASS_TRACKERS.set(renderer, next);
    tracker = next;
  }
  if (tracker.canvas !== canvas) {
    tracker.canvas?.removeEventListener('webglcontextlost', tracker.onLost);
    tracker.canvas?.removeEventListener('webglcontextrestored', tracker.onRestored);
    tracker.canvas = canvas;
    canvas?.addEventListener('webglcontextlost', tracker.onLost);
    canvas?.addEventListener('webglcontextrestored', tracker.onRestored);
  }
  syncStateBoundary(tracker, renderer);
  return tracker;
}

/** Resolves the WebGLFramebuffer owned by `target` from Three's cached properties without GL reads. */
export function resolveTargetFramebuffer(
  renderer: THREE.WebGLRenderer,
  target: ActiveRenderTarget,
  face = 0,
  mip = 0,
): WebGLFramebuffer | null {
  if (!target) return null;
  if (typeof renderer.properties.has === 'function' && !renderer.properties.has(target)) {
    return null;
  }
  const props = renderer.properties.get(target) as TargetFboProps | undefined;
  if (!props) return null;
  if (props.__useDefaultFramebuffer !== undefined) {
    return (props.__webglFramebuffer as WebGLFramebuffer | null | undefined) ?? null;
  }
  if (target.samples > 0 && props.__webglMultisampledFramebuffer) {
    return props.__webglMultisampledFramebuffer;
  }
  const raw = props.__webglFramebuffer;
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const slot = raw[face] as unknown;
    if (Array.isArray(slot)) return (slot[mip] as WebGLFramebuffer | undefined) ?? null;
    if (face === 0 && mip > 0 && raw[mip] !== undefined) {
      return (raw[mip] as WebGLFramebuffer | undefined) ?? null;
    }
    return (slot as WebGLFramebuffer | undefined) ?? null;
  }
  return raw as WebGLFramebuffer;
}

/** Ensures `target` has an allocated WebGLFramebuffer (initializing it once on cold path) without GL reads. */
export function ensureTargetFramebuffer(
  renderer: THREE.WebGLRenderer,
  target: NonNullable<ActiveRenderTarget>,
  face = 0,
  mip = 0,
): WebGLFramebuffer | null {
  const existing = resolveTargetFramebuffer(renderer, target, face, mip);
  if (existing) return existing;
  return withRenderPassState(renderer, () => {
    renderer.setRenderTarget(target, face, mip);
    return resolveTargetFramebuffer(renderer, target, face, mip);
  });
}

function capturePassState(
  renderer: THREE.WebGLRenderer,
  tracker: PassStateTracker,
  slot: RenderPassState,
  scene?: THREE.Scene | null,
): void {
  slot.target = renderer.getRenderTarget();
  slot.face = renderer.getActiveCubeFace();
  slot.mip = renderer.getActiveMipmapLevel();
  slot.readFbo = tracker.readFbo;
  slot.drawFbo = tracker.drawFbo;
  renderer.getCurrentViewport(slot.currentViewport);
  renderer.getViewport(slot.logicalViewport);
  renderer.getScissor(slot.logicalScissor);
  slot.logicalScissorTest = renderer.getScissorTest();
  slot.viewportPx.copy(tracker.viewportPx);
  slot.scissorTest = tracker.scissorTest;
  slot.scissorPx.copy(tracker.scissorPx);
  slot.autoClear = renderer.autoClear;
  slot.toneMapping = renderer.toneMapping;
  slot.toneMappingExposure = renderer.toneMappingExposure;
  slot.hasScene = Boolean(scene);
  slot.background = scene ? scene.background : null;
}

function restorePassState(
  renderer: THREE.WebGLRenderer,
  tracker: PassStateTracker,
  gl: WebGL2RenderingContext | null,
  slot: RenderPassState,
  scene?: THREE.Scene | null,
): void {
  if (slot.hasScene && scene) scene.background = slot.background;
  renderer.autoClear = slot.autoClear;
  renderer.toneMapping = slot.toneMapping;
  renderer.toneMappingExposure = slot.toneMappingExposure;
  const tmp = tracker.tmpVec4;
  if (!renderer.getViewport(tmp).equals(slot.logicalViewport)) {
    renderer.setViewport(slot.logicalViewport);
  }
  if (!renderer.getScissor(tmp).equals(slot.logicalScissor)) {
    renderer.setScissor(slot.logicalScissor);
  }
  if (renderer.getScissorTest() !== slot.logicalScissorTest) {
    renderer.setScissorTest(slot.logicalScissorTest);
  }
  const targetChanged =
    renderer.getRenderTarget() !== slot.target ||
    renderer.getActiveCubeFace() !== slot.face ||
    renderer.getActiveMipmapLevel() !== slot.mip;
  if (targetChanged) {
    renderer.setRenderTarget(slot.target, slot.face, slot.mip);
  }
  if (!renderer.getCurrentViewport(tmp).equals(slot.currentViewport)) {
    const dpr = renderer.getPixelRatio();
    if (matchesScaledRect(slot.currentViewport, slot.logicalViewport, dpr, 'round')) {
      renderer.setViewport(slot.logicalViewport);
    } else if (
      !slot.target &&
      matchesScaledRect(slot.currentViewport, slot.logicalViewport, dpr, 'floor')
    ) {
      renderer.setRenderTarget(null);
    } else if (slot.target) {
      renderer.setRenderTarget(slot.target, slot.face, slot.mip);
    }
  }
  renderer.state.viewport(slot.viewportPx);
  renderer.state.scissor(slot.scissorPx);
  renderer.state.setScissorTest(slot.scissorTest);
  if (gl && typeof gl.READ_FRAMEBUFFER === 'number') {
    renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, slot.drawFbo);
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, slot.readFbo);
  }
  slot.target = null;
  slot.background = null;
  slot.readFbo = null;
  slot.drawFbo = null;
}

/**
 * Threads exact render-pass state (target, face, mip, viewport, device-pixel scissor,
 * READ/DRAW bindings, toneMapping, exposure, autoClear, background) through the
 * renderer-scoped state boundary with zero per-frame GL queries and guaranteed `finally` restore.
 */
export function withRenderPassState<T>(
  renderer: THREE.WebGLRenderer,
  fn: () => T,
  scene?: THREE.Scene | null,
): T {
  const tracker = getPassTracker(renderer);
  const idx = tracker.depth;
  const startGen = tracker.gen;
  let slot = tracker.stack[idx];
  if (!slot) {
    slot = createEmptyPassState();
    tracker.stack.push(slot);
  }
  capturePassState(renderer, tracker, slot, scene);
  tracker.depth = idx + 1;
  try {
    return fn();
  } finally {
    const valid = tracker.gen === startGen;
    if (valid) tracker.depth = idx;
    const gl = valid ? (renderer.getContext?.() as WebGL2RenderingContext | null) : null;
    if (valid && !gl?.isContextLost?.()) {
      restorePassState(renderer, tracker, gl, slot, scene);
    } else {
      slot.target = null;
      slot.background = null;
      slot.readFbo = null;
      slot.drawFbo = null;
    }
  }
}

/** Runs an unscissored WebGL2 READ/DRAW framebuffer blit via the shared state boundary. */
export function withDepthBlitState<T>(
  renderer: THREE.WebGLRenderer,
  gl: WebGL2RenderingContext,
  readFbo: WebGLFramebuffer,
  drawFbo: WebGLFramebuffer,
  fn: () => T,
): T {
  return withRenderPassState(renderer, () => {
    renderer.state.setScissorTest(false);
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
    renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
    return fn();
  });
}

const setU = (u: Record<string, THREE.IUniform>, k: string, v: unknown): void => {
  if (u[k]) u[k].value = v;
};

/** What blends among the visible meshes, and whether a mesh that has it casts a shadow. */
const collectBlended = (
  scene: THREE.Scene,
  water: readonly THREE.Object3D[],
  blended: Map<THREE.Material, boolean>,
): void => {
  blended.clear();
  scene.traverseVisible((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.material || water.includes(mesh)) return;
    for (const m of [mesh.material].flat())
      if (m.transparent && m.visible) blended.set(m, mesh.castShadow || (blended.get(m) ?? false));
  });
};

/**
 * Keeps what blends out of a picture and returns what restores it. The shadow pass reads material
 * visibility, so a caster is silenced by its writes instead.
 */
const silenceBlended = (blended: ReadonlyMap<THREE.Material, boolean>): (() => void) => {
  const held = [...blended].map(([material, casts]) => {
    const { colorWrite, depthWrite } = material;
    if (casts) material.colorWrite = material.depthWrite = false;
    else material.visible = false;
    return () => Object.assign(material, casts ? { colorWrite, depthWrite } : { visible: true });
  });
  return () => held.forEach((restore) => restore());
};

export class ThreeWaterSnapshotPool {
  private readonly pomState = createPomPassState();
  private target?: THREE.WebGLRenderTarget;
  private width = 0;
  private height = 0;
  private allocations = 0;
  private captures = 0;
  private disposed = false;

  private readonly savedVisibility: boolean[] = [];
  /** What blends in the captured view, and whether a mesh that has it casts a shadow. */
  private readonly blended = new Map<THREE.Material, boolean>();
  private view?: { scene: THREE.Scene; camera: THREE.Camera; water: readonly THREE.Object3D[] };
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly resTmp = new THREE.Vector2();
  private medium?: ReturnType<typeof createWaterMedium>;
  private blitScene?: THREE.Scene;
  private blitCam?: THREE.OrthographicCamera;
  private blitMat?: THREE.ShaderMaterial;
  private blitGeo?: THREE.BufferGeometry;

  getStats(): WaterSnapshotStats {
    return {
      width: this.width,
      height: this.height,
      allocations: this.allocations,
      captures: this.captures,
      // RGBA16F (8 bytes/px) + DEPTH_COMPONENT24/32 (4 bytes/px)
      estimatedBytes: this.target ? this.width * this.height * 12 : 0,
      disposed: this.disposed,
    };
  }

  getTexture(): THREE.Texture | null {
    return this.target?.texture ?? null;
  }

  getDepthTexture(): THREE.DepthTexture | null {
    return this.target?.depthTexture ?? null;
  }

  ensureSize(width: number, height: number): boolean {
    if (this.disposed) return false;
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.target && this.width === w && this.height === h) return false;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    const target = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    depthTex.minFilter = depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = depthTex.wrapT = THREE.ClampToEdgeWrapping;
    target.depthTexture = depthTex;
    this.target = target;
    this.width = w;
    this.height = h;
    this.allocations += 1;
    return true;
  }

  /**
   * Captures the opaque linear HDR color + depth behind the water, with water meshes hidden to
   * prevent feedback. What blends stays out until `presentOpaque` has copied that picture.
   */
  capture(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    waterMeshes: readonly THREE.Object3D[],
  ): void {
    if (this.disposed) return;
    const target = this.target;
    if (!target) return;

    const prevShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    const prevShadowNeedsUpdate = renderer.shadowMap.needsUpdate;
    let hiddenWaterCount = 0;
    this.view = undefined;
    collectBlended(scene, waterMeshes, this.blended);
    const restoreBlended = silenceBlended(this.blended);
    this.medium = sceneWaterMedium(scene);
    if (this.medium) this.medium.uAshfoxWaterCapture.value = true;
    this.invProjTmp.copy(camera.projectionMatrixInverse);
    try {
      withRenderPassState(
        renderer,
        () => {
          this.savedVisibility.length = waterMeshes.length;
          for (let i = 0; i < waterMeshes.length; i += 1) {
            const m = waterMeshes[i]!;
            this.savedVisibility[i] = m.visible;
            m.visible = false;
            hiddenWaterCount = i + 1;
          }
          renderer.toneMapping = THREE.NoToneMapping;
          renderer.toneMappingExposure = 1;
          renderer.setRenderTarget(target);
          if (
            selectScenePomDepthVariants(
              this.pomState,
              renderer,
              scene,
              camera,
              this.captures > 0,
            ) &&
            this.captures > 0
          ) {
            renderDecoupledNearScene(
              this.pomState,
              renderer,
              scene,
              camera,
              prevShadowAutoUpdate,
              prevShadowNeedsUpdate,
            );
          } else {
            renderer.clear(true, true, false);
            renderer.render(scene, camera);
          }
          this.captures += 1;
        },
        scene,
      );
      // Panes blend once over the water in the continuation pass.
      for (const material of this.blended.keys()) {
        if (material.userData.ashfoxPane || material.userData.ashfoxBackingRoom) continue;
        this.view = { scene, camera, water: waterMeshes };
        break;
      }
    } finally {
      if (this.medium) this.medium.uAshfoxWaterCapture.value = false;
      restoreBlended();
      restorePomState(this.pomState);
      renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      renderer.shadowMap.needsUpdate = prevShadowNeedsUpdate;
      for (let i = 0; i < hiddenWaterCount; i += 1)
        waterMeshes[i]!.visible = this.savedVisibility[i]!;
    }
  }

  /** Binds the captured snapshot and optional SSR controls in place without allocating per frame. */
  bindMaterials(
    materials: readonly THREE.ShaderMaterial[],
    camera: THREE.Camera,
    ssr?: WaterSsrHandoff,
  ): void {
    if (this.disposed || !this.target) return;
    this.invProjTmp.copy(camera.projectionMatrixInverse);
    this.resTmp.set(this.width, this.height);
    const hasSsr = Boolean(ssr?.texture);
    const ssrWeight = ssr?.weight ?? 1;
    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      setU(u, 'uHasSceneDepth', 1);
      setU(u, 'uSceneColorMap', this.target.texture);
      setU(u, 'uSceneDepthMap', this.target.depthTexture);
      setU(u, 'uHasExternalSsr', hasSsr ? 1 : 0);
      setU(u, 'uSsrWeight', ssrWeight);
      if (u.uSceneProjection)
        (u.uSceneProjection.value as THREE.Matrix4).copy(camera.projectionMatrix);
      if (u.uSceneProjectionInverse)
        (u.uSceneProjectionInverse.value as THREE.Matrix4).copy(this.invProjTmp);
      if (u.uResolution) (u.uResolution.value as THREE.Vector2).copy(this.resTmp);
    }
  }

  /** Clears snapshot bindings so disposed textures are never sampled. */
  unbindMaterials(materials: readonly THREE.ShaderMaterial[]): void {
    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      setU(u, 'uHasSceneDepth', 0);
      setU(u, 'uSceneColorMap', null);
      setU(u, 'uSceneDepthMap', null);
      setU(u, 'uHasExternalSsr', 0);
    }
  }

  private ensureBlit() {
    if (!this.blitScene) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
      );
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          ...createWaterMedium(),
          uInverse: { value: this.invProjTmp },
          uColor: { value: null },
          uDepth: { value: null },
        },
        glslVersion: THREE.GLSL3,
        vertexShader:
          'out vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader: `${threeAdapter().shaders.aerial.waterMedium}
          uniform sampler2D uColor;
          uniform sampler2D uDepth;
          uniform mat4 uInverse;
          in vec2 vUv;
          out vec4 outColor;
          void main() {
            outColor = texture(uColor, vUv);
            float depth = texture(uDepth, vUv).r;
            gl_FragDepth = depth;
            if (uAshfoxUnderwater > 0.0) {
              #ifdef USE_REVERSED_DEPTH_BUFFER
                float z = depth;
                bool sky = depth == 0.0;
              #else
                float z = depth * 2.0 - 1.0;
                bool sky = depth == 1.0;
              #endif
              vec4 p = uInverse * vec4(vUv * 2.0 - 1.0, z, 1.0);
              outColor.rgb = sky ? uAshfoxWaterScatter : ashfoxWaterPath(outColor.rgb, length(p.xyz / p.w), 1.0);
            }
          }`,
        depthTest: true,
        depthFunc: THREE.AlwaysDepth,
        depthWrite: true,
        toneMapped: false,
      });
      this.blitGeo = geo;
      this.blitMat = mat;
      this.blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.blitScene = new THREE.Scene();
      const quad = new THREE.Mesh(geo, mat);
      quad.frustumCulled = false;
      this.blitScene.add(quad);
    }
  }

  compileOpaque(renderer: THREE.WebGLRenderer) {
    this.ensureBlit();
    return renderer.compile(this.blitScene!, this.blitCam!);
  }

  /**
   * Copies the opaque color + depth to the active framebuffer via a fullscreen triangle, then
   * adds what blends to the snapshot, which the water samples. Once per capture.
   */
  presentOpaque(renderer: THREE.WebGLRenderer): void {
    if (this.disposed || !this.target) return;
    this.ensureBlit();
    bindWaterMedium(this.blitMat!.uniforms, this.medium);
    this.blitMat!.uniforms.uColor!.value = this.target.texture;
    this.blitMat!.uniforms.uDepth!.value = this.target.depthTexture;
    renderer.render(this.blitScene!, this.blitCam!);
    this.addBlended(renderer);
  }

  private addBlended(renderer: THREE.WebGLRenderer): void {
    const view = this.view;
    if (!view || !this.target) return;
    this.view = undefined;
    const hidden: { visible: boolean }[] = [];
    const hide = (o: { visible: boolean }) => {
      if (!o.visible) return;
      o.visible = false;
      hidden.push(o);
    };
    const { autoUpdate, needsUpdate } = renderer.shadowMap;
    try {
      if (this.medium) this.medium.uAshfoxWaterCapture.value = true;
      view.water.forEach(hide);
      view.scene.traverseVisible((obj) => {
        const material = (obj as THREE.Mesh).material;
        for (const m of material ? [material].flat() : [])
          if (!m.transparent || m.userData.ashfoxPane || m.userData.ashfoxBackingRoom) hide(m);
      });
      withRenderPassState(
        renderer,
        () => {
          renderer.toneMapping = THREE.NoToneMapping;
          renderer.toneMappingExposure = 1;
          renderer.autoClear = false;
          renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
          view.scene.background = null;
          renderer.setRenderTarget(this.target!);
          renderer.render(view.scene, view.camera);
        },
        view.scene,
      );
    } finally {
      if (this.medium) this.medium.uAshfoxWaterCapture.value = false;
      Object.assign(renderer.shadowMap, { autoUpdate, needsUpdate });
      for (const o of hidden) o.visible = true;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.view = undefined;
    this.blended.clear();
    releaseDepthProxies(this.pomState, true);
    this.blitMat?.dispose();
    this.blitGeo?.dispose();
    this.blitScene = this.blitCam = this.blitMat = this.blitGeo = undefined;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = undefined;
    this.width = this.height = 0;
  }
}

/**
 * Reusable zero-alloc-per-frame WebGL2 depth-only resolver for continuation soft particles.
 * Copies the active framebuffer's depth buffer (including written water depth) via hardware
 * `blitFramebuffer` so translucent particles can sample scene depth without read/write feedback.
 */
export class ContinuationDepthResolver {
  private target?: THREE.WebGLRenderTarget;
  private width = 0;
  private height = 0;
  private allocations = 0;
  private disposed = false;

  getDepthTexture(): THREE.DepthTexture | null {
    return this.target?.depthTexture ?? null;
  }

  getAllocations(): number {
    return this.allocations;
  }

  private ensureTarget(width: number, height: number): THREE.WebGLRenderTarget | null {
    if (this.disposed) return null;
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.target && this.width === w && this.height === h) return this.target;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    const target = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    depthTex.minFilter = depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = depthTex.wrapT = THREE.ClampToEdgeWrapping;
    target.depthTexture = depthTex;
    this.target = target;
    this.width = w;
    this.height = h;
    this.allocations += 1;
    return target;
  }

  /** Copies depth from the currently bound `srcTarget` into an independent sampleable texture. */
  resolve(
    renderer: THREE.WebGLRenderer,
    srcTarget: THREE.WebGLRenderTarget,
    width: number,
    height: number,
  ): THREE.DepthTexture | null {
    if (this.disposed) return null;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (typeof gl.blitFramebuffer !== 'function') return null;
    const dst = this.ensureTarget(width, height);
    if (!dst?.depthTexture) return null;
    const srcFb = ensureTargetFramebuffer(renderer, srcTarget);
    const dstFb = ensureTargetFramebuffer(renderer, dst);
    if (!srcFb || !dstFb || srcFb === dstFb) return null;
    withDepthBlitState(renderer, gl, srcFb, dstFb, () => {
      gl.blitFramebuffer(
        0,
        0,
        this.width,
        this.height,
        0,
        0,
        this.width,
        this.height,
        gl.DEPTH_BUFFER_BIT,
        gl.NEAREST,
      );
    });
    return dst.depthTexture;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = undefined;
    this.width = this.height = 0;
  }
}
