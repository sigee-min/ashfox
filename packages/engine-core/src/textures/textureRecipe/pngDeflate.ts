import { buildCanonicalCodes, buildCodeLengths, reverseBits, rleCodeLengths } from './pngHuffman';

const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const MAX_CHAIN = 256;
const ADLER_MOD = 65521;
const ADLER_NMAX = 5552;
const RETAINED_TOKEN_CAPACITY = 16 * 1024;

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const FIXED_LIT = (() => {
  const code = new Uint16Array(286);
  const bits = new Uint8Array(286);
  for (const [lo, hi, base, b] of [
    [0, 143, 0x30, 8],
    [144, 255, 0x190, 9],
    [256, 279, 0, 7],
    [280, 285, 0xc0, 8],
  ] as const) {
    for (let i = lo; i <= hi; i += 1) {
      code[i] = reverseBits(base + (i - lo), b);
      bits[i] = b;
    }
  }
  return { code, bits };
})();

const LEN_TABLE = (() => {
  const sym = new Uint16Array(259);
  const extVal = new Uint16Array(259);
  const extBits = new Uint8Array(259);
  for (let idx = 0; idx < LEN_BASE.length; idx += 1) {
    const base = LEN_BASE[idx]!;
    const extra = LEN_EXTRA[idx]!;
    const count = idx === LEN_BASE.length - 1 ? 1 : 1 << extra;
    for (let delta = 0; delta < count; delta += 1) {
      const length = base + delta;
      sym[length] = 257 + idx;
      extVal[length] = delta;
      extBits[length] = extra;
    }
  }
  return { sym, extVal, extBits };
})();

const DIST_TABLE = (() => {
  const code = new Uint8Array(30);
  const bits = new Uint8Array(30).fill(5);
  for (let i = 0; i < 30; i += 1) code[i] = reverseBits(i, 5);
  const low = new Uint8Array(257);
  const high = new Uint8Array(257);
  for (let idx = 0; idx < 16; idx += 1) {
    const base = DIST_BASE[idx]!;
    const count = 1 << DIST_EXTRA[idx]!;
    for (let d = 0; d < count; d += 1) low[base + d] = idx;
  }
  for (let idx = 16; idx < 30; idx += 1) {
    const start = (DIST_BASE[idx]! - 1) >>> 7;
    const end = (DIST_BASE[idx]! + (1 << DIST_EXTRA[idx]!) - 2) >>> 7;
    for (let slot = start; slot <= end; slot += 1) high[slot] = idx;
  }
  return { code, bits, low, high };
})();

interface TokenArrays {
  readonly syms: Uint16Array;
  readonly lens: Uint16Array;
  readonly dists: Uint16Array;
}

const makeTokens = (capacity: number): TokenArrays => ({
  syms: new Uint16Array(capacity),
  lens: new Uint16Array(capacity),
  dists: new Uint16Array(capacity),
});

let retainedTokens = makeTokens(0);

const growTokens = (current: TokenArrays): TokenArrays => {
  const capacity = Math.max(64, current.syms.length * 2);
  const next = makeTokens(capacity);
  next.syms.set(current.syms);
  next.lens.set(current.lens);
  next.dists.set(current.dists);
  if (capacity <= RETAINED_TOKEN_CAPACITY) retainedTokens = next;
  return next;
};

const deflateScratch = {
  head: new Int32Array(32768),
  prev: new Int32Array(WINDOW_SIZE),
  litFreq: new Uint32Array(286),
  distFreq: new Uint32Array(30),
  clFreq: new Uint32Array(19),
  outBuf: new Uint8Array(64),
};

class BitWriter {
  private buf: Uint8Array;
  private bytePos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(initialCapacity: number) {
    if (deflateScratch.outBuf.length < initialCapacity) {
      deflateScratch.outBuf = new Uint8Array(Math.max(64, initialCapacity));
    }
    this.buf = deflateScratch.outBuf;
  }

  writeBits(value: number, count: number): void {
    this.bitBuf |= value << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      if (this.bytePos >= this.buf.length) {
        const next = new Uint8Array(this.buf.length * 2);
        next.set(this.buf);
        this.buf = deflateScratch.outBuf = next;
      }
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }

