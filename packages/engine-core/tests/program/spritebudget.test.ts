import assert from 'node:assert/strict';
import { compileSpriteDocument, parseSpriteSource } from '../../src/index';

// Deterministic allocation budget for a 256x256, 96-layer sprite compile (#334).
//
// Covered: every full-canvas floating-point or index working buffer, i.e. each Float32Array,
// Float64Array, or Int32Array of at least 256 KiB. That is the shared SDF scratch fields (distance,
// coverage, gradients, blade spine), SDF fields retained for `clip_to` consumers, the four stage
// RGBA accumulators, raster-only base tones, outline distance/nearest fields, and the transparent-RGB bleed queue.
// Not covered: 8-bit output rasters and PNG bytes, the final stage's evidence objects, and
// allocations smaller than one full-canvas field.

const readRawSprite = (source: string, file: string) => {
  const parsed = parseSpriteSource(source, file);
  assert.equal(parsed.kind, 'sprite');
  return {
    masks: parsed.masks,
    materials: parsed.materials,
    item: parsed.item!,
  };
};

const buildScaleSpriteSource = (withClipChains: boolean): string => {
  const lines = [
    'ashfox 1',
    'sprite scale96 {',
    '  export material steel { ramp { mode = auto; base = #7b93a8; preset = metal; } }',
    '  export material gold { ramp { mode = auto; base = #d8a642; preset = warm; } }',
    '  profile = item;',
    '  canvas = (256px, 256px);',
  ];
  for (let i = 0; i < 96; i += 1) {
    const col = i % 12;
    const row = Math.floor(i / 12);
    const cx = 16 + col * 20;
    const cy = 20 + row * 28;
    const mat = i % 2 === 0 ? 'steel' : 'gold';
    const isClipped = withClipChains && i % 4 !== 0;
    const clipParent = `layer_${Math.floor(i / 4) * 4}`;
    lines.push(`  ellipse layer_${i} {`);
    lines.push(
      `    cx = ${cx}px; cy = ${cy}px; rx = ${isClipped ? 6 : 9}px; ry = ${isClipped ? 6 : 9}px;`,
    );
    lines.push(`    material = ${mat};`);
    lines.push('    shade { form = round; model = metal; light = top_left; contrast = 2; }');
    if (isClipped) lines.push(`    clip_to = ${clipParent};`);
    lines.push('  }');
  }
  lines.push('}');
  return lines.join('\n');
};

const MIB = 1024 * 1024;
const FIELD_BYTES = 256 * 256 * 4;

/**
 * Tracks working buffers without relying on garbage collection. A buffer counts as live from its
 * allocation until the compiler drops it from the keyed map that retains it; a buffer that is never
 * dropped stays live to the end, so the reported peak can only overstate compiler-owned memory.
 */
const measureWorkingBuffers = (raw: unknown, file: string) => {
  const live = new Set<unknown>();
  const allocations: number[] = [];
  let liveBytes = 0;
  let peakLiveBytes = 0;
  const trackAllocations = <T extends object>(native: T): T =>
    new Proxy(native, {
      construct(target, args) {
        const buffer = Reflect.construct(target as new () => ArrayBufferView, args);
        if (buffer.byteLength >= FIELD_BYTES) {
          allocations.push(buffer.byteLength);
          live.add(buffer);
          liveBytes += buffer.byteLength;
          peakLiveBytes = Math.max(peakLiveBytes, liveBytes);
        }
        return buffer;
      },
    });
  const { Float32Array: nativeF32, Float64Array: nativeF64, Int32Array: nativeI32 } = globalThis;
  const nativeDelete = Map.prototype.delete;
  globalThis.Float32Array = trackAllocations(nativeF32);
  globalThis.Float64Array = trackAllocations(nativeF64);
  globalThis.Int32Array = trackAllocations(nativeI32);
  Map.prototype.delete = function (this: Map<unknown, unknown>, key: unknown): boolean {
    const value = this.get(key);
    if (live.delete(value)) liveBytes -= (value as ArrayBufferView).byteLength;
    return nativeDelete.call(this, key);
  };
  try {
    const result = compileSpriteDocument(raw, file);
    assert.equal(result.ok, true);
  } finally {
    globalThis.Float32Array = nativeF32;
    globalThis.Float64Array = nativeF64;
    globalThis.Int32Array = nativeI32;
    Map.prototype.delete = nativeDelete;
  }
  return {
    count: allocations.length,
    cumulativeBytes: allocations.reduce((sum, bytes) => sum + bytes, 0),
    maxSingleBytes: Math.max(...allocations),
    peakLiveBytes,
  };
};

const measureScale = (withClipChains: boolean, file: string) =>
  measureWorkingBuffers(readRawSprite(buildScaleSpriteSource(withClipChains), file), file);

// 4 scratch SDF fields (4 * 256 KiB) + 4 stage RGBA buffers (4 * 1 MiB) = 5 MiB while painting, then
// one 256 KiB bleed queue. Before #334 painting alone allocated >= 388 MiB cumulatively.
const unclipped = measureScale(false, 'scale-unclipped.ashfox');
assert.deepEqual(unclipped, {
  count: 9,
  cumulativeBytes: 5 * MIB + FIELD_BYTES,
  maxSingleBytes: MIB,
  peakLiveBytes: 5 * MIB + FIELD_BYTES,
});

// The 24 clip parents each allocate one retained SDF field, adding 6 MiB cumulatively. Each parent's
// last consumer precedes the next parent, so at most one retained field is live, and none remain
// when the bleed queue is allocated: the peak matches the unclipped compile. Keeping consumed
// fields live would raise it to 11.25 MiB.
const clipped = measureScale(true, 'scale-clipped.ashfox');
assert.deepEqual(clipped, {
  count: 33,
  cumulativeBytes: 11 * MIB + FIELD_BYTES,
  maxSingleBytes: MIB,
  peakLiveBytes: 5 * MIB + FIELD_BYTES,
});

console.log(
  `sprite budget ok | 256x256x96 peak unclipped=${unclipped.peakLiveBytes / MIB}MiB clipped=${clipped.peakLiveBytes / MIB}MiB`,
);
