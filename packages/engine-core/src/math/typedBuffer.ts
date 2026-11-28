const nextCapacity = (current: number, needed: number): number => {
  let cap = Math.max(1, current);
  while (cap < needed) cap *= 2;
  return cap;
};

interface TypedNumericArray extends ArrayLike<number> {
  readonly length: number;
  [index: number]: number;
  set(array: ArrayLike<number>, offset?: number): void;
  subarray(begin?: number, end?: number): TypedNumericArray;
}

class GrowableTypedBase<T extends TypedNumericArray> {
  protected data: T;
  protected len = 0;

  constructor(
    private readonly allocate: (capacity: number) => T,
    initialCapacity = 64,
  ) {
    this.data = allocate(Math.max(1, initialCapacity | 0));
  }

  get length(): number {
    return this.len;
  }

  get capacity(): number {
    return this.data.length;
  }

  ensure(extra: number): void {
    const needed = this.len + extra;
    if (needed <= this.data.length) return;
    const next = this.allocate(nextCapacity(this.data.length, needed));
    next.set(this.data.subarray(0, this.len));
    this.data = next;
  }

  at(index: number): number {
    return this.data[index]!;
  }

  set(index: number, value: number): void {
    this.data[index] = value;
  }

  push(v0: number): void {
    this.ensure(1);
    this.data[this.len++] = v0;
  }

  push2(v0: number, v1: number): void {
    this.ensure(2);
    const i = this.len;
    this.data[i] = v0;
    this.data[i + 1] = v1;
    this.len = i + 2;
  }

  push3(v0: number, v1: number, v2: number): void {
    this.ensure(3);
    const i = this.len;
    this.data[i] = v0;
    this.data[i + 1] = v1;
    this.data[i + 2] = v2;
    this.len = i + 3;
  }

  pushArray(src: ArrayLike<number>): void {
    const count = src.length;
    if (count === 0) return;
    this.ensure(count);
    this.data.set(src, this.len);
    this.len += count;
  }

  truncate(nextLen: number): void {
    this.len = nextLen <= 0 ? 0 : nextLen < this.len ? nextLen : this.len;
  }

  clear(): void {
    this.len = 0;
  }
}

/**
 * Growable Float32 buffer with 2x capacity doubling and zero-copy subarray views.
 */
export class GrowableFloat32 extends GrowableTypedBase<Float32Array> {
  constructor(initialCapacity = 64) {
    super((cap) => new Float32Array(cap), initialCapacity);
  }

  /** Returns a zero-copy view of the populated prefix `[0, length)`. */
  subarray(): Float32Array {
    return this.data.subarray(0, this.len);
  }

  toArray(): number[] {
    return Array.from(this.subarray());
  }
}

/**
 * Growable Float64 buffer with 2x capacity doubling for float64-exact geometry attributes.
 */
export class GrowableFloat64 extends GrowableTypedBase<Float64Array> {
  constructor(initialCapacity = 64) {
    super((cap) => new Float64Array(cap), initialCapacity);
  }

  /** Returns a zero-copy view of the populated prefix `[0, length)`. */
  subarray(): Float64Array {
    return this.data.subarray(0, this.len);
  }

  toArray(): number[] {
    return Array.from(this.subarray());
  }
}

/**
 * Growable Uint32 buffer with 2x capacity doubling and zero-copy subarray views.
 */
export class GrowableUint32 extends GrowableTypedBase<Uint32Array> {
  constructor(initialCapacity = 64) {
    super((cap) => new Uint32Array(cap), initialCapacity);
  }

  push6(v0: number, v1: number, v2: number, v3: number, v4: number, v5: number): void {
    this.ensure(6);
    const i = this.len;
    this.data[i] = v0;
    this.data[i + 1] = v1;
    this.data[i + 2] = v2;
    this.data[i + 3] = v3;
    this.data[i + 4] = v4;
    this.data[i + 5] = v5;
    this.len = i + 6;
  }

  pushQuadIndices(base: number, flip: boolean): void {
    if (flip) this.push6(base + 1, base + 2, base + 3, base + 1, base + 3, base);
    else this.push6(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  pushOffset(src: ArrayLike<number>, offset: number): void {
    const count = src.length;
    if (count === 0) return;
    this.ensure(count);
    const dst = this.data;
    const base = this.len;
    for (let i = 0; i < count; i += 1) dst[base + i] = offset + src[i]!;
    this.len = base + count;
  }

  /** Returns a zero-copy view of the populated prefix `[0, length)`. */
  subarray(): Uint32Array {
    return this.data.subarray(0, this.len);
  }

  toArray(): number[] {
    return Array.from(this.subarray());
  }
}
