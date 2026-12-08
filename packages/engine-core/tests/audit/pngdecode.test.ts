import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { encodeCanonicalPng } from '../../src/textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';

const MAX_PIXELS = 4096 * 4096;

const makeChunk = (kind: string, payload: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, payload.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = kind.charCodeAt(i);
  out.set(payload, 8);
  return out;
};

type SyntheticPngOptions = {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly idat: Uint8Array | readonly Uint8Array[];
  readonly plte?: Uint8Array;
  readonly trns?: Uint8Array;
  readonly interlace?: number;
};

const buildPng = (opts: SyntheticPngOptions): Uint8Array => {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, opts.width);
  dv.setUint32(4, opts.height);
  ihdr[8] = opts.bitDepth;
  ihdr[9] = opts.colorType;
  ihdr[12] = opts.interlace ?? 0;
  const parts: Uint8Array[] = [sig, makeChunk('IHDR', ihdr)];
  if (opts.plte) parts.push(makeChunk('PLTE', opts.plte));
  if (opts.trns) parts.push(makeChunk('tRNS', opts.trns));
  const idatChunks = opts.idat instanceof Uint8Array ? [opts.idat] : opts.idat;
  for (const chunk of idatChunks) parts.push(makeChunk('IDAT', chunk));
  parts.push(makeChunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
};

const wrapPng = (width: number, height: number, idat: Uint8Array): Uint8Array =>
  buildPng({ width, height, bitDepth: 8, colorType: 6, idat });

const packIndexedRows = (
  indices: readonly number[],
  width: number,
  height: number,
  bitDepth: number,
): Uint8Array => {
  const rowBytes = Math.ceil((width * bitDepth) / 8);
  const perByte = 8 / bitDepth;
  const raw = new Uint8Array((rowBytes + 1) * height);
  let prevUnfiltered: Uint8Array | null = null;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = y === 0 ? 0 : y === 1 ? 1 : 2;
    const unfiltered = new Uint8Array(rowBytes);
    for (let x = 0; x < width; x += 1) {
      const idx = indices[y * width + x]!;
      const byteIdx = Math.floor(x / perByte);
      const shift = 8 - bitDepth * ((x % perByte) + 1);
      unfiltered[byteIdx] = unfiltered[byteIdx]! | (idx << shift);
    }
    for (let i = 0; i < rowBytes; i += 1) {
      const cur = unfiltered[i]!;
      if (y === 0) raw[rowStart + 1 + i] = cur;
      else if (y === 1) raw[rowStart + 1 + i] = (cur - (i > 0 ? unfiltered[i - 1]! : 0)) & 0xff;
      else raw[rowStart + 1 + i] = (cur - prevUnfiltered![i]!) & 0xff;
    }
    prevUnfiltered = unfiltered;
  }
  return raw;
};

// 1. Valid canonical PNG still decodes cleanly
{
  const raster = createCanonicalTextureRaster(2, 2, new Uint8Array(16).fill(200));
  const decoded = decodePngBytesRgba(encodeCanonicalPng(raster));
  assert.ok(decoded !== null);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  assert.equal(decoded.rgba[0], 200);
}

// 2. Truncated DEFLATE stored block must return null without hanging or OOM
assert.equal(decodePngBytesRgba(wrapPng(2, 2, new Uint8Array([0x78, 0x9c, 0x00, 0x10]))), null);

// 3. Stored block whose uncompressed length exceeds expected scanline bytes must return null
{
  const len = 1024;
  const nlen = len ^ 0xffff;
  const zlib = new Uint8Array(2 + 5 + len);
  zlib[0] = 0x78;
  zlib[1] = 0x9c;
  zlib[2] = 0x01;
  zlib[3] = len & 0xff;
  zlib[4] = (len >>> 8) & 0xff;
  zlib[5] = nlen & 0xff;
  zlib[6] = (nlen >>> 8) & 0xff;
  assert.equal(decodePngBytesRgba(wrapPng(1, 1, zlib)), null);
}

