import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import {
  type ExposureMode,
  LUMA_PYRAMID_SIZES,
  POST_QUALITY_TIERS,
  TEMPORAL_CAMERA_TIERS,
} from '../../spec/post';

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

// #3032 specifies MiB at 1080p. Preserve that floor and the same bytes per
// drawing-buffer pixel above it. DPR is already included in width and height.
const REFERENCE_PIXELS = 1920 * 1080;
const formats = {
  hdr: [THREE.RGBAFormat, THREE.HalfFloatType, 8],
  rg: [THREE.RGFormat, THREE.HalfFloatType, 4],
  id: [THREE.RGBAFormat, THREE.UnsignedByteType, 4],
} as const;
type Format = keyof typeof formats;
type Slot = Exclude<
  keyof PostTargetPool,
  'width' | 'height' | 'memory' | 'release' | 'ensure' | 'swapObjectIds'
>;
interface Target {
  slot: Slot;
  w: number;
  h: number;
  colors: Format[];
  depth: boolean | 'taaHistoryA' | 'currObjectId';
  nearest: boolean;
}

function layout(width: number, height: number, tier: LookQualityTier) {
  const spec = POST_QUALITY_TIERS[tier];
  const area = width * height;
  if (!Number.isSafeInteger(area) || area <= 0) throw new RangeError('Invalid post target area');
  const scale = Math.max(1, area / REFERENCE_PIXELS);
  const limit = (mb: number) => Math.floor(mb * 2 ** 20 * scale);
  const budgetBytes = limit(spec.transientBudgetMb);
  const temporalBudgetBytes = limit(TEMPORAL_CAMERA_TIERS[tier].extraBudgetMb);
  const targets: Target[] = [];
  let transientBytes = 0;
  let temporalBytes = 0;
  const sw = Math.max(1, Math.floor(width * spec.ssrScale));
  const sh = Math.max(1, Math.floor(height * spec.ssrScale));
  // Mobile has only the mandatory scene source, outside the disabled post pools.
  if (!spec.enabled) {
    targets.push({
      slot: 'scene',
      w: width,
      h: height,
      colors: ['hdr'],
      depth: true,
      nearest: false,
    });
    return { targets, memory: { transientBytes, temporalBytes, budgetBytes, temporalBudgetBytes } };
  }
  function add(
    slot: Slot,
    history: boolean,
    w = sw,
    h = sh,
    colors: Format[] = ['hdr'],
    depth: Target['depth'] = false,
    nearest = false,
  ) {
    targets.push({ slot, w, h, colors, depth, nearest });
    const bytes = w * h * colors.reduce((sum, f) => sum + formats[f][2], 0);
    if (history) temporalBytes += bytes;
    else transientBytes += bytes;
    // ID depth is only used during the ID draw. The two TAA colors share one
    // scene depth attachment, which never carries data between frames.
    if (depth === true) transientBytes += w * h * 4;
  }
  add('taaHistoryA', true, width, height, ['hdr'], true);
  add('taaHistoryB', true, width, height, ['hdr'], 'taaHistoryA');
  add('sceneLit', false, width, height);
  add('gbuffer', false, sw, sh, ['hdr', 'id', 'hdr', 'hdr'], true, true);
  add('prevDepthNormal', true, sw, sh, ['hdr'], false, true);
  add('currObjectId', true, sw, sh, ['id'], true, true);
  add('prevObjectId', true, sw, sh, ['id'], 'currObjectId', true);
  add('resolvedVelocity', false, sw, sh, ['hdr'], false, true);
  for (const slot of ['screenLightA', 'screenLightB', 'historyA', 'historyB'] as const)
    add(slot, true);
  add('screenLightScratch', false);
  for (const slot of ['gtaoA', 'gtaoB'] as const) add(slot, false, sw, sh, ['rg']);
  for (const dim of LUMA_PYRAMID_SIZES.slice(0, -1)) add('lumaMips', false, dim, dim, ['rg']);
  for (const slot of ['exposureA', 'exposureB'] as const)
    add(slot, true, 1, 1, ['hdr'], false, true);
  let w = width,
    h = height;
  for (let i = 0; i < spec.bloomMips; i++) {
    w = Math.max(1, Math.floor(w / 2));
    h = Math.max(1, Math.floor(h / 2));
    add('bloomDown', false, w, h);
    add('bloomUp', false, w, h);
    if (w <= 4 || h <= 4) break;
  }
  if (
    !Number.isSafeInteger(transientBytes) ||
    !Number.isSafeInteger(temporalBytes) ||
    transientBytes > budgetBytes ||
    temporalBytes > temporalBudgetBytes
  )
    throw new RangeError('Post targets exceed the requested tier budget');
  return { targets, memory: { transientBytes, temporalBytes, budgetBytes, temporalBudgetBytes } };
}

function allocate(
  { slot, w, h, colors, depth, nearest }: Target,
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

  release(): void {
    if (this.taaHistoryB) this.taaHistoryB.depthTexture = null;
    if (this.prevObjectId) this.prevObjectId.depthTexture = null;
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
    const plan = layout(width, height, tier);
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

  swapObjectIds(): void {
    const tmp = this.currObjectId;
    this.currObjectId = this.prevObjectId;
    this.prevObjectId = tmp;
  }
}
