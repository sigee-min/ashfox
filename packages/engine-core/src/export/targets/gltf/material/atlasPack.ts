import type { TextureFilter } from '../../../../model/textureFilter';
import type { PackedAtlasLayout } from '../../../../textures/atlas/contract';
import { packShelfAtlas } from '../../../../textures/atlas/pack';
import { exactByteLength } from '../../../../textures/limits';
import { fillUnused } from '../../../../textures/procedural/cutout';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { sealCanonicalRgba } from '../../../../textures/textureRecipe/raster';
import type { GltfImage, GltfSampler, GltfTexture, MegaAtlasRect } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';

export type { MegaAtlasRect };

const DEFAULT_UV_INSET_TEXELS = 1 / 16;
const LINEAR_UV_INSET_TEXELS = 0.5;

/** Return the sub-texel UV safety inset width for the given texture sampling mode. */
export const uvInsetTexelsFor = (sampling: 'nearest' | 'linear'): number =>
  sampling === 'linear' ? LINEAR_UV_INSET_TEXELS : DEFAULT_UV_INSET_TEXELS;

const uvBounds = (
  uvs: readonly number[],
): Readonly<{ minU: number; maxU: number; minV: number; maxV: number }> => {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i]!;
    const v = uvs[i + 1]!;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  return { minU, maxU, minV, maxV };
};

/**
 * Inset normalized [0, 1] chart UVs strictly inward by a sub-texel safety margin
 * so GPU boundary sampling never steps across chart borders while preserving crisp texels.
 */
export const insetChartUvs = (
  uvs: readonly number[] | undefined,
  texWidth: number,
  texHeight: number,
  insetTexels = DEFAULT_UV_INSET_TEXELS,
): number[] | undefined => {
  if (!uvs || uvs.length < 2 || texWidth <= 0 || texHeight <= 0 || insetTexels <= 0) {
    return uvs ? [...uvs] : undefined;
  }
  const { minU, maxU, minV, maxV } = uvBounds(uvs);
  if (minU < -1e-4 || minV < -1e-4 || maxU > 1 + 1e-4 || maxV > 1 + 1e-4) {
    return [...uvs];
  }
  const uSpan = maxU - minU;
  const vSpan = maxV - minV;
  const du = uSpan > 0 ? Math.min(insetTexels / texWidth, uSpan * 0.25) : 0;
  const dv = vSpan > 0 ? Math.min(insetTexels / texHeight, vSpan * 0.25) : 0;
  const out = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    out[i] = uSpan > 0 ? minU + du + ((uvs[i]! - minU) / uSpan) * (uSpan - 2 * du) : uvs[i]!;
    out[i + 1] =
      vSpan > 0 ? minV + dv + ((uvs[i + 1]! - minV) / vSpan) * (vSpan - 2 * dv) : uvs[i + 1]!;
  }
  return out;
};

/** Deduplicate glTF samplers by the shared texture filter authority (repeat wrapping). */
export const ensureGltfSampler = (samplers: GltfSampler[], filter: TextureFilter): number => {
  const hit = samplers.findIndex(
    (s) =>
      s.magFilter === filter.magFilter &&
      s.minFilter === filter.minFilter &&
      s.wrapS === 10497 &&
      s.wrapT === 10497,
  );
  if (hit >= 0) return hit;
  return (
    samplers.push({
      magFilter: filter.magFilter,
      minFilter: filter.minFilter,
      wrapS: 10497,
      wrapT: 10497,
    }) - 1
  );
};

/** Remap normalized [0, 1] UVs into a packed mega-atlas sub-rect. */
export const remapUvsByRect = (
  uvs: readonly number[] | undefined,
  rect: MegaAtlasRect | undefined,
): number[] | undefined => {
  if (!uvs || !rect) return uvs ? [...uvs] : undefined;
  const out = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    out[i] = rect.u0 + uvs[i]! * rect.uSpan;
    out[i + 1] = rect.v0 + uvs[i + 1]! * rect.vSpan;
  }
  return out;
};