  finish(): Uint8Array {
    if (this.bitCount > 0) {
      if (this.bytePos >= this.buf.length) {
        const next = new Uint8Array(this.buf.length * 2);
        next.set(this.buf);
        this.buf = deflateScratch.outBuf = next;
      }
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
    return this.buf.subarray(0, this.bytePos);
  }

  writeTokens(
    tokens: LzTokenBuf,
    litCode: Uint16Array,
    litBits: Uint8Array,
    distCode: Uint16Array | Uint8Array,
    distBits: Uint8Array,
  ): void {
    const { syms, lens, dists, count } = tokens;
    const low = DIST_TABLE.low;
    const high = DIST_TABLE.high;
    const lenExtBits = LEN_TABLE.extBits;
    const lenExtVal = LEN_TABLE.extVal;
    let buf = this.buf;
    let bufLen = buf.length;
    let bytePos = this.bytePos;
    let bitBuf = this.bitBuf;
    let bitCount = this.bitCount;
    for (let i = 0; i < count; i += 1) {
      if (bytePos + 8 >= bufLen) {
        const next = new Uint8Array(bufLen * 2);
        next.set(buf);
        buf = deflateScratch.outBuf = next;
        bufLen = next.length;
      }
      const sym = syms[i]!;
      bitBuf |= litCode[sym]! << bitCount;
      bitCount += litBits[sym]!;
      if (bitCount >= 16) {
        buf[bytePos++] = bitBuf & 0xff;
        buf[bytePos++] = (bitBuf >>> 8) & 0xff;
        bitBuf >>>= 16;
        bitCount -= 16;
      } else if (bitCount >= 8) {
        buf[bytePos++] = bitBuf & 0xff;
        bitBuf >>>= 8;
        bitCount -= 8;
      }
      const len = lens[i]!;
      if (len === 0) continue;
      const dist = dists[i]!;
      const lExtra = lenExtBits[len]!;
      if (lExtra > 0) {
        bitBuf |= lenExtVal[len]! << bitCount;
        bitCount += lExtra;
        if (bitCount >= 8) {
          buf[bytePos++] = bitBuf & 0xff;
          bitBuf >>>= 8;
          bitCount -= 8;
        }
      }
      const dIdx = dist <= 256 ? low[dist]! : high[(dist - 1) >>> 7]!;
      bitBuf |= distCode[dIdx]! << bitCount;
      bitCount += distBits[dIdx]!;
      if (bitCount >= 16) {
        buf[bytePos++] = bitBuf & 0xff;
        buf[bytePos++] = (bitBuf >>> 8) & 0xff;
        bitBuf >>>= 16;
        bitCount -= 16;
      } else if (bitCount >= 8) {
        buf[bytePos++] = bitBuf & 0xff;
        bitBuf >>>= 8;
        bitCount -= 8;
      }
      const dExtra = DIST_EXTRA[dIdx]!;
      if (dExtra > 0) {
        bitBuf |= (dist - DIST_BASE[dIdx]!) << bitCount;
        bitCount += dExtra;
        if (bitCount >= 16) {
          buf[bytePos++] = bitBuf & 0xff;
          buf[bytePos++] = (bitBuf >>> 8) & 0xff;
          bitBuf >>>= 16;
          bitCount -= 16;
        } else if (bitCount >= 8) {
          buf[bytePos++] = bitBuf & 0xff;
          bitBuf >>>= 8;
          bitCount -= 8;
        }
      }
    }
    this.buf = buf;
    this.bytePos = bytePos;
    this.bitBuf = bitBuf;
    this.bitCount = bitCount;
  }
}

const findBestMatch = (
  data: Uint8Array,
  pos: number,
  dataLen: number,
  head: Int32Array,
  prev: Int32Array,
  chainLimit: number,
  hash: number,
): number => {
  if (pos + MIN_MATCH > dataLen) return 0;
  const maxLen = dataLen - pos < MAX_MATCH ? dataLen - pos : MAX_MATCH;
  const b0 = data[pos]!;
  const b1 = data[pos + 1]!;
  let cand = head[hash]!;
  let bestLen = MIN_MATCH - 1;
  let bestDist = 0;
  let bBest = data[pos + bestLen]!;
  for (let steps = 0; steps < chainLimit && cand >= 0; steps += 1) {
    const dist = pos - cand;
    if (dist > WINDOW_SIZE) break;
    if (data[cand + bestLen] === bBest && data[cand] === b0 && data[cand + 1] === b1) {
      let len = 2;
      while (len < maxLen && data[cand + len] === data[pos + len]) len += 1;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (bestLen === maxLen) break;
        bBest = data[pos + bestLen]!;
      }
    }
    cand = prev[cand & WINDOW_MASK]!;
  }
  return bestLen >= MIN_MATCH ? (bestLen << 16) | bestDist : 0;
};

interface LzTokenBuf extends TokenArrays {
  readonly count: number;
}

