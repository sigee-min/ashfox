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

export interface TextureRaster {
  background: string;
  /** Explicit background alpha (0 or 255 in binary mode; 0..255 in soft mode). */
  backgroundAlpha: number;
  alphaMode?: 'binary' | 'soft';
  canvasDetails: readonly TextureCanvasDetail[];
  /** Final alpha-only operations, applied after all color paint. */
  alphaMasks?: readonly TextureAlphaMask[];
}

/**
 * Strength of the baked AO in the ORM map's R channel. The single authority for glTF
 * `occlusionTexture.strength` and the preview's `aoMapIntensity`; texture AO lives only in
 * that channel for lit materials, never in the base color.
 */
export const PBR_OCCLUSION_STRENGTH = 1;

export interface TexturePbrMapRaster {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface TexturePbrMaterial {
  readonly roughness: number;
  readonly metallic: number;
  /** Synthesized sRGB RGBA8 BaseColor raster for procedural structure atlases. */
  readonly baseColor?: TexturePbrMapRaster;
  /** Synthesized ORMH raster (R=AO, G=roughness, B=metallic, A=height). */
  readonly metallicRoughness?: TexturePbrMapRaster;
  /** Synthesized OpenGL/glTF tangent-space normal raster (RGB around 128,128,255). */
  readonly normal?: TexturePbrMapRaster;
  /** Optional base64-encoded PNG fallbacks (lazily populated for preview bridges or JSON fixtures). */
  readonly baseColorPngBase64?: string;
  readonly metallicRoughnessPngBase64?: string;
  readonly normalPngBase64?: string;
  /** Optional glTF normalTexture.scale multiplier (defaults to 1 when omitted). */
  readonly normalScale?: number;
}

export interface TextureAsset {
  id: AssetId;
  name: string;
  width: number;
  height: number;
  source: BlobRef;
  visible: boolean;
  sampling: 'nearest' | 'linear';
  colorSpace: 'srgb' | 'linear';
  renderMode: 'default' | 'emissive' | 'additive' | 'layered';
  renderSides: 'auto' | 'front' | 'double';
  /** Explicit source raster; generated atlases are not a document mode. */
  atlasMode?: 'preserve';
  /**
   * Compiler-packed atlas of distinct tiles whose gutters cannot survive a mip chain; its
   * samplers stay single-level. Not a document field.
   */
  packedAtlas?: true;
  pbrChannel?: 'color' | 'normal' | 'height' | 'mer';
  pbr?: TexturePbrMaterial;
  raster?: TextureRaster;
  metadata?: Readonly<Record<string, string | number | boolean>>;
}