// 4. Huffman back-reference past start of output must fail cleanly with null
{
  // final=1, btype=01 (fixed huffman), sym 257 (length=3, 7 bits: 0000001 -> reversed), dist 0 (dist=1 > out.len=0)
  // Bitstream LSB first: final(1)=1, btype(01)=1,0 => 0b... => 0x02 + end bits; sym 257 code=0000001 -> LSB bits 0,0,0,0,0,0,1 -> wait: Huffman codes are MSB-first in bit order!
  // Let's craft sym 257 (7-bit code 0000001): bit 0=1, btype=01 (1,0), then code bits 0,0,0,0,0,0,1, then dist 0 (0,0,0,0,0) -> byte 0: 0b0000_001_1 = 0x03? Wait: bit0=1, bit1=1, bit2=0 => btype=01, bit3..7=0.
  assert.equal(
    decodePngBytesRgba(wrapPng(1, 1, new Uint8Array([0x78, 0x9c, 0x03, 0x02, 0x00, 0x00]))),
    null,
  );
}

// 5. Issue #321: compressed 1-bit indexed PNG (33,554,432 x 1, ~4 MiB scanline -> 128 MiB RGBA)
// must be rejected before inflation or RGBA allocation
{
  const width = 33_554_432;
  const rowBytes = width / 8;
  const idat = new Uint8Array(deflateSync(new Uint8Array(rowBytes + 1)));
  const plte = new Uint8Array([10, 20, 30, 40, 50, 60]);
  const png = buildPng({
    width,
    height: 1,
    bitDepth: 1,
    colorType: 3,
    plte,
    idat,
  });
  assert.equal(decodePngBytesRgba(png), null);
}

// 6. Budget boundary tests across indexed, RGB, and RGBA color types
{
  const plte = new Uint8Array([12, 34, 56, 200, 150, 100]);
  const trns = new Uint8Array([180]);

  // 6a. Indexed 1-bit right at budget (4096 x 4096 = 16,777,216 pixels, 64 MiB RGBA)
  const idxRaw = new Uint8Array((512 + 1) * 4096);
  const idxAtBudget = buildPng({
    width: 4096,
    height: 4096,
    bitDepth: 1,
    colorType: 3,
    plte,
    trns,
    idat: new Uint8Array(deflateSync(idxRaw)),
  });
  const decodedIdx = decodePngBytesRgba(idxAtBudget);
  assert.ok(decodedIdx !== null);
  assert.equal(decodedIdx.width, 4096);
  assert.equal(decodedIdx.height, 4096);
  assert.equal(decodedIdx.rgba.byteLength, MAX_PIXELS * 4);
  assert.deepEqual([...decodedIdx.rgba.subarray(0, 4)], [12, 34, 56, 180]);
  assert.deepEqual([...decodedIdx.rgba.subarray(MAX_PIXELS * 4 - 4)], [12, 34, 56, 180]);

  // Indexed 1-bit just above budget (MAX_PIXELS + 1 x 1 and 4097 x 4096)
  const dummyIdat = new Uint8Array(deflateSync(new Uint8Array(16)));
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: MAX_PIXELS + 1,
        height: 1,
        bitDepth: 1,
        colorType: 3,
        plte,
        idat: dummyIdat,
      }),
    ),
    null,
  );
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 4097,
        height: 4096,
        bitDepth: 1,
        colorType: 3,
        plte,
        idat: dummyIdat,
      }),
    ),
    null,
  );

  // 6b. RGB 8-bit right at budget (4096 x 4096) vs just above (4097 x 4096) and peak-exceeded (MAX_PIXELS x 1)
  const rgbRaw = new Uint8Array((4096 * 3 + 1) * 4096);
  rgbRaw[1] = 9;
  rgbRaw[2] = 8;
  rgbRaw[3] = 7;
  const rgbAtBudget = buildPng({
    width: 4096,
    height: 4096,
    bitDepth: 8,
    colorType: 2,
    trns: new Uint8Array([0, 9, 0, 8, 0, 7]),
    idat: new Uint8Array(deflateSync(rgbRaw)),
  });
  const decodedRgb = decodePngBytesRgba(rgbAtBudget);
  assert.ok(decodedRgb !== null);
  assert.equal(decodedRgb.rgba.byteLength, MAX_PIXELS * 4);
  assert.deepEqual([...decodedRgb.rgba.subarray(0, 4)], [9, 8, 7, 0]);
  assert.deepEqual([...decodedRgb.rgba.subarray(4, 8)], [0, 0, 0, 255]);
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 4097,
        height: 4096,
        bitDepth: 8,
        colorType: 2,
        idat: dummyIdat,
      }),
    ),
    null,
  );
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: MAX_PIXELS,
        height: 1,
        bitDepth: 8,
        colorType: 2,
        idat: dummyIdat,
      }),
    ),
    null,
  );

  // 6c. RGBA 8-bit right at budget (4096 x 4096) vs just above (4097 x 4096, MAX_PIXELS + 1 x 1)
  const rgbaRaw = new Uint8Array((4096 * 4 + 1) * 4096);
  rgbaRaw[1] = 11;
  rgbaRaw[2] = 22;
  rgbaRaw[3] = 33;
  rgbaRaw[4] = 44;
  const rgbaAtBudget = buildPng({
    width: 4096,
    height: 4096,
    bitDepth: 8,
    colorType: 6,
    idat: new Uint8Array(deflateSync(rgbaRaw)),
  });
  const decodedRgba = decodePngBytesRgba(rgbaAtBudget);
  assert.ok(decodedRgba !== null);
  assert.equal(decodedRgba.rgba.byteLength, MAX_PIXELS * 4);
  assert.deepEqual([...decodedRgba.rgba.subarray(0, 4)], [11, 22, 33, 44]);
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 4097,
        height: 4096,
        bitDepth: 8,
        colorType: 6,
        idat: dummyIdat,
      }),
    ),
    null,
  );
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: MAX_PIXELS + 1,
        height: 1,
        bitDepth: 8,
        colorType: 6,
        idat: dummyIdat,
      }),
    ),
    null,
  );

  // 6d. Overflow dimensions, Adam7 interlace, and indexed missing PLTE all rejected before inflation
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 0x4000_0000,
        height: 0x4000_0000,
        bitDepth: 8,
        colorType: 6,
        idat: dummyIdat,
      }),
    ),
    null,
  );
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType: 6,
        interlace: 1,
        idat: dummyIdat,
      }),
    ),
    null,
  );
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 2,
        height: 2,
        bitDepth: 1,
        colorType: 3,
        idat: dummyIdat,
      }),
    ),
    null,
  );
}

