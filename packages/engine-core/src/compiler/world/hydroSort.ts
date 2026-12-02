export class MinHeap {
  private idx: Int32Array;
  private key: Float64Array;
  private len = 0;
  lastPriority = 0;

  constructor(capacity: number) {
    const cap = Math.max(16, capacity);
    this.idx = new Int32Array(cap);
    this.key = new Float64Array(cap);
  }

  get size(): number {
    return this.len;
  }

  push(index: number, priority: number): void {
    const pos = this.len;
    if (pos >= this.idx.length) this.grow();
    this.idx[pos] = index;
    this.key[pos] = priority;
    this.len = pos + 1;
    this.siftUp(pos);
  }

  private grow(): void {
    const nextCap = this.idx.length * 2;
    const nextIdx = new Int32Array(nextCap);
    const nextKey = new Float64Array(nextCap);
    nextIdx.set(this.idx);
    nextKey.set(this.key);
    this.idx = nextIdx;
    this.key = nextKey;
  }

  popIndex(): number {
    const index = this.idx[0]!;
    this.lastPriority = this.key[0]!;
    const lastPos = this.len - 1;
    this.len = lastPos;
    if (lastPos > 0) {
      this.idx[0] = this.idx[lastPos]!;
      this.key[0] = this.key[lastPos]!;
      this.siftDown(0);
    }
    return index;
  }

  private siftUp(pos: number): void {
    let i = pos;
    const idx = this.idx;
    const key = this.key;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (key[p]! <= key[i]!) break;
      const ti = idx[i]!;
      const tk = key[i]!;
      idx[i] = idx[p]!;
      key[i] = key[p]!;
      idx[p] = ti;
      key[p] = tk;
      i = p;
    }
  }

  private siftDown(pos: number): void {
    let i = pos;
    const n = this.len;
    const idx = this.idx;
    const key = this.key;
    while (true) {
      const l = i * 2 + 1;
      const r = l + 1;
      let best = i;
      if (l < n && key[l]! < key[best]!) best = l;
      if (r < n && key[r]! < key[best]!) best = r;
      if (best === i) break;
      const ti = idx[i]!;
      const tk = key[i]!;
      idx[i] = idx[best]!;
      key[i] = key[best]!;
      idx[best] = ti;
      key[best] = tk;
      i = best;
    }
  }
}

const comesBefore = (a: number, b: number, filled: Float32Array): boolean => {
  const ha = filled[a]!;
  const hb = filled[b]!;
  return ha > hb || (ha === hb && a < b);
};

const insertionSortRange = (
  order: Int32Array,
  filled: Float32Array,
  lo: number,
  hi: number,
): void => {
  for (let i = lo + 1; i <= hi; i += 1) {
    const key = order[i]!;
    let j = i - 1;
    while (j >= lo && comesBefore(key, order[j]!, filled)) {
      order[j + 1] = order[j]!;
      j -= 1;
    }
    order[j + 1] = key;
  }
};

const swapOrder = (order: Int32Array, a: number, b: number): void => {
  const t = order[a]!;
  order[a] = order[b]!;
  order[b] = t;
};

const partitionHeightRange = (
  order: Int32Array,
  filled: Float32Array,
  lo: number,
  hi: number,
): number => {
  const mid = (lo + hi) >> 1;
  if (comesBefore(order[mid]!, order[lo]!, filled)) swapOrder(order, lo, mid);
  if (comesBefore(order[hi]!, order[lo]!, filled)) swapOrder(order, lo, hi);
  if (comesBefore(order[mid]!, order[hi]!, filled)) swapOrder(order, mid, hi);
  const pivot = order[hi]!;
  let i = lo - 1;
  for (let j = lo; j < hi; j += 1) {
    if (comesBefore(order[j]!, pivot, filled)) {
      i += 1;
      swapOrder(order, i, j);
    }
  }
  const p = i + 1;
  order[hi] = order[p]!;
  order[p] = pivot;
  return p;
};

/** In-place iterative quicksort ordering grid indices by descending height then ascending index. */
export const sortOrderByHeightDesc = (order: Int32Array, filled: Float32Array): void => {
  if (order.length <= 1) return;
  const stackLo = new Int32Array(64);
  const stackHi = new Int32Array(64);
  let sp = 1;
  stackLo[0] = 0;
  stackHi[0] = order.length - 1;
  while (sp > 0) {
    sp -= 1;
    let lo = stackLo[sp]!;
    let hi = stackHi[sp]!;
    while (hi - lo > 16) {
      const p = partitionHeightRange(order, filled, lo, hi);
      if (p - lo < hi - p) {
        stackLo[sp] = p + 1;
        stackHi[sp] = hi;
        sp += 1;
        hi = p - 1;
      } else {
        stackLo[sp] = lo;
        stackHi[sp] = p - 1;
        sp += 1;
        lo = p + 1;
      }
    }
    if (hi > lo) insertionSortRange(order, filled, lo, hi);
  }
};
