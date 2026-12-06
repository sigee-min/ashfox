export const reverseBits = (value: number, bits: number): number => {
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
