import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import { type ExposureMode, type PostTargetDescriptor, planPostTargets } from '../../spec/post';

export interface PostFrameStats {
  readonly width: number;
  readonly height: number;
  readonly tier: LookQualityTier;
  readonly transientBytes: number;
  readonly budgetBytes: number;
  readonly temporalBytes: number;
  readonly temporalBudgetBytes: number;
  readonly gbufferSwaps: number;
  readonly historyResets: number;
  readonly targetAllocations: number;
  readonly passesExecuted: number;
  readonly jitterIndex: number;
  readonly jitterFrames: number;
  readonly exposureMode: ExposureMode;
  readonly exposureEv: number;
  readonly taaActive: boolean;
}

const formats = {
  hdr: [THREE.RGBAFormat, THREE.HalfFloatType],
  rg: [THREE.RGFormat, THREE.HalfFloatType],
  id: [THREE.RGBAFormat, THREE.UnsignedByteType],
} as const;

function allocate(
  { slot, w, h, colors, depth, nearest }: PostTargetDescriptor,
  shared?: THREE.DepthTexture | null,
) {
  const filter = nearest ? THREE.NearestFilter : THREE.LinearFilter;
  const target = new THREE.WebGLRenderTarget(w, h, {
    count: colors.length,
    minFilter: filter,
    magFilter: filter,
    depthBuffer: Boolean(depth),
    generateMipmaps: false,
  });
  colors.forEach((format, i) => {
    const texture = target.textures[i]!;
    [texture.format, texture.type] = formats[format];
    if (i === 2) texture.minFilter = texture.magFilter = THREE.LinearFilter;
  });
  if (depth && slot !== 'gbuffer')
    target.depthTexture = shared ?? new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  return target;
}

/** Pooled render targets for Look C post-processing (SSR writes into history ping-pong). */
export class PostTargetPool {
  memory = { transientBytes: 0, temporalBytes: 0, budgetBytes: 0, temporalBudgetBytes: 0 };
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
  gtao?: THREE.WebGLRenderTarget;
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

  release(): void {
    // Either half of a shared pair can be the only target initialized by Three.
    const depths = new Set<THREE.DepthTexture>();
    for (const target of this.owned) {
      if (target.depthTexture) {
        depths.add(target.depthTexture);
        target.depthTexture = null;
      }
      target.dispose();
    }
    for (const depth of depths) depth.dispose();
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
      this.gtao =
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
    const plan = planPostTargets(width, height, tier);
    this.release();
    this.width = width;
    this.height = height;
    this.memory = plan.memory;
    try {
      for (const descriptor of plan.targets) {
        const { slot, depth } = descriptor;
        const target = allocate(
          descriptor,
          typeof depth === 'string' ? this[depth]!.depthTexture : null,
        );
        this.owned.push(target);
        if (slot === 'bloomUp' || slot === 'bloomDown' || slot === 'lumaMips')
          this[slot].push(target);
        else this[slot] = target;
      }
      if (this.taaHistoryB) this.scene = this.taaHistoryB;
    } catch (err) {
      this.release();
      throw err;
    }
    return true;
  }

  // GTAO blur and screen lighting both finish with this scratch space before
  // lighting writes sceneLit or bloom starts downsampling the composed scene.
  get lightingScratch() {
    return this.gbuffer!.width === this.width && this.gbuffer!.height === this.height
      ? this.sceneLit!
      : this.bloomDown[0]!;
  }

  swapObjectIds(): void {
    const tmp = this.currObjectId;
    this.currObjectId = this.prevObjectId;
    this.prevObjectId = tmp;
  }
}
