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

    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevToneMapping = renderer.toneMapping;
    const prevExposure = renderer.toneMappingExposure;
    const prevShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    const prevShadowNeedsUpdate = renderer.shadowMap.needsUpdate;
    const prevBackground = scene.background;
    const prevAutoClear = renderer.autoClear;
    let hiddenWaterCount = 0;
    try {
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
        selectScenePomDepthVariants(this.pomState, renderer, scene, camera, this.captures > 0) &&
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
    } finally {
      restorePomState(this.pomState);
      renderer.autoClear = prevAutoClear;
      scene.background = prevBackground;
      renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      renderer.shadowMap.needsUpdate = prevShadowNeedsUpdate;
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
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
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
    try {
      renderer.setRenderTarget(srcTarget);
      const srcFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      renderer.setRenderTarget(dst);
      const dstFb = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      if (!srcFb || !dstFb || srcFb === dstFb) return null;
      if (prevScissor) gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFb);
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
      return dst.depthTexture;
    } finally {
      if (prevScissor) gl.enable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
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
