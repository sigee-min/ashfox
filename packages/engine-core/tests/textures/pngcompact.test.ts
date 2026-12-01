import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { encodeCanonicalPng } from '../../src';
import { decodePngBase64Rgba } from '../../src/audit/raster/pngDecode';
import { zlibDeflateFixed } from '../../src/textures/textureRecipe/pngDeflate';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';

interface ParsedPng {
  readonly bitDepth: number;
  readonly colorType: number;
  readonly plte?: Uint8Array;
  readonly trns?: Uint8Array;
  readonly idat: Uint8Array;
}

const parse = (png: Uint8Array): ParsedPng => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  let header: Uint8Array | undefined;
  let plte: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') header = data;
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    offset += length + 12;
  }
  assert.ok(header);
  return {
    bitDepth: header[8]!,
    colorType: header[9]!,
    ...(plte ? { plte } : {}),
    ...(trns ? { trns } : {}),
    idat: Buffer.concat(idat),
  };
};

/** Independent reference decoder (zlib + Sub unfilter + MSB-first index unpack). */
const referenceDecode = (png: Uint8Array, width: number, height: number): Uint8Array => {
  const parsed = parse(png);
  const channels = parsed.colorType === 6 ? 4 : parsed.colorType === 2 ? 3 : 1;
  const rowBytes = Math.ceil((width * channels * parsed.bitDepth) / 8);
  const bpp = Math.max(1, (channels * parsed.bitDepth) / 8);
  const raw = inflateSync(parsed.idat);
  assert.equal(raw.length, (rowBytes + 1) * height);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    assert.equal(raw[y * (rowBytes + 1)], 1, 'Canonical PNG scanlines must use Filter-1 Sub');
    const row = new Uint8Array(rowBytes);
    for (let x = 0; x < rowBytes; x += 1) {
      row[x] = (raw[y * (rowBytes + 1) + 1 + x]! + (x >= bpp ? row[x - bpp]! : 0)) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      const out = (y * width + x) * 4;
      if (parsed.colorType === 3) {
        const bit = x * parsed.bitDepth;
        const shift = 8 - parsed.bitDepth - (bit % 8);
        const idx = (row[bit >> 3]! >> shift) & ((1 << parsed.bitDepth) - 1);
        assert.ok(idx * 3 < parsed.plte!.length, 'Palette index must stay inside PLTE');
        rgba.set(parsed.plte!.subarray(idx * 3, idx * 3 + 3), out);
        rgba[out + 3] = parsed.trns && idx < parsed.trns.length ? parsed.trns[idx]! : 255;
      } else {
        rgba.set(row.subarray(x * channels, x * channels + 3), out);
        rgba[out + 3] = channels === 4 ? row[x * 4 + 3]! : 255;
      }
    }
  }
  return rgba;
};

const subFilter = (packed: Uint8Array, rowBytes: number, height: number, bpp: number) => {
  const out = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    out[y * (rowBytes + 1)] = 1;
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= bpp ? packed[y * rowBytes + x - bpp]! : 0;
      out[y * (rowBytes + 1) + 1 + x] = (packed[y * rowBytes + x]! - left) & 0xff;
    }
  }
  return out;
};

/** Byte size of the RGBA-32 and (when opaque) RGB-24 alternatives the encoder must beat or tie. */
const truecolorSizes = (rgba: Uint8Array, width: number, height: number) => {
  const fileSize = (idat: Uint8Array) => 8 + 25 + 12 + idat.length + 12;
  const rgbaSize = fileSize(zlibDeflateFixed(subFilter(rgba, width * 4, height, 4)));
  const opaque = rgba.every((value, index) => index % 4 !== 3 || value === 255);
  if (!opaque) return { rgbaSize };
  const rgb = Uint8Array.from(
    { length: width * height * 3 },
    (_, i) => rgba[Math.floor(i / 3) * 4 + (i % 3)]!,
  );
  return { rgbaSize, rgbSize: fileSize(zlibDeflateFixed(subFilter(rgb, width * 3, height, 3))) };
};

const roundTrip = (rgba: Uint8Array, width: number, height: number, label: string) => {
  const png = encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba));
  assert.deepEqual(referenceDecode(png, width, height), rgba, `${label}: zlib reference parity`);
  const decoded = decodePngBase64Rgba(Buffer.from(png).toString('base64'));
  assert.ok(decoded, `${label}: repository decoder must accept the PNG`);
  assert.deepEqual(decoded.rgba, rgba, `${label}: repository decoder bit-for-bit parity`);
  const sizes = truecolorSizes(rgba, width, height);
  assert.ok(png.length <= sizes.rgbaSize, `${label}: never larger than RGBA-32`);
  if (sizes.rgbSize !== undefined) assert.ok(png.length <= sizes.rgbSize, `${label}: <= RGB-24`);
  assert.deepEqual(encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba)), png);
  return { png, parsed: parse(png), sizes };
};

