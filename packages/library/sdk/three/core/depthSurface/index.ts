/**
 * Zero-alloc-per-frame pre-water linear color + depth snapshot pool and SSR handoff binder
 * for Three.js WebGL2 (Look P2-C), owning all per-instance POM scratch and depth proxies.
 */
import * as THREE from 'three';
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
  hasExplicitRead: boolean;
  hasExplicitDraw: boolean;
  fboMutated: boolean;
  scissorTest: boolean;
  readonly scissorPx: THREE.Vector4;
  readonly viewportPx: THREE.Vector4;
  autoClear: boolean;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  background: THREE.Scene['background'] | null;
  hasScene: boolean;
}

interface PassStateTracker {
  readonly stack: RenderPassState[];
  depth: number;
  gen: number;
  canvas: EventTarget | null;
  readonly onReset: () => void;
}

interface TargetFboProps {
  __webglFramebuffer?: unknown;
  __webglMultisampledFramebuffer?: WebGLFramebuffer | null;
  __useDefaultFramebuffer?: boolean;
}

const PASS_TRACKERS = new WeakMap<THREE.WebGLRenderer, PassStateTracker>();

function createEmptyPassState(): RenderPassState {
  return {
    target: null,
    face: 0,
    mip: 0,
    readFbo: null,
    drawFbo: null,
    hasExplicitRead: false,
    hasExplicitDraw: false,
    fboMutated: false,
    scissorTest: false,
    scissorPx: new THREE.Vector4(),
    viewportPx: new THREE.Vector4(),
    autoClear: true,
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    background: null,
    hasScene: false,
  };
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
      onReset: () => {
        next.gen += 1;
        next.depth = 0;
      },
    };
    PASS_TRACKERS.set(renderer, next);
    tracker = next;
  }
  if (tracker.canvas !== canvas) {
    tracker.canvas?.removeEventListener('webglcontextlost', tracker.onReset);
    tracker.canvas?.removeEventListener('webglcontextrestored', tracker.onReset);
    tracker.canvas = canvas;
    canvas?.addEventListener('webglcontextlost', tracker.onReset);
    canvas?.addEventListener('webglcontextrestored', tracker.onReset);
  }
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
  const target = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const mip = renderer.getActiveMipmapLevel();
  const parent = tracker.depth > 0 ? tracker.stack[tracker.depth - 1] : undefined;
  slot.target = target;
  slot.face = face;
  slot.mip = mip;
  const sameParentTarget =
    parent !== undefined && parent.target === target && parent.face === face && parent.mip === mip;
  slot.fboMutated = false;
  if (sameParentTarget && parent.hasExplicitDraw) {
    slot.drawFbo = parent.drawFbo;
    slot.hasExplicitDraw = true;
  } else if (target !== null && mip !== 0) {
    // Three routes mip > 0 renders through an internal _scratchFramebuffer; restore via setRenderTarget.
    slot.drawFbo = null;
    slot.hasExplicitDraw = false;
  } else {
    slot.drawFbo = resolveTargetFramebuffer(renderer, target, face, mip);
    slot.hasExplicitDraw = target === null || slot.drawFbo !== null;
  }
  if (sameParentTarget && parent.hasExplicitRead) {
    slot.readFbo = parent.readFbo;
    slot.hasExplicitRead = true;
  } else if (target !== null && mip !== 0) {
    slot.readFbo = null;
    slot.hasExplicitRead = false;
  } else {
    // In WebGL2, Three's setRenderTarget binds gl.FRAMEBUFFER, setting both DRAW and READ to the same FBO.
    slot.readFbo = slot.drawFbo;
    slot.hasExplicitRead = slot.hasExplicitDraw;
  }
  renderer.getCurrentViewport(slot.viewportPx);
  if (target) {
    slot.scissorTest = target.scissorTest;
    slot.scissorPx.copy(target.scissor);
  } else {
    slot.scissorTest = renderer.getScissorTest();
    renderer.getScissor(slot.scissorPx).multiplyScalar(renderer.getPixelRatio()).floor();
  }
  slot.autoClear = renderer.autoClear;
  slot.toneMapping = renderer.toneMapping;
  slot.toneMappingExposure = renderer.toneMappingExposure;
  slot.hasScene = Boolean(scene);
  slot.background = scene ? scene.background : null;
}

function restorePassState(
  renderer: THREE.WebGLRenderer,
  gl: WebGL2RenderingContext | null,
  slot: RenderPassState,
  scene?: THREE.Scene | null,
): void {
  if (slot.hasScene && scene) scene.background = slot.background;
  renderer.autoClear = slot.autoClear;
  renderer.toneMapping = slot.toneMapping;
  renderer.toneMappingExposure = slot.toneMappingExposure;
  let reboundFramebuffer = false;
  const targetChanged =
    renderer.getRenderTarget() !== slot.target ||
    renderer.getActiveCubeFace() !== slot.face ||
    renderer.getActiveMipmapLevel() !== slot.mip;
  if (targetChanged || (slot.fboMutated && slot.target !== null && !slot.hasExplicitDraw)) {
    if (gl && typeof gl.READ_FRAMEBUFFER === 'number' && !slot.hasExplicitRead) {
      // Clear Three's stale READ cache before setRenderTarget binds gl.FRAMEBUFFER to _scratchFramebuffer.
      renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    }
    renderer.setRenderTarget(slot.target, slot.face, slot.mip);
    reboundFramebuffer = true;
  }
  renderer.state.viewport(slot.viewportPx);
  renderer.state.scissor(slot.scissorPx);
  renderer.state.setScissorTest(slot.scissorTest);
  if (gl && typeof gl.READ_FRAMEBUFFER === 'number') {
    if (slot.hasExplicitDraw) {
      renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, slot.drawFbo);
    }
    if (slot.hasExplicitRead) {
      // Three's state cache does not track gl.FRAMEBUFFER clobbering READ_FRAMEBUFFER in WebGL2.
      if (reboundFramebuffer && slot.readFbo !== slot.drawFbo) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, slot.readFbo);
      } else {
        renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, slot.readFbo);
      }
    }
  }
  slot.target = null;
  slot.background = null;
  slot.readFbo = null;
  slot.drawFbo = null;
}

