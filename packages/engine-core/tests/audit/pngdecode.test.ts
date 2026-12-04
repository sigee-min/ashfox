import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import { encodeCanonicalPng } from '../../src/textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../src/textures/textureRecipe/raster';

const makeChunk = (kind: string, payload: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, payload.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = kind.charCodeAt(i);
  out.set(payload, 8);
  return out;
};

const wrapPng = (width: number, height: number, idat: Uint8Array): Uint8Array => {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const c1 = makeChunk('IHDR', ihdr);
  const c2 = makeChunk('IDAT', idat);
  const c3 = makeChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let pos = 0;
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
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