const initialTokenArrays = (dataLen: number): TokenArrays => {
  const retained = retainedTokens;
  if (dataLen <= RETAINED_TOKEN_CAPACITY) return retained;
  const target = Math.min(
    dataLen + 1,
    Math.max(RETAINED_TOKEN_CAPACITY * 2, (dataLen >>> 1) + 65536),
  );
  return retained.syms.length >= target ? retained : makeTokens(target);
};

const insertMatchHashes = (
  data: Uint8Array,
  start: number,
  insEnd: number,
  b1: number,
  b2: number,
  head: Int32Array,
  prev: Int32Array,
): void => {
  let pb1 = b1;
  let pb2 = b2;
  for (let p = start; p < insEnd; p += 1) {
    const nb = data[p + 2]!;
    const ph = ((pb1 << 10) ^ (pb2 << 5) ^ nb) & 0x7fff;
    prev[p & WINDOW_MASK] = head[ph]!;
    head[ph] = p;
    pb1 = pb2;
    pb2 = nb;
  }
};

const collectLzTokens = (data: Uint8Array): LzTokenBuf => {
  const { head, prev } = deflateScratch;
  head.fill(-1);
  const dataLen = data.length;
  const hashEnd = dataLen - 2;
  let arrays = initialTokenArrays(dataLen);
  let { syms, lens, dists } = arrays;
  let cap = syms.length;
  const chainLimit = dataLen > 131_072 ? 12 : MAX_CHAIN;
  const skipLazy = dataLen > 65_536;
  const lenSym = LEN_TABLE.sym;
  let count = 0;
  let pos = 0;
  while (pos < dataLen) {
    if (count === cap) {
      arrays = growTokens(arrays);
      ({ syms, lens, dists } = arrays);
      cap = syms.length;
    }
    if (pos >= hashEnd) {
      syms[count] = data[pos++]!;
      lens[count++] = 0;
      continue;
    }
    const b0 = data[pos]!;
    const b1 = data[pos + 1]!;
    const b2 = data[pos + 2]!;
    const h = ((b0 << 10) ^ (b1 << 5) ^ b2) & 0x7fff;
    const packed = findBestMatch(data, pos, dataLen, head, prev, chainLimit, h);
    const matchLen = packed >>> 16;
    prev[pos & WINDOW_MASK] = head[h]!;
    head[h] = pos;
    if (
      matchLen < MIN_MATCH ||
      (!skipLazy &&
        matchLen < 32 &&
        pos + 1 < hashEnd &&
        findBestMatch(
          data,
          pos + 1,
          dataLen,
          head,
          prev,
          chainLimit,
          ((b1 << 10) ^ (b2 << 5) ^ data[pos + 3]!) & 0x7fff,
        ) >>>
          16 >
          matchLen)
    ) {
      syms[count] = b0;
      lens[count++] = 0;
      pos += 1;
      continue;
    }
    syms[count] = lenSym[matchLen]!;
    lens[count] = matchLen;
    dists[count++] = packed & 0xffff;
    const end = pos + matchLen;
    insertMatchHashes(data, pos + 1, end < hashEnd ? end : hashEnd, b1, b2, head, prev);
    pos = end;
  }
  if (count === cap) arrays = growTokens(arrays);
  arrays.syms[count] = 256;
  arrays.lens[count++] = 0;
  return { ...arrays, count };
};

const distanceCodeIndex = (dist: number): number =>
  dist <= 256 ? DIST_TABLE.low[dist]! : DIST_TABLE.high[(dist - 1) >>> 7]!;

const countFreqBits = (
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  litBits: Uint8Array,
  distBits: Uint8Array,
): number => {
  let total = 0;
  for (let s = 0; s < 257; s += 1) total += litFreq[s]! * litBits[s]!;
  for (let s = 257; s < 286; s += 1) total += litFreq[s]! * (litBits[s]! + LEN_EXTRA[s - 257]!);
  for (let d = 0; d < 30; d += 1) total += distFreq[d]! * (distBits[d]! + DIST_EXTRA[d]!);
  return total;
};

