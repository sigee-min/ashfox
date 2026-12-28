/**
 * Preallocated WebGL2 3D opacity-aware mip pyramid and multi-bounce cone-trace pass.
 * Allocates all 3D render targets, packed 2D output target, fullscreen quad, and GLSL3
 * shaders ONCE at creation: zero per-frame allocations, zero shader recompiles, zero FBO thrash.
 */
import * as THREE from 'three';
import {
  compileWorldPass,
  disposeWorldPassMaterial,
  verifyWorldPrograms,
} from '../regionalPrograms';
import {
  VOXEL_GI_ATLAS_COLS,
  VOXEL_GI_ATLAS_HEIGHT,
  VOXEL_GI_ATLAS_WIDTH,
  VOXEL_GI_BOUNCE_REFLECT,
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  VOXEL_GI_MAX_RADIANCE,
  VOXEL_GI_VOL_DEPTH,
  VOXEL_GI_VOL_HEIGHT,
  VOXEL_GI_VOL_MIP_LEVELS,
  VOXEL_GI_VOL_WIDTH,
} from '../../../spec/voxelGi';
import coneTraceGlsl from '../../adapters/v185/shaders/voxelGi/coneTrace.glsl';
import { withRenderState } from '../adapter';
import { parseGlslSections } from '../glslSections';
import type { VoxelGiFormatSupport } from './radianceVolume';
import type { VoxelGiVolumeResidency } from './volumeUpload';

const SHADERS = parseGlslSections(coneTraceGlsl);

