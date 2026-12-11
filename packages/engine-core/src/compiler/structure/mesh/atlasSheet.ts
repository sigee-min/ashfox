import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import {
  sealCanonicalTextureRaster,
  type TextureAsset,
  type TexturePbrMaterial,
  type TextureRaster,
} from '../../../model/texture';
import { sha256ByteDigest } from '../../../provenance/digest';
import { publishReadonly } from '../../../readonlyBuffer';
import type { cachedProceduralStructureTile } from '../../../textures/procedural/structure';
import type { StructureBakedBatch } from '../contract';

type AtlasBatchLayer = StructureBakedBatch['layer'];

const renderModeForLayer = (layer: AtlasBatchLayer): TextureAsset['renderMode'] => {
  if (layer === 'emissive') return 'emissive';
  if (layer === 'translucent') return 'layered';
  return 'default';
};

const renderSidesForLayer = (layer: AtlasBatchLayer): TextureAsset['renderSides'] =>
  layer === 'cutout' || layer === 'translucent' ? 'double' : 'auto';

const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

interface SheetBuffers {
  readonly pomDepthM: number;
  readonly width: number;
  readonly height: number;
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
}

const createSheetBuffers = (
  width: number,
  height: number,
  alpha: 0 | 255,
  pomDepthM: number,
): SheetBuffers => {
  const len = width * height * 4;
  const baseRgba = new Uint8Array(len);
  const mrRgba = new Uint8Array(len);
  const normRgba = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    baseRgba[i + 3] = alpha;
    mrRgba[i] = 255;
    mrRgba[i + 1] = 220;
    mrRgba[i + 3] = 128;
    normRgba[i] = 128;
    normRgba[i + 1] = 128;
    normRgba[i + 2] = 255;
    normRgba[i + 3] = 255;
  }
  return { pomDepthM, width, height, baseRgba, mrRgba, normRgba };
};

const blitSurface = (
  dst: SheetBuffers,
  src: ReturnType<typeof cachedProceduralStructureTile>,
  px0: number,
  py0: number,
  pad: number,
): void => {
  const n = src.size;
  for (let dy = -pad; dy < n + pad; dy += 1) {
    const sy = dy < 0 ? dy + n : dy >= n ? dy - n : dy;
    const dstRow = (py0 + dy) * dst.width;
    const srcRow = sy * n;
    for (let dx = -pad; dx < n + pad; dx += 1) {
      const sx = dx < 0 ? dx + n : dx >= n ? dx - n : dx;
      const si = srcRow + sx;
      const di = (dstRow + px0 + dx) * 4;
      dst.baseRgba[di] = src.rgba[si * 4]!;
      dst.baseRgba[di + 1] = src.rgba[si * 4 + 1]!;
      dst.baseRgba[di + 2] = src.rgba[si * 4 + 2]!;
      dst.baseRgba[di + 3] = src.rgba[si * 4 + 3]!;
      dst.mrRgba[di] = clampByte(src.ao[si]! * 255);
      dst.mrRgba[di + 1] = clampByte(src.roughness[si]! * 255);
      dst.mrRgba[di + 2] = clampByte(src.metallic[si]! * 255);
      dst.mrRgba[di + 3] = clampByte(clamp01(src.height[si]! / dst.pomDepthM) * 255);
      dst.normRgba[di] = packUnit(src.normals[si * 3]!);
      dst.normRgba[di + 1] = packUnit(src.normals[si * 3 + 1]!);
      dst.normRgba[di + 2] = packUnit(src.normals[si * 3 + 2]!);
      dst.normRgba[di + 3] = 255;
    }
  }
};

const encodeSheetAsset = (
  id: string,
  layer: AtlasBatchLayer,
  sheet: SheetBuffers,
  packedAtlas: boolean,
): TextureAsset => {
  const { width, height } = sheet;
  const pbr: TexturePbrMaterial = deepFreeze({
    pomDepthM: sheet.pomDepthM,
    roughness: 1,
    metallic: 1,
    baseColor: { width, height, rgba: publishReadonly(sheet.baseRgba) },
    metallicRoughness: { width, height, rgba: publishReadonly(sheet.mrRgba) },
    normal: { width, height, rgba: publishReadonly(sheet.normRgba) },
  });
  const raster: TextureRaster = sealCanonicalTextureRaster({
    background: '#000000',
    backgroundAlpha: (layer === 'cutout' ? 0 : 255) as 0 | 255,
    canvasDetails: [],
  });
  return {
    id,
    name: id,
    width,
    height,
    source: {
      bucket: 'structure',
      key: `${id}.png`,
      contentType: 'image/png',
      contentHash: sha256ByteDigest(sheet.baseRgba),
      byteLength: sheet.baseRgba.byteLength,
    },
    visible: true,
    sampling: 'nearest',
    colorSpace: 'srgb',
    renderMode: renderModeForLayer(layer),
    renderSides: renderSidesForLayer(layer),
    ...(packedAtlas ? { packedAtlas: true as const } : {}),
    pbr,
    raster,
  };
};

/** Owns the mutable PBR channels until a structure texture asset is published. */
export const createStructureTextureSheet = (
  width: number,
  height: number,
  alpha: 0 | 255,
  pomDepthM: number,
): {
  readonly blit: (
    src: ReturnType<typeof cachedProceduralStructureTile>,
    px0: number,
    py0: number,
    pad: number,
  ) => void;
  readonly encode: (id: string, layer: AtlasBatchLayer, packedAtlas: boolean) => TextureAsset;
} => {
  const sheet = createSheetBuffers(width, height, alpha, pomDepthM);
  return {
    blit: (src, px0, py0, pad) => blitSurface(sheet, src, px0, py0, pad),
    encode: (id, layer, packedAtlas) => encodeSheetAsset(id, layer, sheet, packedAtlas),
  };
};
