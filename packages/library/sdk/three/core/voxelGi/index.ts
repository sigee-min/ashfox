import { STOCK_QUALITY } from '../../../spec/quality';
/**
 * Resident 3D voxel opacity & linear radiance volume GI pass for Three.js (#3210).
 * Retires the high-tier 2D LPV ping-pong path in favor of opacity-aware 3D mip reduction
 * and multi-bounce cone tracing. Strictly zero imports from `@ashfox/` or `engine-core`.
 */
import * as THREE from 'three';
import {
  VOXEL_GI_ATLAS_HEIGHT,
  VOXEL_GI_ATLAS_WIDTH,
  VOXEL_GI_MAX_BOUNCES,
  VOXEL_GI_VOL_DEPTH,
  VOXEL_GI_VOL_HEIGHT,
  VOXEL_GI_VOL_MIP_LEVELS,
  VOXEL_GI_VOL_WIDTH,
} from '../../../spec/voxelGi';
import type {
  Phase2VoxelGiBrick,
  Phase2VoxelGiChunkDecoder,
  Phase2VoxelGiProducer,
  VoxelGiVolumeDiagnostics,
  VoxelRayEye,
  VoxelRayGridDiagnostics,
} from '../temporalCamera/frame/contracts';
import { VoxelGiConeTracePass } from './coneTrace';
import { VoxelRayGridResidency, decodeVoxelRayChunk, selectVoxelRayTierConfig } from './rayGrid';
import { selectVoxelGiFormat, voxelGiFormatSupport } from './radianceVolume';
import { VoxelGiVolumeResidency, decodeVoxelGiChunk } from './volumeUpload';

type VoxelGiQualityTier = 'balanced' | 'high' | 'ultra';

interface ThreeVoxelGiPass extends Phase2VoxelGiProducer {
  readonly getBrickSlot: (cx: number, cy: number, cz: number) => number | undefined;
  readonly decodeChunk: Phase2VoxelGiChunkDecoder;
  readonly uploadBrick: (brick: Phase2VoxelGiBrick) => number;
  readonly evictBrick: (cx: number, cy: number, cz: number) => boolean;
  readonly getPackedTexture: () => THREE.Texture | null;
  readonly getPackedRadianceDecode: () => number;
  readonly getVolumeDiagnostics: () => VoxelGiVolumeDiagnostics;
  readonly setBounceCount: (bounces: number) => void;
  readonly warmup: () => void;
}

const isRealWebGlRenderer = (renderer: THREE.WebGLRenderer): boolean => {
  const r = renderer as { getContext?: () => unknown; capabilities?: { isWebGL2?: boolean } };
  return typeof r.getContext === 'function' && Boolean(r.capabilities?.isWebGL2);
};

const EMPTY_RAY_DIAGNOSTICS = (tier: VoxelRayGridDiagnostics['tier']): VoxelRayGridDiagnostics => ({
  tier,
  enabled: false,
  maxSteps: 0,
  maxReachM: 0,
  giRays: 0,
  areaShadowRays: 0,
  maxBricks: 0,
  activeBricks: 0,
  emptyBricks: 0,
  pendingBricks: 0,
  outsideBricks: 0,
  unplacedBricks: 0,
  pendingBytes: 0,
  residentBytes: 0,
  dirtyBricksPerFrame: 0,
  lastFrameWrites: 0,
  textureUploadBytes: 0,
  lastTextureUploadBytes: 0,
  originBrick: [0, 0, 0],
  uploadCount: 0,
  peakDirtyBatch: 0,
});

const selectRayForRenderer = (
  renderer: THREE.WebGLRenderer,
  hasGpu: boolean,
  tier: VoxelGiQualityTier,
) =>
  selectVoxelRayTierConfig(
    hasGpu ? (renderer.getContext() as WebGL2RenderingContext) : null,
    hasGpu,
    tier,
  );

const makeRayGrid = (sel: ReturnType<typeof selectRayForRenderer>) =>
  sel.cfg.enabled ? new VoxelRayGridResidency(sel.tier, sel.cfg) : null;

const createRayAccessors = (
  renderer: THREE.WebGLRenderer,
  hasGpu: boolean,
  initialTier: VoxelGiQualityTier,
  isDisposed: () => boolean,
) => {
  let requestedTier = initialTier;
  let raySel = selectRayForRenderer(renderer, hasGpu, initialTier);
  let rayGrid: VoxelRayGridResidency | null = makeRayGrid(raySel);
  return {
    decodeRayChunk: decodeVoxelRayChunk,
    commitRayChunk: (...chunk: Parameters<VoxelRayGridResidency['commitChunk']>) => {
      if (!isDisposed()) rayGrid?.commitChunk(...chunk);
    },
    flushRayBricks: (eye?: VoxelRayEye) => (isDisposed() || !rayGrid ? 0 : rayGrid.flush(eye)),
    unloadRayChunk: (owner: string) =>
      isDisposed() || !rayGrid ? false : rayGrid.unloadChunk(owner),
    markRayRestored: () => {
      if (!isDisposed()) rayGrid?.markRestored();
    },
    syncRayUniforms: (uniforms: Parameters<VoxelRayGridResidency['syncUniforms']>[0]) => {
      if (isDisposed() || !rayGrid) {
        uniforms.uAshfoxRayReady.value = 0;
        return;
      }
      rayGrid.syncUniforms(uniforms);
    },
    getRayDiagnostics: (): VoxelRayGridDiagnostics => ({
      ...(rayGrid?.getDiagnostics() ?? EMPTY_RAY_DIAGNOSTICS(raySel.tier)),
      requestedTier,
      ...(raySel.tier !== requestedTier
        ? { capReason: hasGpu ? ('MAX_3D_TEXTURE_SIZE' as const) : ('WebGL2' as const) }
        : {}),
    }),
    setTier: (next: VoxelGiQualityTier) => {
      requestedTier = next;
      const nextRay = selectRayForRenderer(renderer, hasGpu, next);
      if (nextRay.tier === raySel.tier) return;
      rayGrid?.dispose();
      raySel = nextRay;
      rayGrid = makeRayGrid(raySel);
    },
    dispose: () => {
      rayGrid?.dispose();
      rayGrid = null;
    },
  };
};