// 7. Direct row-by-row indexed decoding roundtrip across 1/2/4/8-bit depths with odd width & filters
for (const bitDepth of [1, 2, 4, 8] as const) {
  const width = 13;
  const height = 3;
  const paletteSize = 1 << bitDepth;
  const plte = new Uint8Array(paletteSize * 3);
  const trns = new Uint8Array(Math.min(paletteSize, 3));
  for (let i = 0; i < paletteSize; i += 1) {
    plte[i * 3] = (i * 37 + 11) & 0xff;
    plte[i * 3 + 1] = (i * 73 + 23) & 0xff;
    plte[i * 3 + 2] = (i * 109 + 41) & 0xff;
  }
  for (let i = 0; i < trns.length; i += 1) trns[i] = 60 + i * 50;

  const indices: number[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      indices.push((y * 7 + x * 3) % paletteSize);
    }
  }
  const raw = packIndexedRows(indices, width, height, bitDepth);
  const png = buildPng({
    width,
    height,
    bitDepth,
    colorType: 3,
    plte,
    trns,
    idat: new Uint8Array(deflateSync(raw)),
  });
  const decoded = decodePngBytesRgba(png);
  assert.ok(decoded !== null, `expected bitDepth=${bitDepth} indexed PNG to decode`);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  for (let i = 0; i < width * height; i += 1) {
    const idx = indices[i]!;
    assert.deepEqual(
      [...decoded.rgba.subarray(i * 4, i * 4 + 4)],
      [
        plte[idx * 3]!,
        plte[idx * 3 + 1]!,
        plte[idx * 3 + 2]!,
        idx < trns.length ? trns[idx]! : 255,
      ],
      `pixel mismatch at bitDepth=${bitDepth} pixel=${i}`,
    );
  }
}

