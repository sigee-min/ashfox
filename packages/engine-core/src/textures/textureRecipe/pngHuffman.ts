export const DEFLATE_LEN_BASE: readonly number[] = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
export const DEFLATE_LEN_EXTRA: readonly number[] = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
export const DEFLATE_DIST_BASE: readonly number[] = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
export const DEFLATE_DIST_EXTRA: readonly number[] = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
export const DEFLATE_CL_ORDER: readonly number[] = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

const reverseBits = (value: number, bits: number): number => {
  let reversed = 0;
  for (let bit = 0; bit < bits; bit += 1) {
    reversed = (reversed << 1) | ((value >>> bit) & 1);
  }
  return reversed;
};

interface HuffNode {
  readonly freq: number;
  readonly sym: number;
  readonly left?: HuffNode;
  readonly right?: HuffNode;
}

const assignDepths = (node: HuffNode, depth: number, lengths: Uint8Array): void => {
  if (!node.left && !node.right) {
    lengths[node.sym] = depth;
    return;
  }
  if (node.left) assignDepths(node.left, depth + 1, lengths);
  if (node.right) assignDepths(node.right, depth + 1, lengths);
};

const clampCodeLengths = (lengths: Uint8Array, maxBits: number): void => {
  const blCount = new Uint16Array(maxBits + 1);
  let excess = -(1 << maxBits);
  const byDepth: number[] = [];
  for (let i = 0; i < lengths.length; i += 1) {
    const len = lengths[i]!;
    if (len === 0) continue;
    const clamped = Math.min(len, maxBits);
    blCount[clamped]! += 1;
    excess += 1 << (maxBits - clamped);
    byDepth.push(i);
  }
  while (excess > 0) {
    let b = maxBits - 1;
    while (b > 0 && blCount[b] === 0) b -= 1;
    if (b === 0) break;
    blCount[b]! -= 1;
    blCount[b + 1]! += 2;
    blCount[maxBits]! -= 1;
    excess -= 1;
  }
  byDepth.sort((a, b) => lengths[a]! - lengths[b]! || a - b);
  let cursor = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    for (let k = 0; k < blCount[bits]!; k += 1) lengths[byDepth[cursor++]!] = bits;
  }
};

const compareHuffNodes = (a: HuffNode, b: HuffNode): number => a.freq - b.freq || a.sym - b.sym;

export const buildCodeLengths = (freqs: Uint32Array, maxBits: number): Uint8Array => {
  const lengths = new Uint8Array(freqs.length);
  const leaves: HuffNode[] = [];
  for (let s = 0; s < freqs.length; s += 1) {
    if (freqs[s]! > 0) leaves.push({ freq: freqs[s]!, sym: s });
  }
  if (leaves.length <= 1) {
    if (leaves.length === 1) lengths[leaves[0]!.sym] = 1;
    return lengths;
  }
  leaves.sort(compareHuffNodes);
  const internal: HuffNode[] = [];
  let [lHead, iHead] = [0, 0];
  const take = (): HuffNode => {
    const l = leaves[lHead];
    const m = internal[iHead];
    return !m || (l && compareHuffNodes(l, m) <= 0) ? leaves[lHead++]! : internal[iHead++]!;
  };
  for (let step = 1; step < leaves.length; step += 1) {
    const left = take();
    const right = take();
    const sym = Math.min(left.sym, right.sym);
    internal.push({ freq: left.freq + right.freq, sym, left, right });
  }
  assignDepths(internal[internal.length - 1]!, 0, lengths);
  if (lengths.some((l) => l > maxBits)) clampCodeLengths(lengths, maxBits);
  return lengths;
};

export const buildCanonicalCodes = (lengths: Uint8Array, maxBits: number): Uint16Array => {
  const blCount = new Uint16Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]! += 1;
  const nextCode = new Uint16Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym += 1) {
    const len = lengths[sym]!;
    if (len > 0) codes[sym] = reverseBits(nextCode[len]!++, len);
  }
  return codes;
};

interface RleSym {
  readonly sym: number;
  readonly extraBits: number;
  readonly extra: number;
}

const pushRleRun = (out: RleSym[], val: number, count: number): void => {
  if (val !== 0) out.push({ sym: val, extraBits: 0, extra: 0 });
  let rem = val === 0 ? count : count - 1;
  while (val === 0 && rem >= 11) {
    const chunk = Math.min(rem, 138);
    out.push({ sym: 18, extraBits: 7, extra: chunk - 11 });
    rem -= chunk;
  }
  while (val !== 0 && rem >= 3) {
    const chunk = Math.min(rem, 6);
    out.push({ sym: 16, extraBits: 2, extra: chunk - 3 });
    rem -= chunk;
  }
  if (val === 0 && rem >= 3) {
    out.push({ sym: 17, extraBits: 3, extra: rem - 3 });
    rem = 0;
  }
  while (rem-- > 0) out.push({ sym: val, extraBits: 0, extra: 0 });
};

