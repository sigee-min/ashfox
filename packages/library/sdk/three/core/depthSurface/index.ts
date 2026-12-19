/**
 * Zero-alloc-per-frame pre-water linear color + depth snapshot pool
 * and SSR handoff binder for Three.js WebGL2 (Look P2-C).
 *
 * Allocates one RGBA16F + UnsignedInt depth render target, resizes only
 * when viewport dimensions change, guarantees zero read/write feedback by
 * hiding water meshes during the snapshot pass, and disposes cleanly.
 */
import * as THREE from 'three';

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

export class ThreeWaterSnapshotPool {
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
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    target.depthTexture = depthTex;
    this.target = target;
    this.width = w;
    this.height = h;
    this.allocations += 1;
    return true;
  }

  /**
   * Captures the pre-water linear HDR color and depth snapshot with water meshes
   * temporarily hidden to guarantee zero read/write texture feedback.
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

    this.savedVisibility.length = waterMeshes.length;
    for (let i = 0; i < waterMeshes.length; i += 1) {
      const m = waterMeshes[i]!;
      this.savedVisibility[i] = m.visible;
      m.visible = false;
    }

    const prevTarget = renderer.getRenderTarget();
    const prevToneMapping = renderer.toneMapping;
    const prevExposure = renderer.toneMappingExposure;
    try {
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.setRenderTarget(target);
      renderer.clear(true, true, false);
      renderer.render(scene, camera);
      this.captures += 1;
    } finally {
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
      renderer.setRenderTarget(prevTarget);
      for (let i = 0; i < waterMeshes.length; i += 1) {
        waterMeshes[i]!.visible = this.savedVisibility[i]!;
      }
    }
  }

  /**
   * Binds the captured snapshot and optional #3035 SSR buffer in place onto
   * water shader materials without allocating per frame.
   */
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
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 1;
      if (u.uSceneColorMap) u.uSceneColorMap.value = this.target.texture;
      if (u.uSceneDepthMap) u.uSceneDepthMap.value = this.target.depthTexture;
      if (u.uSceneProjectionInverse) {
        (u.uSceneProjectionInverse.value as THREE.Matrix4).copy(this.invProjTmp);
      }
      if (u.uResolution) (u.uResolution.value as THREE.Vector2).copy(this.resTmp);
      if (u.uHasExternalSsr) u.uHasExternalSsr.value = hasSsr ? 1 : 0;
      if (u.uSsrColorMap) u.uSsrColorMap.value = hasSsr ? ssr!.texture : null;
      if (u.uSsrWeight) u.uSsrWeight.value = ssrWeight;
    }
  }

  /** Clears snapshot bindings so disposed textures are never sampled. */
  unbindMaterials(materials: readonly THREE.ShaderMaterial[]): void {
    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 0;
      if (u.uSceneColorMap) u.uSceneColorMap.value = null;
      if (u.uSceneDepthMap) u.uSceneDepthMap.value = null;
      if (u.uHasExternalSsr) u.uHasExternalSsr.value = 0;
      if (u.uSsrColorMap) u.uSsrColorMap.value = null;
    }
  }

  /**
   * Copies the captured linear color + depth snapshot to the active framebuffer with a
   * prewarmed fullscreen triangle so opaque POM terrain is rendered exactly once per frame.
   */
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
    this.blitMat?.dispose();
    this.blitGeo?.dispose();
    this.blitScene = undefined;
    this.blitCam = undefined;
    this.blitMat = undefined;
    this.blitGeo = undefined;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = undefined;
    this.width = 0;
    this.height = 0;
  }
}