interface AtlasPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Copy an RGBA buffer into a target atlas rect with clamped border bleed padding. */
export const blitPaddedRgba = (
  dst: Uint8Array,
  dstW: number,
  src: ArrayLike<number>,
  srcW: number,
  srcH: number,
  px: number,
  py: number,
  pad: number,
  forceOpaqueAlpha: boolean,
): void => {
  copyAtlasMap(
    dst,
    dstW,
    src,
    srcW,
    srcH,
    { x: px, y: py, width: srcW, height: srcH },
    pad,
    forceOpaqueAlpha,
  );
};

// Apply the same nearest-neighbour mapping to model and structure maps. Clamp
// in destination space so padding duplicates the last sampled texel when shrinking.
const copyAtlasMap = (
  dst: Uint8Array,
  dstW: number,
  src: ArrayLike<number>,
  srcW: number,
  srcH: number,
  { x: px, y: py, width, height }: AtlasPlacement,
  pad: number,
  forceOpaqueAlpha: boolean,
): void => {
  for (let dy = -pad; dy < height + pad; dy += 1) {
    const sy = Math.floor((Math.max(0, Math.min(height - 1, dy)) * srcH) / height);
    const dstRow = (py + dy) * dstW;
    const srcRow = sy * srcW;
    for (let dx = -pad; dx < width + pad; dx += 1) {
      const sx = Math.floor((Math.max(0, Math.min(width - 1, dx)) * srcW) / width);
      const si = (srcRow + sx) * 4;
      const di = (dstRow + px + dx) * 4;
      dst[di] = src[si]!;
      dst[di + 1] = src[si + 1]!;
      dst[di + 2] = src[si + 2]!;
      dst[di + 3] = forceOpaqueAlpha ? 255 : src[si + 3]!;
    }
  }
};

/** Fill a target atlas rect (plus bleed border) with a constant RGBA value. */
const fillPaddedSolidRgba = (
  dst: Uint8Array,
  dstW: number,
  w: number,
  h: number,
  px: number,
  py: number,
  pad: number,
  rgba: readonly [number, number, number, number],
): void => {
  for (let dy = -pad; dy < h + pad; dy += 1) {
    const dstRow = (py + dy) * dstW;
    for (let dx = -pad; dx < w + pad; dx += 1) {
      const di = (dstRow + px + dx) * 4;
      dst[di] = rgba[0];
      dst[di + 1] = rgba[1];
      dst[di + 2] = rgba[2];
      dst[di + 3] = rgba[3];
    }
  }
};

/** Consume a finished RGBA8 page synchronously. No raster or writable alias escapes. */
export const encodeAtlasPng = (width: number, height: number, bytes: Uint8Array): Uint8Array => {
  if (exactByteLength(bytes) !== width * height * 4) {
    throw new RangeError('Atlas pixels must contain exactly four bytes per texel.');
  }
  return encodeCanonicalPng({ width, height, rgba: sealCanonicalRgba(bytes) });
};

/** Blit an auxiliary atlas channel image or fill with a solid fallback RGBA value. */
export const blitAtlasAuxChannel = (
  dst: Uint8Array,
  atlasW: number,
  src:
    | { readonly width: number; readonly height: number; readonly rgba: ArrayLike<number> }
    | undefined,
  p: AtlasPlacement,
  pad: number,
  fallback: readonly [number, number, number, number],
): void => {
  if (src) copyAtlasMap(dst, atlasW, src.rgba, src.width, src.height, p, pad, false);
  else fillPaddedSolidRgba(dst, atlasW, p.width, p.height, p.x, p.y, pad, fallback);
};

interface AtlasChannelRaster {
  readonly width: number;
  readonly height: number;
  readonly rgba: ArrayLike<number>;
}

interface AtlasPageEntry {
  readonly id: string;
  readonly base: ArrayLike<number>;
  readonly mr?: AtlasChannelRaster;
  readonly normal?: AtlasChannelRaster;
  readonly roughness: number;
  readonly metallic: number;
  readonly forceOpaqueAlpha?: boolean;
  readonly mrAlphaFallback?: number;
  readonly mrAlphaScale?: number;
  readonly emits?: boolean;
}

