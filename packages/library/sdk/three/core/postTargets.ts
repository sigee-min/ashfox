import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import { LUMA_PYRAMID_SIZES, POST_QUALITY_TIERS } from '../../spec/post';

const makePostTarget = (
  w: number,
  h: number,
  format: THREE.PixelFormat,
  type: THREE.TextureDataType,
  withDepth = false,
  filter: THREE.MagnificationTextureFilter = THREE.LinearFilter,
): THREE.WebGLRenderTarget => {
  const target = new THREE.WebGLRenderTarget(w, h, {
    format,
    type,
    minFilter: filter,
    magFilter: filter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: withDepth,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  if (withDepth) target.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  return target;
};

const makeGbufferTarget = (w: number, h: number): THREE.WebGLRenderTarget => {
  const target = new THREE.WebGLRenderTarget(w, h, {
    count: 4,
    format: THREE.RGBAFormat,
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  // Slot 0: depthNormal (RGBA16F), Slot 1: material (RGBA8), Slot 2: emissive (RGBA16F), Slot 3: velocity (RGBA16F).
  target.textures[1]!.type = THREE.UnsignedByteType;
  target.textures[2]!.minFilter = THREE.LinearFilter;
  target.textures[2]!.magFilter = THREE.LinearFilter;
  return target;
};

/** Pooled render targets for Look C post-processing (SSR writes into history ping-pong). */
export class PostTargetPool {
  width = 0;
  height = 0;
  scene?: THREE.WebGLRenderTarget;
  sceneLit?: THREE.WebGLRenderTarget;
  gbuffer?: THREE.WebGLRenderTarget;
  prevDepthNormal?: THREE.WebGLRenderTarget;
  currObjectId?: THREE.WebGLRenderTarget;
  prevObjectId?: THREE.WebGLRenderTarget;
  resolvedVelocity?: THREE.WebGLRenderTarget;
  screenLightA?: THREE.WebGLRenderTarget;
  screenLightB?: THREE.WebGLRenderTarget;
  screenLightScratch?: THREE.WebGLRenderTarget;
  gtaoA?: THREE.WebGLRenderTarget;
  gtaoB?: THREE.WebGLRenderTarget;
  historyA?: THREE.WebGLRenderTarget;
  historyB?: THREE.WebGLRenderTarget;
  taaHistoryA?: THREE.WebGLRenderTarget;
  taaHistoryB?: THREE.WebGLRenderTarget;
  lumaMips: THREE.WebGLRenderTarget[] = [];
  exposureA?: THREE.WebGLRenderTarget;
  exposureB?: THREE.WebGLRenderTarget;
  bloomDown: THREE.WebGLRenderTarget[] = [];
  bloomUp: THREE.WebGLRenderTarget[] = [];
  private readonly owned: THREE.WebGLRenderTarget[] = [];

  private track(target: THREE.WebGLRenderTarget): THREE.WebGLRenderTarget {
    this.owned.push(target);
    return target;
  }

  release(): void {
    for (let i = 0; i < this.owned.length; i += 1) this.owned[i]!.dispose();
    this.owned.length = 0;
    this.lumaMips.length = 0;
    this.bloomDown.length = 0;
    this.bloomUp.length = 0;
    this.scene =
      this.sceneLit =
      this.gbuffer =
      this.prevDepthNormal =
      this.currObjectId =
      this.prevObjectId =
      this.resolvedVelocity =
      this.screenLightA =
      this.screenLightB =
      this.screenLightScratch =
      this.gtaoA =
      this.gtaoB =
      this.historyA =
      this.historyB =
      this.taaHistoryA =
      this.taaHistoryB =
      this.exposureA =
      this.exposureB =
        undefined;
  }

  ensure(width: number, height: number, tier: LookQualityTier): boolean {
    if (this.width === width && this.height === height && this.scene) return false;
    this.release();
    this.width = width;
    this.height = height;
    const spec = POST_QUALITY_TIERS[tier];
    const rgba = THREE.RGBAFormat;
    const rg = THREE.RGFormat;
    const hf = THREE.HalfFloatType;
    try {
      this.scene = this.track(makePostTarget(width, height, rgba, hf, true));
      if (!spec.enabled) return true;

      const sw = Math.max(1, Math.floor(width * spec.ssrScale));
      const sh = Math.max(1, Math.floor(height * spec.ssrScale));
      this.sceneLit = this.track(makePostTarget(width, height, rgba, hf));
      this.gbuffer = this.track(makeGbufferTarget(sw, sh));
      this.prevDepthNormal = this.track(
        makePostTarget(sw, sh, rgba, hf, false, THREE.NearestFilter),
      );
      this.currObjectId = this.track(
        makePostTarget(sw, sh, rgba, THREE.UnsignedByteType, true, THREE.NearestFilter),
      );
      this.prevObjectId = this.track(
        makePostTarget(sw, sh, rgba, THREE.UnsignedByteType, true, THREE.NearestFilter),
      );
      this.resolvedVelocity = this.track(
        makePostTarget(sw, sh, rgba, hf, false, THREE.NearestFilter),
      );
      this.screenLightA = this.track(makePostTarget(sw, sh, rgba, hf));
      this.screenLightB = this.track(makePostTarget(sw, sh, rgba, hf));
      this.screenLightScratch = this.track(makePostTarget(sw, sh, rgba, hf));
      this.gtaoA = this.track(makePostTarget(sw, sh, rg, hf));
      this.gtaoB = this.track(makePostTarget(sw, sh, rg, hf));
      this.historyA = this.track(makePostTarget(sw, sh, rgba, hf));
      this.historyB = this.track(makePostTarget(sw, sh, rgba, hf));
      this.taaHistoryA = this.track(makePostTarget(width, height, rgba, hf));
      this.taaHistoryB = this.track(makePostTarget(width, height, rgba, hf));
      for (let i = 0; i < LUMA_PYRAMID_SIZES.length - 1; i += 1) {
        const dim = LUMA_PYRAMID_SIZES[i]!;
        this.lumaMips.push(this.track(makePostTarget(dim, dim, rg, hf)));
      }
      this.exposureA = this.track(makePostTarget(1, 1, rgba, hf, false, THREE.NearestFilter));
      this.exposureB = this.track(makePostTarget(1, 1, rgba, hf, false, THREE.NearestFilter));

      let bw = Math.max(1, Math.floor(width * 0.5));
      let bh = Math.max(1, Math.floor(height * 0.5));
      for (let i = 0; i < spec.bloomMips; i += 1) {
        this.bloomDown.push(this.track(makePostTarget(bw, bh, rgba, hf)));
        this.bloomUp.push(this.track(makePostTarget(bw, bh, rgba, hf)));
        if (bw <= 4 || bh <= 4) break;
        bw = Math.max(1, Math.floor(bw * 0.5));
        bh = Math.max(1, Math.floor(bh * 0.5));
      }
    } catch (err) {
      this.release();
      throw err;
    }
    return true;
  }

  swapObjectIds(): void {
    const tmp = this.currObjectId;
    this.currObjectId = this.prevObjectId;
    this.prevObjectId = tmp;
  }
}