/**
 * Threads exact render-pass state (target, face, mip, viewport, device-pixel scissor,
 * READ/DRAW bindings, toneMapping, exposure, autoClear, background) using Three cached
 * state with zero synchronous GL queries and guaranteed `finally` restoration.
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
      restorePassState(renderer, gl, slot, scene);
    } else {
      slot.target = null;
      slot.background = null;
      slot.readFbo = null;
      slot.drawFbo = null;
    }
  }
}

/** Runs an unscissored WebGL2 READ/DRAW framebuffer blit while keeping Three's state cache coherent. */
export function withDepthBlitState<T>(
  renderer: THREE.WebGLRenderer,
  gl: WebGL2RenderingContext,
  readFbo: WebGLFramebuffer,
  drawFbo: WebGLFramebuffer,
  fn: () => T,
): T {
  return withRenderPassState(renderer, () => {
    const tracker = getPassTracker(renderer);
    const active = tracker.stack[tracker.depth - 1]!;
    const savedRead = active.readFbo;
    const savedDraw = active.drawFbo;
    const savedHasRead = active.hasExplicitRead;
    const savedHasDraw = active.hasExplicitDraw;
    active.readFbo = readFbo;
    active.drawFbo = drawFbo;
    active.hasExplicitRead = true;
    active.hasExplicitDraw = true;
    active.fboMutated = true;
    renderer.state.setScissorTest(false);
    renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
    renderer.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
    try {
      return fn();
    } finally {
      active.readFbo = savedRead;
      active.drawFbo = savedDraw;
      active.hasExplicitRead = savedHasRead;
      active.hasExplicitDraw = savedHasDraw;
    }
  });
}

const setU = (u: Record<string, THREE.IUniform>, k: string, v: unknown): void => {
  if (u[k]) u[k].value = v;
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
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly resTmp = new THREE.Vector2();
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
   * Captures pre-water linear HDR color + depth with water meshes hidden to prevent feedback.
   */
  capture(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    waterMeshes: readonly THREE.Object3D[],
  ): void {
    if (this.disposed) return;
    renderer.getDrawingBufferSize(this.resTmp);
    this.ensureSize(this.resTmp.x, this.resTmp.y);
    const target = this.target;
    if (!target) return;

    const prevShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    const prevShadowNeedsUpdate = renderer.shadowMap.needsUpdate;
    let hiddenWaterCount = 0;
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
    } finally {
      restorePomState(this.pomState);
      renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      renderer.shadowMap.needsUpdate = prevShadowNeedsUpdate;
      for (let i = 0; i < hiddenWaterCount; i += 1)
        waterMeshes[i]!.visible = this.savedVisibility[i]!;
    }
  }

  /** Binds the captured snapshot and optional SSR buffer in place without allocating per frame. */
  bindMaterials(
    materials: readonly THREE.ShaderMaterial[],
    camera: THREE.Camera,
    ssr?: WaterSsrHandoff,
  ): void {
    if (this.disposed || !this.target) return;
    this.invProjTmp.copy(camera.projectionMatrixInverse);
    this.resTmp.set(this.width, this.height);
    const hasSsr = Boolean(ssr?.texture);
    const ssrTex = hasSsr ? ssr!.texture : null;
    const ssrWeight = ssr?.weight ?? 1;
    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      setU(u, 'uHasSceneDepth', 1);
      setU(u, 'uSceneColorMap', this.target.texture);
      setU(u, 'uSceneDepthMap', this.target.depthTexture);
      setU(u, 'uHasExternalSsr', hasSsr ? 1 : 0);
      setU(u, 'uSsrColorMap', ssrTex);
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
      setU(u, 'uSsrColorMap', null);
    }
  }

  /** Copies linear color + depth snapshot to the active framebuffer via a fullscreen triangle. */
  presentOpaque(renderer: THREE.WebGLRenderer): void {
    if (this.disposed || !this.target) return;
    if (!this.blitScene) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
      );
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: this.target.texture },
          uDepth: { value: this.target.depthTexture },
        },
        glslVersion: THREE.GLSL3,
        vertexShader:
          'out vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader:
          'uniform sampler2D uColor; uniform sampler2D uDepth; in vec2 vUv; out vec4 outColor; void main() { outColor = texture(uColor, vUv); gl_FragDepth = texture(uDepth, vUv).r; }',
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
    this.blitMat!.uniforms.uColor!.value = this.target.texture;
    this.blitMat!.uniforms.uDepth!.value = this.target.depthTexture;
    renderer.render(this.blitScene, this.blitCam!);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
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
