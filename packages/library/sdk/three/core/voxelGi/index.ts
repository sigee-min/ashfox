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
  VOXEL_GI_TIERS,
  VOXEL_GI_VOL_DEPTH,
  VOXEL_GI_VOL_HEIGHT,
  VOXEL_GI_VOL_MIP_LEVELS,
  VOXEL_GI_VOL_WIDTH,
  type VoxelGiVolumeFormat,
} from '../../../spec/voxelGi';
import type {
  Phase2VoxelGiBrick,
  Phase2VoxelGiChunkDecoder,
  Phase2VoxelGiProducer,
  VoxelGiVolumeDiagnostics,
} from '../temporalCamera/frame/contracts';
import { VoxelGiConeTracePass } from './coneTrace';
import { selectVoxelGiFormat } from './radianceVolume';
import { VoxelGiVolumeResidency, decodeVoxelGiChunk } from './volumeUpload';

type VoxelGiQualityTier = 'balanced' | 'high' | 'ultra';

interface ThreeVoxelGiPass extends Phase2VoxelGiProducer {
  readonly getBrickSlot: (cx: number, cy: number, cz: number) => number | undefined;
  readonly decodeChunk: Phase2VoxelGiChunkDecoder;
  readonly uploadBrick: (brick: Phase2VoxelGiBrick) => number;
  readonly evictBrick: (cx: number, cy: number, cz: number) => boolean;
  readonly getPackedTexture: () => THREE.Texture | null;
  readonly getVolumeDiagnostics: () => VoxelGiVolumeDiagnostics;
  readonly setBounceCount: (bounces: number) => void;
  readonly warmup: () => void;
}

const isRealWebGlRenderer = (renderer: THREE.WebGLRenderer): boolean => {
  const r = renderer as { getContext?: () => unknown; capabilities?: { isWebGL2?: boolean } };
  return typeof r.getContext === 'function' && Boolean(r.capabilities?.isWebGL2);
};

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
    : {
        format: 'rgba16f-3d' as VoxelGiVolumeFormat,
        isHalfFloat: true,
        radianceScale: 1,
        estimatedBytes: 0,
        byteCeiling: 8 * 1024 * 1024,
        reason: 'headless-residency',
      };
  const enabled = support.format !== 'disabled';
  const residency = new VoxelGiVolumeResidency(support.isHalfFloat);
  const coneTrace =
    hasGpu && enabled ? new VoxelGiConeTracePass(renderer, residency, support.isHalfFloat) : null;

  const resolveParams = () => {
    const cfg = VOXEL_GI_TIERS[tier];
    const bounces =
      bounceOverride !== null
        ? Math.max(0, Math.min(VOXEL_GI_MAX_BOUNCES, Math.trunc(bounceOverride)))
        : cfg.bounces;
    return { bounces, coneSteps: cfg.coneSteps };
  };

  const propagate = (): void => {
    if (disposed || !coneTrace) return;
    residency.consumeDirty();
    coneTrace.solve(resolveParams());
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
    getVolumeDiagnostics: () => ({
      format: support.format,
      reason: support.reason,
      width: VOXEL_GI_VOL_WIDTH,
      height: VOXEL_GI_VOL_HEIGHT,
      depth: VOXEL_GI_VOL_DEPTH,
      mipLevels: VOXEL_GI_VOL_MIP_LEVELS,
      bounces: resolveParams().bounces,
      estimatedBytes: support.estimatedBytes,
      byteCeiling: support.byteCeiling,
      activeBricks: residency.activeBrickCount(),
      lastSolveMs: coneTrace?.getLastSolveMs() ?? 0,
      solveCount: coneTrace?.getSolveCount() ?? 0,
      originBrick: [...residency.getOriginBrick()],
    }),
    decodeChunk: decodeVoxelGiChunk,
    uploadBrick: (brick) => (disposed ? -1 : residency.uploadBrick(brick)),
    evictBrick: (cx, cy, cz) => (disposed ? false : residency.evictBrick(cx, cy, cz)),
    propagate,
    setTier: (next) => {
      if (disposed) return;
      tier = next;
    },
    setBounceCount: (bounces) => {
      if (disposed) return;
      bounceOverride = bounces;
    },
    warmup: () => {
      propagate();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      coneTrace?.dispose();
      residency.dispose();
    },
  };
};
