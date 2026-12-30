import {
  DEFLATE_CL_ORDER,
  DEFLATE_DIST_BASE,
  DEFLATE_DIST_EXTRA,
  DEFLATE_LEN_BASE,
  DEFLATE_LEN_EXTRA,
  buildCanonicalCodes,
  buildCodeLengths,
  FIXED_LIT_LENGTHS,
  FIXED_DIST_LENGTHS,
  rleCodeLengths,
} from './pngHuffman';

const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const MAX_CHAIN = 256;
const ADLER_MOD = 65521;
const ADLER_NMAX = 5552;
const RETAINED_TOKEN_CAPACITY = 16 * 1024;

const LEN_TABLE = (() => {
  const sym = new Uint16Array(259);
  const extVal = new Uint16Array(259);
  const extBits = new Uint8Array(259);
  for (let idx = 0; idx < DEFLATE_LEN_BASE.length; idx += 1) {
    const base = DEFLATE_LEN_BASE[idx]!;
    const extra = DEFLATE_LEN_EXTRA[idx]!;
    const count = idx === DEFLATE_LEN_BASE.length - 1 ? 1 : 1 << extra;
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
  const low = new Uint8Array(257);
  const high = new Uint8Array(257);
  for (let idx = 0; idx < 16; idx += 1) {
    const base = DEFLATE_DIST_BASE[idx]!;
    const count = 1 << DEFLATE_DIST_EXTRA[idx]!;
    for (let d = 0; d < count; d += 1) low[base + d] = idx;
  }
  for (let idx = 16; idx < 30; idx += 1) {
    const start = (DEFLATE_DIST_BASE[idx]! - 1) >>> 7;
    const end = (DEFLATE_DIST_BASE[idx]! + (1 << DEFLATE_DIST_EXTRA[idx]!) - 2) >>> 7;
    for (let slot = start; slot <= end; slot += 1) high[slot] = idx;
  }
  return { low, high };
})();

let retainedTokens = new Uint32Array(0);

const MATCH_FLAG = 0x1000000;

const growTokens = (current: Uint32Array): Uint32Array => {
  const capacity = Math.max(64, current.length * 2);
  const next = new Uint32Array(capacity);
  next.set(current);
  if (capacity <= RETAINED_TOKEN_CAPACITY) retainedTokens = next;
  return next;
};

const deflateScratch = {
  head: new Int32Array(32768),
  prev: new Int32Array(WINDOW_SIZE),
  litFreq: new Uint32Array(286),
  distFreq: new Uint32Array(30),
  clFreq: new Uint32Array(19),
  litPacked: new Uint32Array(286),
  distPacked: new Uint32Array(30),
};

const packCodes = (out: Uint32Array, codes: Uint16Array, bits: Uint8Array): Uint32Array => {
  for (let i = 0; i < out.length; i += 1) out[i] = (bits[i]! << 16) | codes[i]!;
  return out;
};

const FIXED_LIT = packCodes(
  new Uint32Array(286),
  buildCanonicalCodes(FIXED_LIT_LENGTHS, 9),
  FIXED_LIT_LENGTHS,
);
const FIXED_DIST = packCodes(
  new Uint32Array(30),
  buildCanonicalCodes(FIXED_DIST_LENGTHS, 5),
  FIXED_DIST_LENGTHS,
);

const distanceSymbol = (dist: number): number =>
  dist <= 256 ? DIST_TABLE.low[dist]! : DIST_TABLE.high[(dist - 1) >>> 7]!;

class BitWriter {
  private readonly buf: Uint8Array;
  private bytePos: number;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(target: Uint8Array, offset: number) {
    this.buf = target;
    this.bytePos = offset;
  }

  writeBits(value: number, count: number): void {
    this.bitBuf |= value << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }

  finish(): number {
    while (this.bitCount > 0) {
      this.buf[this.bytePos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
    return this.bytePos;
  }

  writeTokens(tokens: LzTokenBuf, litPacked: Uint32Array, distPacked: Uint32Array): void {
    for (let i = 0; i < tokens.count; i += 1) {
      const tok = tokens.data[i]!;
      const len = (tok >>> 15) & 0x1ff;
      const lit = litPacked[tok < MATCH_FLAG ? tok : LEN_TABLE.sym[len]!]!;
      this.writeBits(lit & 0xffff, lit >>> 16);
      if (tok < MATCH_FLAG) continue;
      this.writeBits(LEN_TABLE.extVal[len]!, LEN_TABLE.extBits[len]!);
      const dist = (tok & 0x7fff) + 1;
      const symbol = distanceSymbol(dist);
      const code = distPacked[symbol]!;
      this.writeBits(code & 0xffff, code >>> 16);
      this.writeBits(dist - DEFLATE_DIST_BASE[symbol]!, DEFLATE_DIST_EXTRA[symbol]!);
    }
  }
}

interface LzTokenBuf {
  readonly data: Uint32Array;
  readonly count: number;
}

const initialTokenBuffer = (dataLen: number): Uint32Array => {
  if (dataLen <= RETAINED_TOKEN_CAPACITY) return retainedTokens;
  const target = Math.min(
    dataLen + 1,
    Math.max(RETAINED_TOKEN_CAPACITY * 2, (dataLen >>> 1) + 65536),
  );
  return retainedTokens.length >= target ? retainedTokens : new Uint32Array(target);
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
  let p = start;
  let pb1 = b1;
  let pb2 = b2;
  if ((pb1 | pb2) === 0 && p < insEnd && data[p + 2] === 0) {
    let prevH0 = head[0]!;
    while (p < insEnd && data[p + 2] === 0) {
      prev[p & WINDOW_MASK] = prevH0;
      prevH0 = p;
      p += 1;
    }
    head[0] = prevH0;
  }
  for (; p < insEnd; p += 1) {
    const nb = data[p + 2]!;
    const ph = ((pb1 << 10) ^ (pb2 << 5) ^ nb) & 0x7fff;
    prev[p & WINDOW_MASK] = head[ph]!;
    head[ph] = p;
    pb1 = pb2;
    pb2 = nb;
  }
};

const collectLzTokens = (data: Uint8Array): LzTokenBuf => {
  const { head, prev, litFreq, distFreq } = deflateScratch;
  head.fill(-1);
  litFreq.fill(0);
  distFreq.fill(0);
  const dataLen = data.length;
  const hashEnd = dataLen - 2;
  let out = initialTokenBuffer(dataLen);
  let cap = out.length;
  const chainLimit = dataLen > 131_072 ? 12 : MAX_CHAIN;
  const skipLazy = dataLen > 65_536;
  const lenSym = LEN_TABLE.sym;
  let count = 0;
  let pos = 0;
  while (pos < dataLen) {
    if (count === cap) {
      out = growTokens(out);
      cap = out.length;
    }
    if (pos >= hashEnd) {
      const b = data[pos++]!;
      litFreq[b]! += 1;
      out[count++] = b;
      continue;
    }
    const b0 = data[pos]!;
    const b1 = data[pos + 1]!;
    const b2 = data[pos + 2]!;
    const h = ((b0 << 10) ^ (b1 << 5) ^ b2) & 0x7fff;
    const packed = findBestMatch(data, pos, dataLen, head[h]!, prev, chainLimit, b0, b1, b2);
    const matchLen = packed >>> 16;
    prev[pos & WINDOW_MASK] = head[h]!;
    head[h] = pos;
    if (
      matchLen < MIN_MATCH ||
      (!skipLazy &&
        matchLen < 32 &&
        hasBetterNextMatch(data, pos, dataLen, head, prev, chainLimit, b1, b2, matchLen))
    ) {
      litFreq[b0]! += 1;
      out[count++] = b0;
      pos += 1;
      continue;
    }
    const dist = packed & 0xffff;
    const sym = lenSym[matchLen]!;
    litFreq[sym]! += 1;
    distFreq[distanceSymbol(dist)]! += 1;
    out[count++] = MATCH_FLAG | (matchLen << 15) | (dist - 1);
    const end = pos + matchLen;
    insertMatchHashes(data, pos + 1, end < hashEnd ? end : hashEnd, b1, b2, head, prev);
    pos = end;
  }
  if (count === cap) out = growTokens(out);
  litFreq[256]! += 1;
  out[count++] = 256;
  return { data: out, count };
};

const findBestMatch = (
  data: Uint8Array,
  pos: number,
  dataLen: number,
  firstCand: number,
  prev: Int32Array,
  chainLimit: number,
  b0: number,
  b1: number,
  b2: number,
): number => {
  const maxLen = dataLen - pos < MAX_MATCH ? dataLen - pos : MAX_MATCH;
  const minCand = pos > WINDOW_SIZE ? pos - WINDOW_SIZE : 0;
  let cand = firstCand;
  let bestLen = 2;
  let bestDist = 0;
  let bBest = b2;
  for (let steps = 0; steps < chainLimit && cand >= minCand; steps += 1) {
    if (data[cand + bestLen] !== bBest || data[cand] !== b0 || data[cand + 1] !== b1) {
      cand = prev[cand & WINDOW_MASK]!;
      continue;
    }
    let len = bestLen === 2 ? 3 : 2;
    let ci = cand + len;
    let pi = pos + len;
    const pEnd4 = pos + maxLen - 4;
    while (
      pi <= pEnd4 &&
      data[ci] === data[pi] &&
      data[ci + 1] === data[pi + 1] &&
      data[ci + 2] === data[pi + 2] &&
      data[ci + 3] === data[pi + 3]
    ) {
      ci += 4;
      pi += 4;
    }
    const pEnd = pos + maxLen;
    while (pi < pEnd && data[ci] === data[pi]) {
      ci += 1;
      pi += 1;
    }
    len = pi - pos;
    if (len > bestLen) {
      bestLen = len;
      bestDist = pos - cand;
      if (bestLen === maxLen) break;
      bBest = data[pos + bestLen]!;
    }
    cand = prev[cand & WINDOW_MASK]!;
  }
  return bestLen >= MIN_MATCH ? (bestLen << 16) | bestDist : 0;
};

const hasBetterNextMatch = (
  data: Uint8Array,
  pos: number,
  dataLen: number,
  head: Int32Array,
  prev: Int32Array,
  chainLimit: number,
  b1: number,
  b2: number,
  matchLen: number,
): boolean => {
  if (pos + 1 >= dataLen - 2) return false;
  const nh = ((b1 << 10) ^ (b2 << 5) ^ data[pos + 3]!) & 0x7fff;
  return (
    findBestMatch(data, pos + 1, dataLen, head[nh]!, prev, chainLimit, b1, b2, data[pos + 3]!) >>>
      16 >
    matchLen
  );
};

const countFreqBits = (
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  litBits: Uint8Array,
  distBits: Uint8Array,
): number => {
  let total = 0;
  for (let s = 0; s < 257; s += 1) total += litFreq[s]! * litBits[s]!;
  for (let s = 257; s < 286; s += 1)
    total += litFreq[s]! * (litBits[s]! + DEFLATE_LEN_EXTRA[s - 257]!);
  for (let d = 0; d < 30; d += 1) total += distFreq[d]! * (distBits[d]! + DEFLATE_DIST_EXTRA[d]!);
  return total;
};

const prepareDynamicTables = () => {
  const { litFreq, distFreq, clFreq } = deflateScratch;
  clFreq.fill(0);
  const fixedBits = 3 + countFreqBits(litFreq, distFreq, FIXED_LIT_LENGTHS, FIXED_DIST_LENGTHS);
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
    (hasDist ? 0 : distLen[0]! + DEFLATE_DIST_EXTRA[0]!);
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
  for (let i = DEFLATE_CL_ORDER.length - 1; i >= 4; i -= 1) {
    if (clLen[DEFLATE_CL_ORDER[i]!]! > 0) {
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
  const dyn = prepareDynamicTables();
  const { fixedBits, dynBits } = dyn;
  const exactBytes = Math.ceil(Math.min(fixedBits, dynBits) / 8);
  const out = new Uint8Array(2 + exactBytes + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  const writer = new BitWriter(out, 2);
  let lit = FIXED_LIT;
  let dist = FIXED_DIST;
  if (dynBits < fixedBits) {
    // BFINAL = 1, BTYPE = 10 (Dynamic Huffman) -> LSB-first 0b101 = 5.
    writer.writeBits(5, 3);
    writer.writeBits(dyn.hlit - 257, 5);
    writer.writeBits(dyn.hdist - 1, 5);
    writer.writeBits(dyn.hclen - 4, 4);
    for (let i = 0; i < dyn.hclen; i += 1) writer.writeBits(dyn.clLen[DEFLATE_CL_ORDER[i]!]!, 3);
    const clCodes = buildCanonicalCodes(dyn.clLen, 7);
    for (const item of dyn.rle) {
      writer.writeBits(clCodes[item.sym]!, dyn.clLen[item.sym]!);
      if (item.extraBits > 0) writer.writeBits(item.extra, item.extraBits);
    }
    lit = packCodes(deflateScratch.litPacked, buildCanonicalCodes(dyn.litLen, 15), dyn.litLen);
    dist = packCodes(deflateScratch.distPacked, buildCanonicalCodes(dyn.distLen, 15), dyn.distLen);
  } else {
    writer.writeBits(3, 3);
  }
  writer.writeTokens(tokens, lit, dist);
  const tail = writer.finish();
  const adler = computeAdler32(scanlines);
  out[tail] = (adler >>> 24) & 0xff;
  out[tail + 1] = (adler >>> 16) & 0xff;
  out[tail + 2] = (adler >>> 8) & 0xff;
  out[tail + 3] = adler & 0xff;
  return tail + 4 === out.length ? out : out.subarray(0, tail + 4);
};
