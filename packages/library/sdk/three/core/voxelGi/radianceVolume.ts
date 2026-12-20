/**
 * Bounded 3D opacity & linear radiance volume format capability selection and byte accounting.
 * Strictly zero imports from `@ashfox/` or `engine-core`.
 */
import {
  VOXEL_GI_ATLAS_HEIGHT,
  VOXEL_GI_ATLAS_WIDTH,
  VOXEL_GI_MAX_RADIANCE,
  VOXEL_GI_VOL_BYTE_CEILING,
  VOXEL_GI_VOL_DEPTH,
  VOXEL_GI_VOL_HEIGHT,
  VOXEL_GI_VOL_MIP_LEVELS,
  VOXEL_GI_VOL_WIDTH,
  type VoxelGiVolumeFormat,
} from '../../../spec/voxelGi';

export interface VoxelGiFormatSupport {
  readonly format: VoxelGiVolumeFormat;
  readonly isHalfFloat: boolean;
  readonly radianceEncodeScale: number;
  readonly radianceDecodeScale: number;
  readonly estimatedBytes: number;
  readonly byteCeiling: number;
  readonly reason: string;
}

export const voxelGiFormatSupport = (
  format: VoxelGiVolumeFormat,
  isHalfFloat: boolean,
  estimatedBytes: number,
  reason: string,
): VoxelGiFormatSupport => {
  const decodeScale = format === 'rgba8-3d-fallback' ? VOXEL_GI_MAX_RADIANCE : 1;
  return {
    format,
    isHalfFloat,
    radianceEncodeScale: 1 / decodeScale,
    radianceDecodeScale: decodeScale,
    estimatedBytes,
    byteCeiling: VOXEL_GI_VOL_BYTE_CEILING,
    reason,
  };
};

export const clampFiniteRadiance = (v: number, maxRad = VOXEL_GI_MAX_RADIANCE): number => {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return v > maxRad ? maxRad : v;
};

/** Computes total GPU bytes for the 3D volume, mip chain, ping buffer, and packed 2D atlas. */
const estimateVoxelGiVolumeBytes = (isHalfFloat: boolean): number => {
  const radBytesPerTexel = isHalfFloat ? 8 : 4;
  let mipTexels = 0;
  let [w, h, d] = [VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH];
  for (let i = 0; i < VOXEL_GI_VOL_MIP_LEVELS; i += 1) {
    mipTexels += w * h * d;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
    d = Math.max(1, d >> 1);
  }
  const l0Texels = VOXEL_GI_VOL_WIDTH * VOXEL_GI_VOL_HEIGHT * VOXEL_GI_VOL_DEPTH;
  const albedoBytes = l0Texels * 4;
  const baseRadBytes = l0Texels * radBytesPerTexel;
  const pingRadBytes = l0Texels * radBytesPerTexel;
  const mipBytes = mipTexels * radBytesPerTexel;
  const packed2dBytes = VOXEL_GI_ATLAS_WIDTH * VOXEL_GI_ATLAS_HEIGHT * radBytesPerTexel;
  const slotMapBytes = 64 * 16;
  return albedoBytes + baseRadBytes + pingRadBytes + mipBytes + packed2dBytes + slotMapBytes;
};

interface GlLike {
  readonly MAX_3D_TEXTURE_SIZE?: number;
  getExtension?: (name: string) => unknown;
  getParameter?: (pname: number) => unknown;
}

/** Selects the supported 3D volume format under the hard 8 MiB ceiling. */
export const selectVoxelGiFormat = (
  gl: GlLike | null | undefined,
  isWebGL2: boolean,
): VoxelGiFormatSupport => {
  if (!isWebGL2 || !gl?.getParameter || !gl?.getExtension) {
    return voxelGiFormatSupport('disabled', false, 0, 'webgl2-required');
  }
  const max3d = Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE ?? 0x8073) ?? 0);
  const need = Math.max(VOXEL_GI_VOL_WIDTH, VOXEL_GI_VOL_HEIGHT, VOXEL_GI_VOL_DEPTH);
  if (!Number.isFinite(max3d) || max3d < need) {
    return voxelGiFormatSupport('disabled', false, 0, `max-3d-texture-too-small:${max3d}`);
  }
  const hasHalfFloat = Boolean(
    gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'),
  );
  const bytesHalf = estimateVoxelGiVolumeBytes(true);
  if (hasHalfFloat && bytesHalf <= VOXEL_GI_VOL_BYTE_CEILING) {
    return voxelGiFormatSupport('rgba16f-3d', true, bytesHalf, 'ok');
  }
  return voxelGiFormatSupport(
    'rgba8-3d-fallback',
    false,
    estimateVoxelGiVolumeBytes(false),
    hasHalfFloat ? 'byte-ceiling-fallback' : 'no-color-buffer-float',
  );
};

export const volCellIndex = (
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
): number => (z * height + y) * width + x;