/** Pixel-art sprite with `colors` palette entries laid out in blocks; `alpha` marks entry 0. */
const sprite = (size: number, colors: number, alpha: number | null): Uint8Array => {
  const rgba = new Uint8Array(size * size * 4);
  for (let p = 0; p < size * size; p += 1) {
    const x = p % size;
    const y = Math.floor(p / size);
    const entry = (Math.floor(x / 2) + Math.floor(y / 2) * 7) % colors;
    rgba.set([(entry * 37) & 0xff, (entry * 91) & 0xff, (entry * 13 + 40) & 0xff], p * 4);
    rgba[p * 4 + 3] = entry === 0 && alpha !== null ? alpha : 255;
  }
  return rgba;
};

const expectedDepth = (colors: number) =>
  colors <= 2 ? 1 : colors <= 4 ? 2 : colors <= 16 ? 4 : 8;

for (const size of [16, 32, 64]) {
  for (const colors of [2, 4, 12, 200]) {
    for (const alpha of [null, 0, 128]) {
      const label = `${size}x${size} ${colors} colors alpha=${alpha}`;
      const { parsed } = roundTrip(sprite(size, colors, alpha), size, size, label);
      if (parsed.colorType !== 3) continue;
      assert.ok(
        parsed.bitDepth === expectedDepth(colors) || parsed.bitDepth === 8,
        `${label}: packed or 8-bit indexed depth`,
      );
      assert.equal(parsed.plte!.length, colors * 3, `${label}: one PLTE entry per unique color`);
      assert.equal(parsed.trns !== undefined, alpha !== null, `${label}: tRNS iff translucent`);
      if (parsed.trns) assert.equal(parsed.trns[0], alpha, `${label}: tRNS keeps exact alpha`);
    }
  }
}

// Small palette sprites at 32x32+ must leave RGBA-32 behind (former 2048-pixel gate).
for (const size of [32, 64]) {
  const { parsed, png, sizes } = roundTrip(sprite(size, 4, 0), size, size, `${size} gate`);
  assert.equal(parsed.colorType, 3, `${size}x${size} 4-color sprite must be indexed`);
  assert.equal(parsed.bitDepth, 2);
  assert.ok(png.length < sizes.rgbaSize, `${size}x${size} indexed must strictly beat RGBA-32`);
}

// Odd widths exercise sub-byte row padding for every packed depth.
for (const [width, colors] of [
  [13, 2],
  [7, 3],
  [5, 9],
  [3, 1],
] as const) {
  const rgba = new Uint8Array(width * 9 * 4);
  for (let p = 0; p < width * 9; p += 1) {
    rgba.set([(p % colors) * 60, 10, 200, p % colors === 0 ? 0 : 255], p * 4);
  }
  roundTrip(rgba, width, 9, `${width}x9 ${colors} colors`);
}

// Opaque >256-color texture selects RGB-24 and strictly beats RGBA-32.
const gradient = new Uint8Array(64 * 64 * 4);
for (let p = 0; p < 64 * 64; p += 1) {
  gradient.set([p & 0xff, (p >> 4) & 0xff, (p * 7) & 0xff, 255], p * 4);
}
const opaque = roundTrip(gradient, 64, 64, 'opaque gradient');
assert.equal(opaque.parsed.colorType, 2, 'Opaque >256-color texture must use RGB-24');
assert.equal(opaque.parsed.bitDepth, 8);
assert.ok(opaque.png.length < opaque.sizes.rgbaSize);

// >256 colors with translucency keeps RGBA-32.
const translucent = Uint8Array.from(gradient, (value, i) =>
  i % 4 === 3 ? (i >> 2) & 0xff : value,
);
const rgbaFallback = roundTrip(translucent, 64, 64, 'translucent gradient');
assert.equal(rgbaFallback.parsed.colorType, 6, 'Translucent >256-color texture must use RGBA-32');

// Repository decoder fails closed on PNG layouts the canonical encoder never emits.
const sixteenBit = encodeCanonicalPng(createCanonicalTextureRaster(4, 4, gradient.subarray(0, 64)));
const tampered = Uint8Array.from(sixteenBit);
tampered[24] = 16;
assert.equal(decodePngBase64Rgba(Buffer.from(tampered).toString('base64')), null);

console.log('lossless PNG compaction: indexed 1/2/4/8-bit PLTE+tRNS, RGB-24, RGBA-32 parity ok');