function voxelSolveParams(tier: VoxelGiQualityTier, bounceOverride: number | null) {
  const cfg = STOCK_QUALITY[tier].gi;
  const bounces =
    bounceOverride !== null
      ? Math.max(0, Math.min(VOXEL_GI_MAX_BOUNCES, Math.trunc(bounceOverride)))
      : cfg.bounces;
  return { bounces, coneSteps: cfg.coneSteps };
}

/**
 * Creates a bounded WebGL2 3D voxel cone-tracing GI pass (under 8 MiB VRAM ceiling).
 * On non-WebGL2 or stubbed headless test renderers without a GL context, residency and
 * validation remain active without allocating GPU 3D render targets.
 */
export const createThreeVoxelGiPass = (
  renderer: THREE.WebGLRenderer,
  initialTier: VoxelGiQualityTier = 'high',
): ThreeVoxelGiPass => {
  let tier: VoxelGiQualityTier = initialTier;
  let bounceOverride: number | null = null;
  let disposed = false;

  const hasGpu = isRealWebGlRenderer(renderer);
  const support = hasGpu
    ? selectVoxelGiFormat(renderer.getContext() as WebGL2RenderingContext, true)
    : voxelGiFormatSupport('rgba16f-3d', true, 0, 'headless-residency');
  const enabled = support.format !== 'disabled';
  const residency = new VoxelGiVolumeResidency(support.isHalfFloat, support.radianceEncodeScale);
  const coneTrace =
    hasGpu && enabled ? new VoxelGiConeTracePass(renderer, residency, support) : null;
  const ray = createRayAccessors(renderer, hasGpu, initialTier, () => disposed);

  const propagate = (): void => {
    if (disposed || !coneTrace) return;
    residency.consumeDirty();
    coneTrace.solve(voxelSolveParams(tier, bounceOverride));
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    ray.dispose();
    coneTrace?.dispose();
    residency.dispose();
  };

  return {
    atlasWidth: VOXEL_GI_ATLAS_WIDTH,
    atlasHeight: VOXEL_GI_ATLAS_HEIGHT,
    estimatedBytes: support.estimatedBytes,
    activeBrickCount: () => residency.activeBrickCount(),
    getBrickSlot: (cx, cy, cz) => residency.getBrickSlot(cx, cy, cz),
    getTextures: () => {
      const l0 = coneTrace?.getActiveL0Texture() ?? residency.baseRadianceTex;
      return {
        shR: l0,
        shG: l0,
        shB: l0,
        geomOpacity: residency.albedoOpacityTex,
      };
    },
    getPackedTexture: () => (disposed ? null : (coneTrace?.getPackedTexture() ?? null)),
    getPackedRadianceDecode: () => support.radianceDecodeScale,
    getVolumeDiagnostics: () => ({
      format: support.format,
      reason: support.reason,
      width: VOXEL_GI_VOL_WIDTH,
      height: VOXEL_GI_VOL_HEIGHT,
      depth: VOXEL_GI_VOL_DEPTH,
      mipLevels: VOXEL_GI_VOL_MIP_LEVELS,
      bounces: voxelSolveParams(tier, bounceOverride).bounces,
      estimatedBytes: support.estimatedBytes,
      byteCeiling: support.byteCeiling,
      activeBricks: residency.activeBrickCount(),
      lastSolveMs: coneTrace?.getLastSolveMs() ?? 0,
      solveCount: coneTrace?.getSolveCount() ?? 0,
      originBrick: [...residency.getOriginBrick()],
    }),
    decodeChunk: decodeVoxelGiChunk,
    decodeRayChunk: ray.decodeRayChunk,
    commitRayChunk: ray.commitRayChunk,
    flushRayBricks: ray.flushRayBricks,
    unloadRayChunk: ray.unloadRayChunk,
    markRayRestored: ray.markRayRestored,
    syncRayUniforms: ray.syncRayUniforms,
    getRayDiagnostics: ray.getRayDiagnostics,
    uploadBrick: (brick) => (disposed ? -1 : residency.uploadBrick(brick)),
    evictBrick: (cx, cy, cz) => (disposed ? false : residency.evictBrick(cx, cy, cz)),
    propagate,
    setTier: (next) => {
      if (disposed) return;
      tier = next;
      ray.setTier(next);
    },
    setBounceCount: (bounces) => {
      if (disposed) return;
      bounceOverride = bounces;
    },
    warmup: () => {
      // The factory cannot register the pass for teardown until warmup succeeds.
      try {
        coneTrace?.warmup();
      } catch (error) {
        dispose();
        throw error;
      }
    },
    dispose,
  };
};