export const rleCodeLengths = (combined: Uint8Array): RleSym[] => {
  const out: RleSym[] = [];
  let i = 0;
  while (i < combined.length) {
    const val = combined[i]!;
    let run = 1;
    while (i + run < combined.length && combined[i + run] === val) run += 1;
    pushRleRun(out, val, run);
    i += run;
  }
  return out;
};

type DeflateErrorKind = 'corrupt' | 'budget';

interface InflateZlibOptions {
  readonly validateHeader?: boolean;
  readonly preallocate?: boolean;
  readonly onError?: (kind: DeflateErrorKind, message: string) => Error;
}

interface DecodeHuffTable {
  readonly maxBits: number;
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

interface InflateBitReader {
  readonly parts: readonly Uint8Array[];
  partIdx: number;
  partPos: number;
  bitBuf: number;
  bitCount: number;
  readonly fail: (kind: DeflateErrorKind, message: string) => never;
}

interface InflateOut {
  data: Uint8Array;
  len: number;
  readonly maxBytes: number;
}

const buildDecodeHuff = (lengths: Uint8Array): DecodeHuffTable => {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const counts = new Uint16Array(maxBits + 1);
  for (const l of lengths) if (l > 0) counts[l]! += 1;
  const offsets = new Uint16Array(maxBits + 1);
  for (let b = 1; b < maxBits; b += 1) offsets[b + 1] = offsets[b]! + counts[b]!;
  const symbols = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s += 1) {
    const l = lengths[s]!;
    if (l > 0) symbols[offsets[l]!++] = s;
  }
  return { maxBits, counts, symbols };
};

export const FIXED_LIT_LENGTHS = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return lens;
})();

export const FIXED_DIST_LENGTHS = new Uint8Array(32).fill(5);
const FIXED_DECODE_LIT = buildDecodeHuff(FIXED_LIT_LENGTHS);
const FIXED_DECODE_DIST = buildDecodeHuff(FIXED_DIST_LENGTHS);

const readInflateByte = (r: InflateBitReader): number => {
  while (r.partIdx < r.parts.length) {
    const part = r.parts[r.partIdx]!;
    if (r.partPos < part.length) return part[r.partPos++]!;
    r.partIdx += 1;
    r.partPos = 0;
  }
  r.fail('corrupt', 'Unexpected end of PNG DEFLATE stream.');
};

const readInflateBit = (r: InflateBitReader): number => {
  if (r.bitCount === 0) {
    r.bitBuf = readInflateByte(r);
    r.bitCount = 8;
  }
  const bit = r.bitBuf & 1;
  r.bitBuf >>>= 1;
  r.bitCount -= 1;
  return bit;
};

const readInflateBits = (r: InflateBitReader, count: number): number => {
  let out = 0;
  for (let i = 0; i < count; i += 1) out |= readInflateBit(r) << i;
  return out;
};