export interface PbrChannelPngs {
  readonly basePng: Uint8Array;
  readonly mrPng?: Uint8Array;
  readonly normalPng?: Uint8Array;
  readonly emissionPng?: Uint8Array;
}

interface AssembledAtlasPage extends PbrChannelPngs {
  readonly rects: ReadonlyMap<string, MegaAtlasRect>;
}

const allocAtlasPage = (w: number, h: number, opaque: boolean): Uint8Array => {
  const rgba = new Uint8Array(w * h * 4);
  if (opaque) for (let a = 3; a < rgba.length; a += 4) rgba[a] = 255;
  return rgba;
};

const scalePaddedAlpha = (
  rgba: Uint8Array,
  atlasW: number,
  p: AtlasPlacement,
  pad: number,
  scale: number,
): void => {
  for (let y = p.y - pad; y < p.y + p.height + pad; y += 1) {
    for (let x = p.x - pad; x < p.x + p.width + pad; x += 1) {
      const a = (y * atlasW + x) * 4 + 3;
      // Alpha is height (255 = the face), so the shared depth scales the drop below it.
      rgba[a] = 255 - Math.round((255 - rgba[a]!) * scale);
    }
  }
};

const hasDifferingScalarPbr = (entries: readonly AtlasPageEntry[]): boolean => {
  const repR = entries[0]!.roughness;
  const repM = entries[0]!.metallic;
  return entries.some(
    (e) => Math.abs(e.roughness - repR) > 1e-4 || Math.abs(e.metallic - repM) > 1e-4,
  );
};

const blitPageEntry = (
  entry: AtlasPageEntry,
  p: AtlasPlacement,
  w: number,
  pad: number,
  baseRgba: Uint8Array,
  mrRgba: Uint8Array | undefined,
  normRgba: Uint8Array | undefined,
  emissionRgba: Uint8Array | undefined,
): void => {
  blitPaddedRgba(
    baseRgba,
    w,
    entry.base,
    p.width,
    p.height,
    p.x,
    p.y,
    pad,
    !!entry.forceOpaqueAlpha,
  );
  if (emissionRgba && entry.emits) {
    blitPaddedRgba(emissionRgba, w, entry.base, p.width, p.height, p.x, p.y, pad, true);
  }
  if (mrRgba) {
    blitAtlasAuxChannel(mrRgba, w, entry.mr, p, pad, [
      255,
      Math.round(entry.roughness * 255),
      Math.round(entry.metallic * 255),
      entry.mrAlphaFallback ?? 255,
    ]);
    if (entry.mrAlphaScale !== undefined) scalePaddedAlpha(mrRgba, w, p, pad, entry.mrAlphaScale);
  }
  if (normRgba) blitAtlasAuxChannel(normRgba, w, entry.normal, p, pad, [128, 128, 255, 255]);
};

/** Assemble padded baseColor, optional MR, normal, and emission PNG pages for a packed layout. */
export const assembleAtlasPage = (
  layout: PackedAtlasLayout,
  entries: readonly AtlasPageEntry[],
  pad: number,
  options?: { readonly emitEmission?: boolean; readonly opaqueFillOnEmission?: boolean },
): AssembledAtlasPage => {
  const { width: w, height: h } = layout;
  const hasEmission = Boolean(options?.emitEmission && entries.some((e) => e.emits));
  const opaqueFill = Boolean(options?.opaqueFillOnEmission && hasEmission);
  const baseRgba = allocAtlasPage(w, h, opaqueFill);
  const mrRgba =
    entries.some((e) => e.mr !== undefined) || hasDifferingScalarPbr(entries)
      ? new Uint8Array(w * h * 4)
      : undefined;
  const normRgba = entries.some((e) => e.normal !== undefined)
    ? allocAtlasPage(w, h, opaqueFill)
    : undefined;
  const emissionRgba = hasEmission ? new Uint8Array(w * h * 4) : undefined;
  const rects = new Map<string, MegaAtlasRect>();
  const used: AtlasPlacement[] = [];
  for (const entry of entries) {
    const p = layout.placements.get(entry.id)!;
    const [x, y] = [p.x - pad, p.y - pad];
    used.push({ x, y, width: p.width + pad * 2, height: p.height + pad * 2 });
    rects.set(entry.id, { u0: p.x / w, v0: p.y / h, uSpan: p.width / w, vSpan: p.height / h });
    blitPageEntry(entry, p, w, pad, baseRgba, mrRgba, normRgba, emissionRgba);
  }
  // The ground between islands keeps its alpha in the colour pages.
  fillUnused(baseRgba, w, h, used, 3);
  if (emissionRgba) fillUnused(emissionRgba, w, h, used, 3);
  if (mrRgba) fillUnused(mrRgba, w, h, used, 4);
  if (normRgba) fillUnused(normRgba, w, h, used, 4);
  return {
    rects,
    basePng: encodeAtlasPng(w, h, baseRgba),
    ...(emissionRgba ? { emissionPng: encodeAtlasPng(w, h, emissionRgba) } : {}),
    ...(mrRgba ? { mrPng: encodeAtlasPng(w, h, mrRgba) } : {}),
    ...(normRgba ? { normalPng: encodeAtlasPng(w, h, normRgba) } : {}),
  };
};

