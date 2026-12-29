import type {
  DeltaDocument,
  DeltaCell,
  DeltaEntity,
  DeltaWindow,
} from '../../../../spec/gameplay/delta';

export class DeltaError extends Error {
  constructor(
    readonly code: 'invalid' | 'oversized' | 'stale' | 'busy' | 'unavailable' | 'application',
  ) {
    super(code);
  }
}
export function deltaRequire(ok: unknown, code: DeltaError['code'] = 'invalid'): asserts ok {
  if (!ok) throw new DeltaError(code);
}

const deltaBytes = 8 * 1024 * 1024;
const deltaEncoder = new TextEncoder();
const deltaDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class DeltaStream {
  offset = 0;
  credit = 65536;
  view: DataView;
  constructor(readonly input?: Uint8Array) {
    deltaRequire(!input || input.length <= deltaBytes, 'oversized');
    this.view = input
      ? new DataView(input.buffer, input.byteOffset, input.byteLength)
      : new DataView(new ArrayBuffer(512));
  }
  take(n: number) {
    const at = this.offset;
    this.offset += n;
    if (this.offset > this.view.byteLength) {
      deltaRequire(!this.input);
      deltaRequire(this.offset <= deltaBytes, 'oversized');
      const next = new Uint8Array(
        Math.min(deltaBytes, Math.max(this.view.byteLength * 2, this.offset)),
      );
      next.set(new Uint8Array(this.view.buffer));
      this.view = new DataView(next.buffer);
    }
    return at;
  }
  number(width: number, value?: number, signed = false) {
    const i = this.take(width);
    if (this.input) {
      if (width === 1) return this.view.getUint8(i);
      if (width === 2) return this.view.getUint16(i, true);
      if (width === 4) return signed ? this.view.getInt32(i, true) : this.view.getUint32(i, true);
      return Number(this.view.getBigUint64(i, true));
    }
    deltaRequire(value !== undefined && Number.isSafeInteger(value));
    const max = 2 ** (width * 8 - Number(signed));
    deltaRequire(value >= (signed ? -max : 0) && value < max);
    if (width === 1) this.view.setUint8(i, value);
    else if (width === 2) this.view.setUint16(i, value, true);
    else if (width === 4) this.view.setInt32(i, value, true);
    else this.view.setBigUint64(i, BigInt(value), true);
    return value;
  }
  real(value?: number) {
    const i = this.take(8);
    if (this.input) value = this.view.getFloat64(i, true);
    deltaRequire(
      value !== undefined && Number.isFinite(value) && (!this.input || !Object.is(value, -0)),
    );
    if (!this.input) this.view.setFloat64(i, value || 0, true);
    return value || 0;
  }
  string(value?: string) {
    if (!this.input)
      deltaRequire(
        typeof value === 'string' && value.length <= 1024 && !/[\uD800-\uDFFF]/u.test(value),
      );
    const bytes = this.input ? undefined : deltaEncoder.encode(value);
    const length = this.number(2, bytes?.length);
    deltaRequire(length > 0 && length <= 1024);
    const i = this.take(length);
    if (bytes) new Uint8Array(this.view.buffer, i, length).set(bytes);
    else value = deltaDecoder.decode(this.input!.subarray(i, i + length));
    deltaRequire(value && value.trim() && !/\p{Cc}/u.test(value));
    return value;
  }
}
type DeltaField<T> = (s: DeltaStream, v?: T) => T;
const deltaText: DeltaField<string> = (s, v) => s.string(v);
const deltaReal: DeltaField<number> = (s, v) => s.real(v);
const deltaCount: DeltaField<number> = (s, v) => {
  const n = s.number(8, v);
  deltaRequire(Number.isSafeInteger(n));
  return n;
};
const deltaInt: DeltaField<number> = (s, v) => s.number(4, v, true);
function deltaEnum<const T extends readonly (string | boolean)[]>(
  ...tags: T
): DeltaField<T[number]> {
  return (s, v) => {
    const tag = tags[s.number(1, v === undefined ? undefined : tags.indexOf(v))];
    deltaRequire(tag !== undefined);
    return tag;
  };
}
const deltaBool = deltaEnum(false, true);
function deltaOptional<T>(field: DeltaField<T>): DeltaField<T | undefined> {
  return (s, v) => (deltaBool(s, v !== undefined) ? field(s, v) : undefined);
}
function deltaList<T>(field: DeltaField<T>): DeltaField<T[]> {
  return (s, v) => {
    const n = s.number(4, v?.length);
    deltaRequire(n <= s.credit, 'oversized');
    s.credit -= n;
    const rows: T[] = [];
    for (let i = 0; i < n; i++) rows.push(field(s, v?.[i]));
    return rows;
  };
}
function deltaTriple<T>(field: DeltaField<T>): DeltaField<readonly [T, T, T]> {
  return (s, v) => [field(s, v?.[0]), field(s, v?.[1]), field(s, v?.[2])];
}
function deltaRecord<T>(fields: {
  [K in keyof T]-?: DeltaField<T[K]>;
}): DeltaField<T> {
  return (s, v) => {
    const row = {} as T;
    for (const key in fields) row[key] = fields[key](s, v?.[key]);
    return row;
  };
}
const deltaPoint = deltaTriple(deltaReal);
const deltaActor = deltaRecord<DeltaEntity>({
  id: deltaText,
  asset: deltaText,
  frame: deltaRecord({ pos: deltaPoint, basis: deltaTriple(deltaPoint) }),
  action: deltaOptional(
    deltaRecord({
      clip: deltaText,
      priority: deltaInt,
      loop: deltaBool,
      extractTravel: deltaBool,
      interruptible: deltaBool,
      time: deltaReal,
      cycle: deltaCount,
      consumed: deltaCount,
    }),
  ),
  link: deltaOptional(
    deltaRecord({
      parent: deltaText,
      socket: deltaText,
      role: deltaEnum('equipment', 'seat', 'cargo'),
      velocity: deltaPoint,
    }),
  ),
  motion: deltaOptional(deltaRecord({ velocity: deltaPoint, yaw: deltaReal })),
});
export function sameDeltaEntity(a: DeltaEntity, b: DeltaEntity) {
  const left = new DeltaStream(),
    right = new DeltaStream();
  deltaActor(left, a);
  deltaActor(right, b);
  return (
    left.offset === right.offset &&
    new Uint8Array(left.view.buffer, 0, left.offset).every((v, i) => v === right.view.getUint8(i))
  );
}
const deltaRow = deltaRecord<DeltaDocument>({
  world: deltaText,
  baseDigest: deltaText,
  revision: deltaCount,
  tick: deltaCount,
  period: deltaReal,
  cells: deltaList<DeltaCell>((s, value) => {
    const cell = deltaTriple(deltaInt)(s, value?.cell);
    const blockId = s.number(2, value?.blockId);
    if (value)
      deltaRequire(
        Number.isInteger(value.facing) &&
          value.facing >= 0 &&
          value.facing < 4 &&
          Number.isInteger(value.state) &&
          value.state >= 0 &&
          value.state < 16,
      );
    const bits = s.number(1, value && value.state * 4 + value.facing);
    deltaRequire(bits < 64 && (blockId !== 0 || bits === 0));
    return { cell, blockId, facing: bits & 3, state: bits >> 2 };
  }),
  removed: deltaList(deltaText),
  entities: deltaList(deltaActor),
  interactions: deltaList(
    deltaRecord({
      id: deltaText,
      revision: deltaCount,
      active: deltaBool,
      blocked: deltaBool,
      value: deltaReal,
    }),
  ),
  sequences: deltaList(deltaRecord({ id: deltaText, sequence: deltaCount })),
  windows: deltaList(
    deltaRecord<DeltaWindow>({
      id: deltaText,
      event: deltaText,
      cycle: deltaCount,
      kind: deltaEnum('hit_window', 'i_frame', 'projectile_release'),
      start: deltaReal,
      repeat: deltaBool,
      targets: deltaList(deltaText),
      features: deltaList(deltaText),
      projectile: deltaOptional(
        deltaRecord({
          origin: deltaPoint,
          velocity: deltaPoint,
          gravity: deltaPoint,
          radius: deltaReal,
          lifetime: deltaReal,
        }),
      ),
    }),
  ),
});
const deltaMagic = 0x44584641;
/** A bounded owned copy in field order. Reuse the writer's checked traversal. */
export function copyDelta(doc: DeltaDocument) {
  const s = new DeltaStream();
  s.take(5);
  return deltaRow(s, doc);
}
export function encodeDelta(doc: DeltaDocument) {
  const s = new DeltaStream();
  s.number(4, deltaMagic);
  s.number(1, 2);
  deltaRow(s, doc);
  return new Uint8Array(s.view.buffer.slice(0, s.offset));
}
export function decodeDelta(bytes: Uint8Array) {
  try {
    const s = new DeltaStream(bytes);
    deltaRequire(s.number(4) === deltaMagic && s.number(1) === 2);
    const doc = deltaRow(s);
    deltaRequire(s.offset === bytes.length);
    return doc;
  } catch (e) {
    if (e instanceof DeltaError) throw e;
    throw new DeltaError('invalid');
  }
}