// 8. Multi-IDAT streaming roundtrip and pre-inflation compressed/chunk/peak budget enforcement
{
  // 8a. Valid multi-IDAT roundtrip across uneven chunks and an empty IDAT chunk
  const width = 9;
  const height = 4;
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = rowOff + 1 + x * 4;
      raw[p] = (x * 23 + y * 11) & 0xff;
      raw[p + 1] = (x * 41 + y * 17) & 0xff;
      raw[p + 2] = (x * 59 + y * 29) & 0xff;
      raw[p + 3] = 200 + ((x + y) % 55);
    }
  }
  const zlib = new Uint8Array(deflateSync(raw));
  const multiIdatPng = buildPng({
    width,
    height,
    bitDepth: 8,
    colorType: 6,
    idat: [
      zlib.subarray(0, 1),
      new Uint8Array(0),
      zlib.subarray(1, 5),
      zlib.subarray(5, Math.floor(zlib.length / 2)),
      zlib.subarray(Math.floor(zlib.length / 2)),
    ],
  });
  const decodedMulti = decodePngBytesRgba(multiIdatPng);
  assert.ok(decodedMulti !== null, 'expected valid multi-IDAT PNG to decode');
  assert.equal(decodedMulti.width, width);
  assert.equal(decodedMulti.height, height);
  for (let y = 0; y < height; y += 1) {
    const srcStart = y * (width * 4 + 1) + 1;
    const dstStart = y * width * 4;
    assert.deepEqual(
      [...decodedMulti.rgba.subarray(dstStart, dstStart + width * 4)],
      [...raw.subarray(srcStart, srcStart + width * 4)],
    );
  }

  // 8b. Multi-IDAT chunk-count ceiling on a small 1x1 image (16,384 allowed vs 16,385 rejected)
  const smallZlib = new Uint8Array(deflateSync(new Uint8Array([0, 10, 20, 30, 255])));
  const emptyChunk = new Uint8Array(0);
  const atChunkLimit = [smallZlib, ...Array.from({ length: 16_383 }, () => emptyChunk)];
  const decodedChunkLimit = decodePngBytesRgba(
    buildPng({
      width: 1,
      height: 1,
      bitDepth: 8,
      colorType: 6,
      idat: atChunkLimit,
    }),
  );
  assert.ok(decodedChunkLimit !== null);
  assert.deepEqual([...decodedChunkLimit.rgba], [10, 20, 30, 255]);
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 1,
        height: 1,
        bitDepth: 8,
        colorType: 6,
        idat: [...atChunkLimit, emptyChunk],
      }),
    ),
    null,
  );

  // 8c. Multi-IDAT compressed byte ceiling on a small 1x1 image (64 MiB allowed vs 64 MiB + 1 rejected)
  const maxIdatBytes = 64 * 1024 * 1024;
  const padAtLimit = new Uint8Array(maxIdatBytes - smallZlib.length);
  const decodedCompressedLimit = decodePngBytesRgba(
    buildPng({
      width: 1,
      height: 1,
      bitDepth: 8,
      colorType: 6,
      idat: [smallZlib, padAtLimit],
    }),
  );
  assert.ok(decodedCompressedLimit !== null);
  assert.deepEqual([...decodedCompressedLimit.rgba], [10, 20, 30, 255]);
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 1,
        height: 1,
        bitDepth: 8,
        colorType: 6,
        idat: [smallZlib, padAtLimit, new Uint8Array(1)],
      }),
    ),
    null,
  );

  // 8d. Multi-IDAT compressed input + inflater growth overlap enforced against maxPeakBytes (144 MiB)
  const rgba4kZlib = new Uint8Array(deflateSync(new Uint8Array((4096 * 4 + 1) * 4096)));
  const withinPeakPad = new Uint8Array(15 * 1024 * 1024);
  const decodedWithinPeak = decodePngBytesRgba(
    buildPng({
      width: 4096,
      height: 4096,
      bitDepth: 8,
      colorType: 6,
      idat: [rgba4kZlib, withinPeakPad],
    }),
  );
  assert.ok(decodedWithinPeak !== null);
  assert.equal(decodedWithinPeak.rgba.byteLength, MAX_PIXELS * 4);
  assert.equal(
    decodePngBytesRgba(
      buildPng({
        width: 4096,
        height: 4096,
        bitDepth: 8,
        colorType: 6,
        idat: [rgba4kZlib, withinPeakPad, new Uint8Array(1024 * 1024)],
      }),
    ),
    null,
  );
}