const decodeHuffSym = (r: InflateBitReader, h: DecodeHuffTable): number => {
  let code = 0;
  let first = 0;
  let idx = 0;
  for (let len = 1; len <= h.maxBits; len += 1) {
    code |= readInflateBit(r);
    const count = h.counts[len]!;
    if (code - count < first) return h.symbols[idx + (code - first)]!;
    idx += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  r.fail('corrupt', 'Invalid PNG DEFLATE Huffman symbol.');
};

const readDynamicHuff = (
  r: InflateBitReader,
): { readonly lit: DecodeHuffTable; readonly dist: DecodeHuffTable } => {
  const hlit = readInflateBits(r, 5) + 257;
  const hdist = readInflateBits(r, 5) + 1;
  const hclen = readInflateBits(r, 4) + 4;
  const clLens = new Uint8Array(19);
  for (let i = 0; i < hclen; i += 1) clLens[DEFLATE_CL_ORDER[i]!] = readInflateBits(r, 3);
  const clTree = buildDecodeHuff(clLens);
  const combined = new Uint8Array(hlit + hdist);
  let i = 0;
  while (i < combined.length) {
    const sym = decodeHuffSym(r, clTree);
    if (sym < 16) {
      combined[i++] = sym;
      continue;
    }
    const repeat =
      sym === 16
        ? 3 + readInflateBits(r, 2)
        : sym === 17
          ? 3 + readInflateBits(r, 3)
          : 11 + readInflateBits(r, 7);
    if (sym === 16 && i === 0) r.fail('corrupt', 'Invalid PNG DEFLATE repeat code.');
    const val = sym === 16 ? combined[i - 1]! : 0;
    combined.fill(val, i, Math.min(combined.length, i + repeat));
    i += repeat;
  }
  return {
    lit: buildDecodeHuff(combined.subarray(0, hlit)),
    dist: buildDecodeHuff(combined.subarray(hlit)),
  };
};

const growInflateOut = (buf: InflateOut, needed: number): void => {
  const nextCap = Math.min(buf.maxBytes, Math.max(needed, buf.data.length * 2));
  const next = new Uint8Array(nextCap);
  next.set(buf.data);
  buf.data = next;
};

const inflateBackRef = (
  r: InflateBitReader,
  dist: DecodeHuffTable,
  out: InflateOut,
  sym: number,
): void => {
  const lenIdx = sym - 257;
  if (lenIdx < 0 || lenIdx >= DEFLATE_LEN_BASE.length) {
    r.fail('corrupt', 'Invalid PNG DEFLATE length code.');
  }
  const length = DEFLATE_LEN_BASE[lenIdx]! + readInflateBits(r, DEFLATE_LEN_EXTRA[lenIdx]!);
  const dSym = decodeHuffSym(r, dist);
  if (dSym >= DEFLATE_DIST_BASE.length) r.fail('corrupt', 'Invalid PNG DEFLATE distance code.');
  const distance = DEFLATE_DIST_BASE[dSym]! + readInflateBits(r, DEFLATE_DIST_EXTRA[dSym]!);
  const nextLen = out.len + length;
  if (distance <= 0 || distance > out.len || nextLen > out.maxBytes) {
    r.fail('corrupt', 'Invalid PNG DEFLATE back-reference.');
  }
  if (nextLen > out.data.length) growInflateOut(out, nextLen);
  const data = out.data;
  let pos = out.len;
  for (let k = 0; k < length; k += 1) data[pos] = data[pos++ - distance]!;
  out.len = pos;
};

const inflateHuffmanBlock = (
  r: InflateBitReader,
  lit: DecodeHuffTable,
  dist: DecodeHuffTable,
  out: InflateOut,
): void => {
  while (true) {
    const sym = decodeHuffSym(r, lit);
    if (sym === 256) break;
    if (sym < 256) {
      if (out.len >= out.maxBytes) r.fail('budget', 'PNG DEFLATE output exceeds expected size.');
      if (out.len >= out.data.length) growInflateOut(out, out.len + 1);
      out.data[out.len++] = sym;
    } else inflateBackRef(r, dist, out, sym);
  }
};

const inflateStoredBlock = (r: InflateBitReader, out: InflateOut): void => {
  r.bitBuf = 0;
  r.bitCount = 0;
  const len = readInflateByte(r) | (readInflateByte(r) << 8);
  const nlen = readInflateByte(r) | (readInflateByte(r) << 8);
  const nextLen = out.len + len;
  if ((len ^ nlen) !== 0xffff || nextLen > out.maxBytes) {
    r.fail('corrupt', 'Corrupted PNG DEFLATE stored block.');
  }
  if (nextLen > out.data.length) growInflateOut(out, nextLen);
  const data = out.data;
  let pos = out.len;
  for (let i = 0; i < len; i += 1) data[pos++] = readInflateByte(r);
  out.len = pos;
};

/** Inflate concatenated zlib-wrapped DEFLATE chunks with exact or progressive output allocation. */
export const inflatePngScanlines = (
  parts: readonly Uint8Array[],
  maxBytes: number,
  stride: number,
  options: InflateZlibOptions = {},
): Uint8Array => {
  const onError = options.onError ?? ((_, message) => new Error(message));
  const fail = (kind: DeflateErrorKind, message: string): never => {
    throw onError(kind, message);
  };
  const reader: InflateBitReader = {
    parts,
    partIdx: 0,
    partPos: 0,
    bitBuf: 0,
    bitCount: 0,
    fail,
  };
  const cmf = readInflateByte(reader);
  const flg = readInflateByte(reader);
  if (
    options.validateHeader &&
    ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0 || (flg & 0x20) !== 0)
  ) {
    fail('corrupt', 'Invalid PNG zlib stream header.');
  }
  const initialCap = options.preallocate ? maxBytes : Math.min(1024, Math.max(1, maxBytes));
  const out: InflateOut = {
    data: new Uint8Array(initialCap),
    len: 0,
    maxBytes,
  };
  let final = 0;
  while (final === 0) {
    final = readInflateBit(reader);
    const btype = readInflateBits(reader, 2);
    if (btype === 0) inflateStoredBlock(reader, out);
    else if (btype === 1) inflateHuffmanBlock(reader, FIXED_DECODE_LIT, FIXED_DECODE_DIST, out);
    else if (btype === 2) {
      const trees = readDynamicHuff(reader);
      inflateHuffmanBlock(reader, trees.lit, trees.dist, out);
    } else fail('corrupt', 'Unsupported PNG DEFLATE block type.');
  }
  if (out.len !== maxBytes) {
    fail('corrupt', 'PNG scanline byte count mismatch.');
  }
  for (let offset = 0; offset < out.len; offset += stride) {
    const filter = out.data[offset]!;
    if (!pngPredictors[filter]) fail('corrupt', `Invalid PNG filter byte ${filter}.`);
  }
  return out.data;
};

const paethPred = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** The PNG filter byte selects None, Sub, Up, Average or Paeth, in that order. */
export const pngPredictors: readonly ((a: number, b: number, c: number) => number)[] = [
  () => 0,
  (a) => a,
  (_, b) => b,
  (a, b) => (a + b) >> 1,
  paethPred,
];
