import { encodeUtf8 } from '@ashfox/internal-contracts';
import { canonicalJsonString } from '../../canonicalJson';
import {
  SPRITE_POLICY,
  SpriteInputError,
  type SpriteDocument,
} from '../../project/sprite/contract';
import { readSpriteDocument } from '../../project/sprite/read';
import { locateInputDetail } from '../../project/source/spans';
import { sha256ByteDigest } from '../../provenance/digest';
import { assertTextureDimensions } from '../../textures/limits';
import { encodeCanonicalPng } from '../../textures/textureRecipe/png';
import {
  assertCanonicalTextureRaster,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import type { SpriteBuild, SpriteProduct } from './contract';
import { buildMaterialRamps } from './ramp';
import { paintSpriteStages } from './paint';
import { bleedTransparentRgb, createCanonicalRaster } from './raster';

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

const coverage = (bytes: Uint8Array, total: number) => {
  const positions: number[] = [];
  const colors = new Set<string>();
  for (let i = 0; i < total; i += 1) {
    if (bytes[i * 4 + 3]) {
      positions.push(i);
      colors.add(`${bytes[i * 4]},${bytes[i * 4 + 1]},${bytes[i * 4 + 2]}`);
    }
  }
  return { positions, colors };
};

const boundsOf = (
  positions: readonly number[],
  width: number,
): readonly [number, number, number, number] => {
  let minX = width;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0; i < positions.length; i += 1) {
    const pos = positions[i]!;
    const x = pos % width;
    const y = Math.floor(pos / width);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return Object.freeze([minX, minY, maxX + 1, maxY + 1]);
};

const spriteProductHash = (width: number, height: number, bytes: Uint8Array): string =>
  sha256ByteDigest(
    encodeUtf8(`{"height":${height},"kind":"sprite","rgba":[${bytes.join(',')}],"width":${width}}`),
  );

export const compileSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteBuild => {
  try {
    const doc: SpriteDocument = readSpriteDocument(raw, file);
    const [width, height] = doc.item.canvas;
    const sourceHash = digest(doc);
    const ramps = buildMaterialRamps(doc.materials);
    const painted = paintSpriteStages(doc, ramps);
    // Shipped texels carry bleed RGB under alpha 0 so filtered edges never darken.
    const final = { ...painted.final, raster: bleedTransparentRgb(painted.final.raster) };
    const bytes = final.raster.rgba.copy();
    const { positions, colors } = coverage(bytes, width * height);
    if (!positions.length) {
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
      ...(doc.item.slice ? { nineSlice: doc.item.slice } : {}),
      ...final,
      png,
      stages: painted.stages,
      receipt: Object.freeze({
        id: doc.item.id,
        profile: doc.item.profile,
        sourceHash,
        closureHash: sourceHash,
        policy: SPRITE_POLICY,
        buildKey: digest({ closureHash: sourceHash, policy: SPRITE_POLICY }),
        productHash: spriteProductHash(width, height, bytes),
        pngHash: sha256ByteDigest(png),
        width,
        height,
        colors: colors.size,
        bounds: boundsOf(positions, width),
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
      const r = src[sourceOffset]!;
      const g = src[sourceOffset + 1]!;
      const b = src[sourceOffset + 2]!;
      const a = src[sourceOffset + 3]!;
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
