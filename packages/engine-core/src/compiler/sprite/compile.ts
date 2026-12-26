import { encodeUtf8 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import { locateInputDetail } from '../../project/source/spans';
import { SPRITE_POLICY, SpriteInputError } from '../../project/sprite/contract';
import { readSpriteDocument } from '../../project/sprite/read';
import { sha256ByteDigest, sha256Utf8ChunksDigest } from '../../provenance/digest';
import { assertTextureDimensions } from '../../textures/limits';
import { encodeCanonicalPng } from '../../textures/textureRecipe/png';
import {
  assertCanonicalTextureRaster,
  canonicalRgbaBackingBuffer,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import type { SpriteBuild, SpriteProduct } from './contract';
import { rasterizeIndexed } from './rasterIndexed';
import { bleedTransparentRgb, createCanonicalRaster, isVisibleSpriteAlphaByte } from './raster';

const SPRITE_HASH_CHUNK_BYTES = 1024;

// --- Public sprite document compilation and preview scaling ---

const normalizeHexColors = (v: unknown): unknown => {
  if (typeof v === 'string' && /^#[0-9a-f]{6}$/iu.test(v)) return v.toUpperCase();
  if (Array.isArray(v)) return v.map(normalizeHexColors);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, value]) => value !== undefined)
        .map(([k, value]) => [k, normalizeHexColors(value)]),
    );
  }
  return v;
};

const digest = (v: unknown): string =>
  sha256ByteDigest(encodeUtf8(canonicalJsonString(normalizeHexColors(v))));

function* spriteProductJson(
  width: number,
  height: number,
  bytes: Uint8Array,
): IterableIterator<string> {
  yield `{"height":${height},"kind":"sprite","rgba":[`;
  for (let offset = 0; offset < bytes.length; offset += SPRITE_HASH_CHUNK_BYTES) {
    if (offset > 0) yield ',';
    yield bytes.subarray(offset, offset + SPRITE_HASH_CHUNK_BYTES).join(',');
  }
  yield `],"width":${width}}`;
}

const summarizeReceiptCoverage = (bytes: Uint8Array, width: number, height: number) => {
  const colors = new Set<number>();
  const samples = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let visible = 0;
  let [minX, minY, maxX, maxY] = [width, height, -1, -1];
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const o = row + x * 4;
      if (!isVisibleSpriteAlphaByte(bytes[o + 3]!)) continue;
      visible += 1;
      colors.add(samples.getUint32(o));
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return {
    visible,
    colors: colors.size,
    bounds: Object.freeze(
      visible === 0 ? [0, 0, 0, 0] : [minX, minY, maxX + 1, maxY + 1],
    ) as readonly [number, number, number, number],
  };
};

export const compileSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteBuild => {
  try {
    const doc = readSpriteDocument(raw, file);
    const [width, height] = doc.item.canvas;
    const sourceHash = digest(doc);
    const painted = rasterizeIndexed(doc, file);
    const final = { ...painted, raster: bleedTransparentRgb(painted.raster) };
    const bytes = canonicalRgbaBackingBuffer(final.raster.rgba) ?? final.raster.rgba.copy();
    const summary = summarizeReceiptCoverage(bytes, width, height);
    if (summary.visible === 0) {
      throw new SpriteInputError({
        code: 'sprite.empty',
        file,
        pointer: '/item',
        expected: 'nonempty output',
        actual: 'transparent sprite',
      });
    }
    const png = encodeCanonicalPng(final.raster);
    const product: SpriteProduct = Object.freeze({
      id: doc.item.id,
      profile: doc.item.profile,
      frames: [
        {
          id: doc.item.id,
          sprite: doc.item.id,
          width,
          height,
          png,
          bounds: summary.bounds,
          pivot: { x: width / 2, y: height / 2 },
          sockets: {},
          hitboxes: [],
          ...(doc.item.slice ? { nineSlice: doc.item.slice } : {}),
        },
      ],
      clips: {},
      ...final,
      png,

      receipt: Object.freeze({
        id: doc.item.id,
        profile: doc.item.profile,
        sourceHash,
        closureHash: sourceHash,
        policy: SPRITE_POLICY,
        buildKey: digest({ closureHash: sourceHash, policy: SPRITE_POLICY }),
        productHash: sha256Utf8ChunksDigest(spriteProductJson(width, height, bytes)),
        pngHash: sha256ByteDigest(png),
        width,
        height,
        colors: summary.colors,
        bounds: summary.bounds,
      }),
    });
    return Object.freeze({ ok: true, sourceHash, products: Object.freeze([product]) });
  } catch (error) {
    if (error instanceof SpriteInputError) {
      return { ok: false, diagnostics: [locateInputDetail(raw, error.detail)] };
    }
    throw error;
  }
};

/** Presentation scaling only. RGBA texels are copied without interpolation. */
export const spritePreviewPng = (raster: CanonicalTextureRaster, scale = 16): Uint8Array => {
  if (!Number.isInteger(scale) || scale < 1 || scale > 32) {
    throw new RangeError('Scale must be 1..32.');
  }
  assertCanonicalTextureRaster(raster);
  const outWidth = raster.width * scale;
  const outHeight = raster.height * scale;
  assertTextureDimensions(outWidth, outHeight, 'Canonical texture');
  const src = raster.rgba.copy();
  const rowBytes = outWidth * 4;
  const rowGroupBytes = rowBytes * scale;
  const out = new Uint8Array(rowBytes * outHeight);
  let sourceOffset = 0;
  for (let row = 0; row < raster.height; row += 1) {
    const rowStart = row * rowGroupBytes;
    let target = rowStart;
    for (let x = 0; x < raster.width; x += 1) {
      const [r, g, b, a] = [
        src[sourceOffset]!,
        src[sourceOffset + 1]!,
        src[sourceOffset + 2]!,
        src[sourceOffset + 3]!,
      ];
      sourceOffset += 4;
      for (let repeat = 0; repeat < scale; repeat += 1) {
        out[target] = r;
        out[target + 1] = g;
        out[target + 2] = b;
        out[target + 3] = a;
        target += 4;
      }
    }
    const rowEnd = rowStart + rowBytes;
    for (let copyTo = rowEnd; copyTo < rowStart + rowGroupBytes; copyTo += rowBytes) {
      out.copyWithin(copyTo, rowStart, rowEnd);
    }
  }
  return encodeCanonicalPng(createCanonicalRaster(outWidth, outHeight, out));
};