const prepareDynamicTables = (tokens: LzTokenBuf) => {
  const { litFreq, distFreq, clFreq } = deflateScratch;
  litFreq.fill(0);
  distFreq.fill(0);
  clFreq.fill(0);
  const { syms, lens, dists, count } = tokens;
  for (let i = 0; i < count; i += 1) {
    litFreq[syms[i]!]! += 1;
    if (lens[i]! > 0) distFreq[distanceCodeIndex(dists[i]!)]! += 1;
  }
  const fixedBits = 3 + countFreqBits(litFreq, distFreq, FIXED_LIT.bits, DIST_TABLE.bits);
  let hasDist = false;
  for (let d = 0; d < 30; d += 1) {
    if (distFreq[d]! > 0) {
      hasDist = true;
      break;
    }
  }
  if (!hasDist) distFreq[0] = 1;
  const litLen = buildCodeLengths(litFreq, 15);
  const distLen = buildCodeLengths(distFreq, 15);
  const dynPayloadBits =
    countFreqBits(litFreq, distFreq, litLen, distLen) -
    (hasDist ? 0 : distLen[0]! + DIST_EXTRA[0]!);
  let hlit = litLen.length;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit -= 1;
  let hdist = distLen.length;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist -= 1;
  const combined = new Uint8Array(hlit + hdist);
  combined.set(litLen.subarray(0, hlit), 0);
  combined.set(distLen.subarray(0, hdist), hlit);
  const rle = rleCodeLengths(combined);
  for (const item of rle) clFreq[item.sym]! += 1;
  const clLen = buildCodeLengths(clFreq, 7);
  let hclen = 4;
  for (let i = CL_ORDER.length - 1; i >= 4; i -= 1) {
    if (clLen[CL_ORDER[i]!]! > 0) {
      hclen = i + 1;
      break;
    }
  }
  let headerBits = 14 + hclen * 3;
  for (const item of rle) headerBits += clLen[item.sym]! + item.extraBits;
  return {
    litLen,
    distLen,
    hlit,
    hdist,
    hclen,
    rle,
    clLen,
    headerBits,
    fixedBits,
    dynBits: 3 + headerBits + dynPayloadBits,
  };
};

const computeAdler32 = (data: Uint8Array): number => {
  let s1 = 1;
  let s2 = 0;
  const len = data.length;
  for (let index = 0; index < len;) {
    const chunkEnd = Math.min(len, index + ADLER_NMAX);
    while (index + 8 <= chunkEnd) {
      s1 += data[index]!;
      s2 += s1;
      s1 += data[index + 1]!;
      s2 += s1;
      s1 += data[index + 2]!;
      s2 += s1;
      s1 += data[index + 3]!;
      s2 += s1;
      s1 += data[index + 4]!;
      s2 += s1;
      s1 += data[index + 5]!;
      s2 += s1;
      s1 += data[index + 6]!;
      s2 += s1;
      s1 += data[index + 7]!;
      s2 += s1;
      index += 8;
    }
    while (index < chunkEnd) {
      s1 += data[index++]!;
      s2 += s1;
    }
    s1 %= ADLER_MOD;
    s2 %= ADLER_MOD;
  }
  return ((s2 << 16) | s1) >>> 0;
};

/** Encodes raw PNG scanline bytes into a deterministic zlib/DEFLATE stream. */
export const zlibDeflateFixed = (scanlines: Uint8Array): Uint8Array => {
  const tokens = collectLzTokens(scanlines);
  const dyn = prepareDynamicTables(tokens);
  const { fixedBits, dynBits } = dyn;
  const writer = new BitWriter(Math.ceil(Math.min(fixedBits, dynBits) / 8) + 8);
  if (dynBits < fixedBits) {
    // BFINAL = 1, BTYPE = 10 (Dynamic Huffman) -> LSB-first 0b101 = 5.
    writer.writeBits(5, 3);
    writer.writeBits(dyn.hlit - 257, 5);
    writer.writeBits(dyn.hdist - 1, 5);
    writer.writeBits(dyn.hclen - 4, 4);
    for (let i = 0; i < dyn.hclen; i += 1) writer.writeBits(dyn.clLen[CL_ORDER[i]!]!, 3);
    const clCodes = buildCanonicalCodes(dyn.clLen, 7);
    for (const item of dyn.rle) {
      writer.writeBits(clCodes[item.sym]!, dyn.clLen[item.sym]!);
      if (item.extraBits > 0) writer.writeBits(item.extra, item.extraBits);
    }
    writer.writeTokens(
      tokens,
      buildCanonicalCodes(dyn.litLen, 15),
      dyn.litLen,
      buildCanonicalCodes(dyn.distLen, 15),
      dyn.distLen,
    );
  } else {
    writer.writeBits(3, 3);
    writer.writeTokens(tokens, FIXED_LIT.code, FIXED_LIT.bits, DIST_TABLE.code, DIST_TABLE.bits);
  }
  const compressed = writer.finish();
  const adler = computeAdler32(scanlines);
  const out = new Uint8Array(2 + compressed.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(compressed, 2);
  const tail = 2 + compressed.length;
  out[tail] = (adler >>> 24) & 0xff;
  out[tail + 1] = (adler >>> 16) & 0xff;
  out[tail + 2] = (adler >>> 8) & 0xff;
  out[tail + 3] = adler & 0xff;
  return out;
};
