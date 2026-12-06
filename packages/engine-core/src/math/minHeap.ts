/** Binary min-heap keyed by float64 priority storing 32-bit integer indices. */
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

  clear(): void {
    this.len = 0;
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
