import type { surfaceFlags } from '../project/world/surfaceFlags';
import type { ReadonlyUint8Array } from '../readonlyBuffer';
import type { AssetId, EntityId } from './identity';

export interface BlobRef {
  bucket: string;
  key: string;
  contentType: string;
  contentHash: string;
  byteLength?: number;
}

export interface TextureCanvasDetail {
  id: EntityId;
  color: string;
  /** Explicit alpha (0 or 255 in binary mode; 0..255 in soft alphaMode). */
  alpha: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** The colour channel and tone step that painted these texels; absent texels are fixed. */
  paint?: Readonly<{ channel: string; tone: number }>;
}

/**
 * A source-owned binary coverage chart bound to an explicit atlas rectangle.
 * The bits are row-major in the rectangle's canonical (top-left) orientation;
 * the compiler normalizes authored UV winding before storing this record.
 */
export interface TextureAlphaMask {
  id: EntityId;
  x: number;
  y: number;
  width: number;
  height: number;
  bits: string;
}

/** Pixels a packer gave to an island: a rectangle, or the set bits of it in row order. */
export interface TextureUsedArea {
  x: number;
  y: number;
  width: number;
  height: number;
  bits?: string;
}

export interface TextureRaster {
  background: string;
  /** Explicit background alpha (0 or 255 in binary mode; 0..255 in soft mode). */
  backgroundAlpha: number;
  alphaMode?: 'binary' | 'soft';
  canvasDetails: readonly TextureCanvasDetail[];
  /** Final alpha-only operations, applied after all color paint. */
  alphaMasks?: readonly TextureAlphaMask[];
  /** Where the atlas is used; colour outside repeats the nearest used pixel. */
  used?: readonly TextureUsedArea[];
  /** The five authored tones of each colour channel painted here. */
  channels?: Readonly<Record<string, readonly string[]>>;
}

const sealedCanonicalTextureRasters = new WeakSet<object>();

/**
 * Construct and seal a compiler-owned canonical TextureRaster whose inert
 * plain-data ownership is established by engine-core.
 */
export const sealCanonicalTextureRaster = (raster: TextureRaster): TextureRaster => {
  const sealed: TextureRaster = Object.freeze({
    background: raster.background,
    backgroundAlpha: raster.backgroundAlpha,
    ...(raster.alphaMode !== undefined ? { alphaMode: raster.alphaMode } : {}),
    canvasDetails: Object.freeze(
      raster.canvasDetails.map((detail) =>
        Object.freeze({
          id: detail.id,
          color: detail.color,
          alpha: detail.alpha,
          x: detail.x,
          y: detail.y,
          width: detail.width,
          height: detail.height,
          ...(detail.paint && { paint: Object.freeze({ ...detail.paint }) }),
        }),
      ),
    ),
    ...(raster.alphaMasks !== undefined
      ? {
          alphaMasks: Object.freeze(
            raster.alphaMasks.map((mask) =>
              Object.freeze({
                id: mask.id,
                x: mask.x,
                y: mask.y,
                width: mask.width,
                height: mask.height,
                bits: mask.bits,
              }),
            ),
          ),
        }
      : {}),
    ...(raster.used && {
      used: Object.freeze(raster.used.map((area) => Object.freeze({ ...area }))),
    }),
    ...(raster.channels && { channels: Object.freeze({ ...raster.channels }) }),
  });
  sealedCanonicalTextureRasters.add(sealed);
  return sealed;
};

export const isSealedCanonicalTextureRaster = (value: unknown): value is TextureRaster =>
  typeof value === 'object' && value !== null && sealedCanonicalTextureRasters.has(value);

/**
 * Strength of the baked AO in the ORM map's R channel. The single authority for glTF
 * `occlusionTexture.strength` and the preview's `aoMapIntensity`; texture AO lives only in
 * that channel for lit materials, never in the base color.
 */
export const PBR_OCCLUSION_STRENGTH = 1;

export interface TexturePbrMapRaster {
  readonly width: number;
  readonly height: number;
  readonly rgba: ReadonlyUint8Array;
}

export const PBR_MAP_KEYS = ['baseColor', 'metallicRoughness', 'normal'] as const;
export type TextureMapRole = (typeof PBR_MAP_KEYS)[number];

export interface TexturePbrMaterial {
  /** Physical height represented by ORMH alpha 1. */
  readonly pomDepthM?: number;
  readonly roughness: number;
  readonly metallic: number;
  /** Synthesized sRGB RGBA8 BaseColor raster for procedural structure atlases. */
  readonly baseColor?: TexturePbrMapRaster;
  /** Synthesized ORMH raster (R=AO, G=roughness, B=metallic, A=height). */
  readonly metallicRoughness?: TexturePbrMapRaster;
  /** Synthesized OpenGL/glTF tangent-space normal raster (RGB around 128,128,255). */
  readonly normal?: TexturePbrMapRaster;
  /** Optional glTF normalTexture.scale multiplier (defaults to 1 when omitted). */
  readonly normalScale?: number;
}

export interface SurfaceTile {
  /** Name of the surface the tile was baked from. */
  readonly surface: string;
  readonly rect: readonly [number, number, number, number];
  readonly layer: import('../../../library/sdk/spec/surface').SurfaceLayer &
    Readonly<Record<keyof typeof surfaceFlags.fields, boolean>>;
}

export interface TextureAsset {
  readonly paneOptics?: {
    readonly ior: number;
    readonly albedo: readonly number[];
    readonly roughness: number;
  };
  readonly surfaceTiles?: readonly SurfaceTile[];
  readonly materialEffects?: import('../../../library/sdk/spec/materialEffects').MaterialPreset;
  id: AssetId;
  name: string;
  width: number;
  height: number;
  source: BlobRef;
  visible: boolean;
  sampling: 'nearest' | 'linear';
  colorSpace: 'srgb' | 'linear';
  renderMode: 'default' | 'emissive' | 'additive' | 'layered';
  emissionOnly?: number;
  renderSides: 'auto' | 'front' | 'double';
  /**
   * Compiler-packed atlas of distinct tiles whose gutters cannot survive a mip chain; its
   * samplers stay single-level. Not a document field.
   */
  packedAtlas?: true;
  pbr?: TexturePbrMaterial;
  raster?: TextureRaster;
  metadata?: Readonly<Record<string, string | number | boolean>>;
}