interface ShelfPackItem {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

/** Shelf-pack items into padded pages, recursively halving on capacity overflow. */
export const packShelfGroups = <T extends ShelfPackItem>(
  items: readonly T[],
  pad: number,
  minGroupSize = 1,
): {
  readonly packed: readonly { readonly items: readonly T[]; readonly layout: PackedAtlasLayout }[];
  readonly unpacked: readonly T[];
} => {
  const packed: { readonly items: readonly T[]; readonly layout: PackedAtlasLayout }[] = [];
  const unpacked: T[] = [];
  const visit = (group: readonly T[]): void => {
    if (group.length < minGroupSize) {
      unpacked.push(...group);
      return;
    }
    const layout = packShelfAtlas(group, { gutterPx: pad * 2, borderMarginPx: pad, minDim: 1 });
    if (layout) {
      packed.push({ items: group, layout });
      return;
    }
    if (group.length < 2) {
      unpacked.push(...group);
      return;
    }
    const mid = Math.floor(group.length / 2);
    visit(group.slice(0, mid));
    visit(group.slice(mid));
  };
  visit(items);
  return { packed, unpacked };
};

export interface GltfImageTextureSink {
  readonly images: GltfImage[];
  readonly gltfTextures: GltfTexture[];
}

/** Append an encoded image bufferView and glTF texture referencing it. */
export const pushGltfImageTexture = (
  bytes: Uint8Array,
  name: string,
  sampler: number,
  writer: GltfBinaryWriter,
  sink: GltfImageTextureSink,
  mimeType: 'image/png' | 'image/jpeg' = 'image/png',
): number => {
  const source = sink.images.push({ bufferView: writer.addBufferView(bytes), mimeType, name }) - 1;
  return sink.gltfTextures.push({ sampler, source, name }) - 1;
};

/** Publish baseColor and optional emission, metallicRoughness, and normal PNGs to glTF tables. */
export const publishPbrChannelPngs = (
  label: string,
  channels: PbrChannelPngs,
  sampler: number,
  writer: GltfBinaryWriter,
  sink: GltfImageTextureSink,
): {
  readonly baseTexIdx: number;
  readonly emissionTexIdx?: number;
  readonly mrTexIdx?: number;
  readonly normalTexIdx?: number;
} => ({
  baseTexIdx: pushGltfImageTexture(channels.basePng, label, sampler, writer, sink),
  emissionTexIdx: channels.emissionPng
    ? pushGltfImageTexture(channels.emissionPng, `${label}_emission`, sampler, writer, sink)
    : undefined,
  mrTexIdx: channels.mrPng
    ? pushGltfImageTexture(channels.mrPng, `${label}_mr`, sampler, writer, sink)
    : undefined,
  normalTexIdx: channels.normalPng
    ? pushGltfImageTexture(channels.normalPng, `${label}_normal`, sampler, writer, sink)
    : undefined,
});