const make3DTarget = (
  w: number,
  h: number,
  d: number,
  isHalfFloat: boolean,
): THREE.WebGL3DRenderTarget => {
  const rt = new THREE.WebGL3DRenderTarget(w, h, d, {
    type: isHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    wrapR: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  return rt;
};

const makePacked2DTarget = (isHalfFloat: boolean): THREE.WebGLRenderTarget =>
  new THREE.WebGLRenderTarget(VOXEL_GI_ATLAS_WIDTH, VOXEL_GI_ATLAS_HEIGHT, {
    type: isHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });

const makeQuadMat = (
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: SHADERS.fullscreenVert!,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });

interface ConeTraceSolveParams {
  readonly bounces: number;
  readonly coneSteps: number;
}

/** GPU multi-bounce 3D cone-trace solver backed by `WebGL3DRenderTarget` mip levels. */
export class VoxelGiConeTracePass {
  private readonly radPing: [THREE.WebGL3DRenderTarget, THREE.WebGL3DRenderTarget];
  private readonly mips: THREE.WebGL3DRenderTarget[] = [];
  private readonly packed2D: THREE.WebGLRenderTarget;
  private readonly quadGeo: THREE.PlaneGeometry;
  private readonly orthoCam: THREE.OrthographicCamera;
  private readonly mipMat: THREE.ShaderMaterial;
  private readonly bounceMat: THREE.ShaderMaterial;
  private readonly packMat: THREE.ShaderMaterial;
  private readonly mipScene: THREE.Scene;
  private readonly bounceScene: THREE.Scene;
  private readonly packScene: THREE.Scene;
  private readonly mipSizes: readonly (readonly [number, number, number])[];
  private activePing = 0;
  private lastSolveMs = 0;
  private solveCount = 0;
  private disposed = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly residency: VoxelGiVolumeResidency,
    format: Pick<
      VoxelGiFormatSupport,
      'isHalfFloat' | 'radianceEncodeScale' | 'radianceDecodeScale'
    >,
  ) {
    const { isHalfFloat, radianceEncodeScale, radianceDecodeScale } = format;
    this.radPing = [
      make3DTarget(VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH, isHalfFloat),
      make3DTarget(VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH, isHalfFloat),
    ];
    const sizes: [number, number, number][] = [
      [VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH],
    ];
    let [mw, mh, md] = [VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH];
    for (let i = 1; i < VOXEL_GI_VOL_MIP_LEVELS; i += 1) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      md = Math.max(1, md >> 1);
      sizes.push([mw, mh, md]);
      this.mips.push(make3DTarget(mw, mh, md, isHalfFloat));
    }
    this.mipSizes = sizes;
    this.packed2D = makePacked2DTarget(isHalfFloat);
    this.quadGeo = new THREE.PlaneGeometry(2, 2);
    this.orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    this.mipMat = makeQuadMat(SHADERS.mipReduceFrag!, {
      uSrcVol: { value: this.radPing[0].texture },
      uSrcSize: {
        value: new THREE.Vector3(VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH),
      },
      uSliceZ: { value: 0 },
      uMaxStored: { value: VOXEL_GI_MAX_RADIANCE * radianceEncodeScale },
    });
    this.bounceMat = makeQuadMat(SHADERS.bounceTraceFrag!, {
      uAlbedoOpacity3D: { value: residency.albedoOpacityTex },
      uBaseRadiance3D: { value: residency.baseRadianceTex },
      uMip0: { value: this.radPing[0].texture },
      uMip1: { value: this.mips[0]!.texture },
      uMip2: { value: this.mips[1]!.texture },
      uMip3: { value: this.mips[2]!.texture },
      uMip4: { value: this.mips[3]!.texture },
      uVolSize: {
        value: new THREE.Vector3(VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH),
      },
      uSliceZ: { value: 0 },
      uConeSteps: { value: 12 },
      uBounceReflect: { value: VOXEL_GI_BOUNCE_REFLECT },
      uMaxRadiance: { value: VOXEL_GI_MAX_RADIANCE },
      uRadianceEncode: { value: radianceEncodeScale },
      uRadianceDecode: { value: radianceDecodeScale },
      uEnableBounce: { value: 0 },
    });
    this.packMat = makeQuadMat(SHADERS.packAtlasFrag!, {
      uAlbedoOpacity3D: { value: residency.albedoOpacityTex },
      uMip0: { value: this.radPing[0].texture },
      uMip1: { value: this.mips[0]!.texture },
      uMip2: { value: this.mips[1]!.texture },
      uMip3: { value: this.mips[2]!.texture },
      uMip4: { value: this.mips[3]!.texture },
      uSlotMapTex: { value: residency.slotMapTex },
      uVolSize: {
        value: new THREE.Vector3(VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH),
      },
      uOriginBrick: { value: new THREE.Vector3(0, 0, 0) },
      uBrickCore: { value: VOXEL_GI_BRICK_CORE },
      uBrickHalo: { value: VOXEL_GI_BRICK_HALO },
      uBrickStride: { value: VOXEL_GI_BRICK_STRIDE },
      uAtlasCols: { value: VOXEL_GI_ATLAS_COLS },
      uConeSteps: { value: 12 },
      uMaxRadiance: { value: VOXEL_GI_MAX_RADIANCE },
      uRadianceEncode: { value: radianceEncodeScale },
      uRadianceDecode: { value: radianceDecodeScale },
      uEnableGather: { value: 1 },
    });
    this.mipScene = new THREE.Scene();
    this.mipScene.add(new THREE.Mesh(this.quadGeo, this.mipMat));
    this.bounceScene = new THREE.Scene();
    this.bounceScene.add(new THREE.Mesh(this.quadGeo, this.bounceMat));
    this.packScene = new THREE.Scene();
    this.packScene.add(new THREE.Mesh(this.quadGeo, this.packMat));
  }

  /** Queue all three linear programs before the first brick needs a solve. */
  warmup(): void {
    withRenderState(this.renderer, () => this.compile());
  }

  private compile(): void {
    this.renderer.setRenderTarget(this.packed2D);
    for (const scene of [this.bounceScene, this.mipScene, this.packScene])
      void compileWorldPass(this.renderer, scene, this.orthoCam);
  }

  getPackedTexture(): THREE.Texture {
    return this.packed2D.texture;
  }

  getLastSolveMs(): number {
    return this.lastSolveMs;
  }

  getSolveCount(): number {
    return this.solveCount;
  }

  private renderVolumeSlices(
    target: THREE.WebGL3DRenderTarget,
    depth: number,
    mat: THREE.ShaderMaterial,
    scene: THREE.Scene,
  ): void {
    for (let z = 0; z < depth; z += 1) {
      mat.uniforms.uSliceZ!.value = z;
      this.renderer.setRenderTarget(target, z);
      this.renderer.render(scene, this.orthoCam);
    }
  }

  private rebuildMips(l0: THREE.WebGL3DRenderTarget): void {
    let srcTex: THREE.Texture = l0.texture;
    for (let i = 0; i < this.mips.length; i += 1) {
      const [sw, sh, sd] = this.mipSizes[i]!;
      const dst = this.mips[i]!;
      const dstD = this.mipSizes[i + 1]![2];
      this.mipMat.uniforms.uSrcVol!.value = srcTex;
      this.mipMat.uniforms.uSrcSize!.value.set(sw, sh, sd);
      this.renderVolumeSlices(dst, dstD, this.mipMat, this.mipScene);
      srcTex = dst.texture;
    }
  }

  private executeSolve(params: ConeTraceSolveParams): void {
    if (!this.renderer.properties.has(this.packMat)) this.compile();
    verifyWorldPrograms(this.renderer, [this.bounceMat, this.mipMat, this.packMat]);
    this.renderer.autoClear = false;
    this.bounceMat.uniforms.uConeSteps!.value = params.coneSteps;
    this.packMat.uniforms.uConeSteps!.value = params.coneSteps;
    // Pass 0: seed L0 from base linear radiance + exact geometry opacity.
    // Bind uMip0 to radPing[1] while writing radPing[0] to prevent a WebGL2 feedback loop (1282).
    this.bounceMat.uniforms.uMip0!.value = this.radPing[1].texture;
    this.bounceMat.uniforms.uEnableBounce!.value = 0;
    this.renderVolumeSlices(this.radPing[0], VOXEL_GI_VOL_DEPTH, this.bounceMat, this.bounceScene);
    this.rebuildMips(this.radPing[0]);
    let cur = 0;
    if (params.bounces >= 2) {
      this.bounceMat.uniforms.uEnableBounce!.value = 1;
      for (let b = 1; b < params.bounces; b += 1) {
        const dst = 1 - cur;
        this.bounceMat.uniforms.uMip0!.value = this.radPing[cur]!.texture;
        this.renderVolumeSlices(
          this.radPing[dst]!,
          VOXEL_GI_VOL_DEPTH,
          this.bounceMat,
          this.bounceScene,
        );
        this.rebuildMips(this.radPing[dst]!);
        cur = dst;
      }
    }
    this.activePing = cur;
    const origin = this.residency.getOriginBrick();
    this.packMat.uniforms.uMip0!.value = this.radPing[cur]!.texture;
    this.packMat.uniforms.uOriginBrick!.value.set(origin[0], origin[1], origin[2]);
    this.packMat.uniforms.uEnableGather!.value = params.bounces >= 1 ? 1 : 0;
    this.renderer.setRenderTarget(this.packed2D);
    this.renderer.render(this.packScene, this.orthoCam);
  }

  solve(params: ConeTraceSolveParams): void {
    if (this.disposed) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    withRenderState(this.renderer, () => this.executeSolve(params));
    this.lastSolveMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
    this.solveCount += 1;
  }

  getActiveL0Texture(): THREE.Texture {
    return this.radPing[this.activePing]!.texture;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.radPing[0].dispose();
    this.radPing[1].dispose();
    for (const mip of this.mips) mip.dispose();
    this.packed2D.dispose();
    this.quadGeo.dispose();
    disposeWorldPassMaterial(this.mipMat);
    disposeWorldPassMaterial(this.bounceMat);
    disposeWorldPassMaterial(this.packMat);
  }
}
