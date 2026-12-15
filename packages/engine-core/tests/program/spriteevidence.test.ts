import assert from 'node:assert/strict';
import { compileSpriteDocument, parseSpriteSource, readSpriteDocument } from '../../src/index';
import type { SpritePixelEvidence } from '../../src/compiler/sprite/contract';
import { paintSpriteStages } from '../../src/compiler/sprite/paint';
import { buildMaterialRamps } from '../../src/compiler/sprite/ramp';

const readRawSprite = (source: string, file: string) => {
  const parsed = parseSpriteSource(source, file);
  assert.equal(parsed.kind, 'sprite');
  return {
    masks: parsed.masks,
    materials: parsed.materials,
    item: parsed.item!,
  };
};

interface SlotTrackingResult<T> {
  readonly result: T;
  readonly slotArrays: readonly unknown[][];
  readonly slotCopies: number;
}

/**
 * Captures every `total`-length null-filled JS Array allocated during `fn` and counts any
 * `.map`, `.slice`, or `Array.from` copy triggered on a captured slot array.
 */
const trackEvidenceSlotArray = <T>(total: number, fn: () => T): SlotTrackingResult<T> => {
  const slotArrays: unknown[][] = [];
  const tracked = new Set<unknown>();
  let slotCopies = 0;
  const nativeFill = Array.prototype.fill;
  const nativeMap = Array.prototype.map;
  const nativeSlice = Array.prototype.slice;
  const nativeFrom = Array.from;

  Array.prototype.fill = new Proxy(nativeFill, {
    apply(target, thisArg: unknown[], args: Parameters<typeof nativeFill>) {
      if (
        args[0] === null &&
        thisArg.length === total &&
        args[1] === undefined &&
        args[2] === undefined
      ) {
        slotArrays.push(thisArg);
        tracked.add(thisArg);
      }
      return Reflect.apply(target, thisArg, args);
    },
  });
  Array.prototype.map = new Proxy(nativeMap, {
    apply(target, thisArg, args) {
      if (tracked.has(thisArg)) slotCopies += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });
  Array.prototype.slice = new Proxy(nativeSlice, {
    apply(target, thisArg, args) {
      if (tracked.has(thisArg)) slotCopies += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });
  Array.from = new Proxy(nativeFrom, {
    apply(target, thisArg, args) {
      if (tracked.has(args[0])) slotCopies += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });

  try {
    return { result: fn(), slotArrays, slotCopies };
  } finally {
    Array.prototype.fill = nativeFill;
    Array.prototype.map = nativeMap;
    Array.prototype.slice = nativeSlice;
    Array.from = nativeFrom;
  }
};

const assertEvidenceFrozenAndValid = (
  evidence: readonly (SpritePixelEvidence | null)[],
  expectedLength: number,
  label: string,
): { readonly nonNullCount: number; readonly nullCount: number } => {
  assert.equal(evidence.length, expectedLength, `${label}: length`);
  assert.equal(Object.isFrozen(evidence), true, `${label}: outer array must be frozen`);
  assert.throws(() => {
    'use strict';
    (evidence as (SpritePixelEvidence | null)[])[0] = null;
  }, TypeError);
  assert.throws(() => {
    'use strict';
    (evidence as (SpritePixelEvidence | null)[]).push(null);
  }, TypeError);

  let nonNullCount = 0;
  let nullCount = 0;
  let checkedEntryMutation = false;
  for (let i = 0; i < evidence.length; i += 1) {
    const entry = evidence[i];
    assert.notEqual(entry, undefined, `${label}: slot ${i} must not be undefined`);
    if (entry === null) {
      nullCount += 1;
      continue;
    }
    nonNullCount += 1;
    assert.equal(Object.isFrozen(entry), true, `${label}: entry at ${i} must be frozen`);
    if (!checkedEntryMutation) {
      checkedEntryMutation = true;
      assert.throws(() => {
        'use strict';
        (entry as { layer: string }).layer = 'mutated';
      }, TypeError);
    }
  }
  return { nonNullCount, nullCount };
};

// 1. Mixed item sprite: shapes, clip_to, pattern, erase, outline + inner_rim.
const mixedItemSource = `ashfox 1
sprite badge_item {
  export resource steel : material { ramp { mode = auto; base = #7b93a8; preset = metal; } }
  export resource gold : material { ramp { mode = auto; base = #d8a642; preset = warm; } }
  profile = item;
  canvas = (64px, 64px);
  ellipse body {
    cx = 32px; cy = 32px; rx = 18px; ry = 18px;
    material = steel;
    shade { form = round; model = metal; light = top_left; contrast = 2; }
  }
  ellipse crest {
    cx = 32px; cy = 32px; rx = 10px; ry = 10px;
    material = gold;
    shade { form = round; model = gold; light = top_left; contrast = 2; }
    clip_to = body;
  }
  pattern sheen {
    material = steel;
    pattern stripe { axis = x; period = 4px; width = 2px; offset = 0px; }
    clip_to = crest;
    alpha = 0.5;
  }
  erase hole {
    ellipse { cx = 32px; cy = 32px; rx = 4px; ry = 4px; }
  }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`;

const mixedRaw = readRawSprite(mixedItemSource, 'badge_item.ashfox');
const mixedTracked = trackEvidenceSlotArray(64 * 64, () =>
  compileSpriteDocument(mixedRaw, 'badge_item.ashfox'),
);
assert.equal(mixedTracked.result.ok, true);
assert.equal(mixedTracked.slotArrays.length, 1, 'mixed item allocates one evidence slot array');
assert.equal(mixedTracked.slotCopies, 0, 'mixed item must not copy evidence slot array');
if (!mixedTracked.result.ok) throw new Error('expected mixed item compile to succeed');

const mixedProd = mixedTracked.result.products[0]!;
assert.equal(
  Object.is(mixedProd.evidence, mixedTracked.slotArrays[0]),
  true,
  'published evidence must reuse the exclusively owned finalCanvas slot array',
);
const mixedCounts = assertEvidenceFrozenAndValid(mixedProd.evidence, 64 * 64, 'mixed-item');
assert.ok(mixedCounts.nonNullCount > 0 && mixedCounts.nullCount > 0);

// Boundary & index fidelity: untouched corners, erased center, parent, clipped crest, outline.
assert.equal(mixedProd.evidence[0], null, 'top-left corner must be null');
assert.equal(mixedProd.evidence[64 * 64 - 1], null, 'bottom-right corner must be null');
assert.equal(mixedProd.evidence[32 * 64 + 32], null, 'erased hole center must be null');
assert.equal(mixedProd.raster.rgba.copy()[(32 * 64 + 32) * 4 + 3], 0);

const bodyEntry = mixedProd.evidence[32 * 64 + 17];
assert.ok(bodyEntry !== null && bodyEntry !== undefined);
assert.equal(bodyEntry.layer, 'body');
assert.equal(bodyEntry.op, 'shape');
assert.equal(bodyEntry.pointer, '/item/layers/0');
assert.equal(bodyEntry.material, 'steel');
assert.equal(typeof bodyEntry.baseTone, 'number');
assert.equal(bodyEntry.protected, false);
assert.equal(bodyEntry.patch, null);

const crestEntry = mixedProd.evidence[32 * 64 + 25];
assert.ok(crestEntry !== null && crestEntry !== undefined);
assert.ok(
  crestEntry.layer === 'crest' || crestEntry.layer === 'sheen',
  `expected crest or sheen inside clipped crest, got ${crestEntry.layer}`,
);

const outlineEntries = mixedProd.evidence.filter(
  (entry): entry is SpritePixelEvidence => entry !== null && entry.op === 'outline',
);
assert.ok(outlineEntries.length > 0, 'outline/inner_rim must populate evidence entries');
for (const entry of outlineEntries) {
  assert.equal(entry.layer, 'edge');
  assert.equal(Object.isFrozen(entry), true);
}
assert.throws(() => {
  'use strict';
  (outlineEntries[0]! as { op: string }).op = 'mutated';
}, TypeError);

// 2. Full-coverage tile sprite (100% populated, zero null slots).
const fullTileSource = `ashfox 1
sprite full_tile {
  export resource stone : material { ramp { mode = auto; base = #6e747c; preset = stone; } }
  profile = tile;
  canvas = (64px, 64px);
  fill base {
    material = stone;
    pattern solid {}
  }
}`;

const tileRaw = readRawSprite(fullTileSource, 'full_tile.ashfox');
const tileTracked = trackEvidenceSlotArray(64 * 64, () =>
  compileSpriteDocument(tileRaw, 'full_tile.ashfox'),
);
assert.equal(tileTracked.result.ok, true);
assert.equal(tileTracked.slotArrays.length, 1, 'full tile allocates one evidence slot array');
assert.equal(tileTracked.slotCopies, 0, 'full tile must not copy evidence slot array');
if (!tileTracked.result.ok) throw new Error('expected full tile compile to succeed');

const tileProd = tileTracked.result.products[0]!;
assert.equal(Object.is(tileProd.evidence, tileTracked.slotArrays[0]), true);
const tileCounts = assertEvidenceFrozenAndValid(tileProd.evidence, 64 * 64, 'full-tile');
assert.equal(tileCounts.nullCount, 0);
assert.equal(tileCounts.nonNullCount, 64 * 64);
assert.equal(tileProd.evidence[0]?.layer, 'base');
assert.equal(tileProd.evidence[63]?.layer, 'base');
assert.equal(tileProd.evidence[63 * 64]?.layer, 'base');
assert.equal(tileProd.evidence[64 * 64 - 1]?.layer, 'base');

// 3. Failure/empty boundary: 100% null evidence slots after full erase.
const allErasedSource = `ashfox 1
sprite all_erased {
  export resource stone : material { ramp { mode = auto; base = #6e747c; preset = stone; } }
  profile = item;
  canvas = (64px, 64px);
  rect box {
    x = 8px; y = 8px; width = 48px; height = 48px;
    material = stone;
    shade { form = flat; }
  }
  erase wipe {
    rect { x = 0px; y = 0px; width = 64px; height = 64px; }
  }
}`;

const erasedRaw = readRawSprite(allErasedSource, 'all_erased.ashfox');
const erasedDoc = readSpriteDocument(erasedRaw, 'all_erased.ashfox');
const erasedRamps = buildMaterialRamps(erasedDoc.materials);
const erasedPaintTracked = trackEvidenceSlotArray(64 * 64, () =>
  paintSpriteStages(erasedDoc, erasedRamps),
);
assert.equal(erasedPaintTracked.slotArrays.length, 1);
assert.equal(erasedPaintTracked.slotCopies, 0);
assert.equal(
  Object.is(erasedPaintTracked.result.final.evidence, erasedPaintTracked.slotArrays[0]),
  true,
);
const erasedCounts = assertEvidenceFrozenAndValid(
  erasedPaintTracked.result.final.evidence,
  64 * 64,
  'all-erased',
);
assert.equal(erasedCounts.nonNullCount, 0);
assert.equal(erasedCounts.nullCount, 64 * 64);

const erasedCompile = compileSpriteDocument(erasedRaw, 'all_erased.ashfox');
assert.equal(erasedCompile.ok, false);
if (!erasedCompile.ok) {
  assert.equal(erasedCompile.diagnostics[0]?.code, 'sprite.empty');
}

// 4. Scale boundary: 256x256 (65,536 slots) single allocation, zero copy, full freeze.
const scaleSource = `ashfox 1
sprite scale256 {
  export resource steel : material { ramp { mode = auto; base = #7b93a8; preset = metal; } }
  profile = item;
  canvas = (256px, 256px);
  ellipse disc {
    cx = 128px; cy = 128px; rx = 64px; ry = 64px;
    material = steel;
    shade { form = round; model = metal; light = top_left; contrast = 2; }
  }
  outline rim { mode = dark; strength = 1; }
}`;

const scaleRaw = readRawSprite(scaleSource, 'scale256.ashfox');
const scaleTracked = trackEvidenceSlotArray(256 * 256, () =>
  compileSpriteDocument(scaleRaw, 'scale256.ashfox'),
);
assert.equal(scaleTracked.result.ok, true);
assert.equal(scaleTracked.slotArrays.length, 1, '256x256 allocates exactly one evidence array');
assert.equal(scaleTracked.slotCopies, 0, '256x256 must not copy evidence array during finalize');
if (!scaleTracked.result.ok) throw new Error('expected 256x256 compile to succeed');
const scaleProd = scaleTracked.result.products[0]!;
assert.equal(Object.is(scaleProd.evidence, scaleTracked.slotArrays[0]), true);
const scaleCounts = assertEvidenceFrozenAndValid(scaleProd.evidence, 256 * 256, 'scale-256');
assert.ok(scaleCounts.nonNullCount > 0 && scaleCounts.nullCount > 0);

// 5. Cross-compile isolation & determinism.
const secondMixed = compileSpriteDocument(mixedRaw, 'badge_item.ashfox');
assert.equal(secondMixed.ok, true);
if (!secondMixed.ok) throw new Error('expected second mixed compile to succeed');
const secondProd = secondMixed.products[0]!;
assert.notEqual(
  mixedProd.evidence,
  secondProd.evidence,
  'independent compiles must not alias evidence arrays',
);
assert.deepEqual(secondProd.evidence, mixedProd.evidence);
assert.equal(secondProd.receipt.productHash, mixedProd.receipt.productHash);
assert.equal(secondProd.receipt.pngHash, mixedProd.receipt.pngHash);

// 6. An inner rim changes ownership but preserves the shade used by later patterns.
const paintRim = (layers: string) => {
  const file = 'rim.ashfox';
  const source = `ashfox 1
sprite rim {
  export resource stone : material { ramp { mode = auto; base = #343638; preset = stone; } }
  profile = item;
  canvas = (64px, 64px);
  rect body {
    x = 8px; y = 8px; width = 48px; height = 48px;
    material = stone;
    shade { form = round; light = left; contrast = 2; }
  }
  ${layers}
}`;
  const doc = readSpriteDocument(readRawSprite(source, file), file);
  return paintSpriteStages(doc, buildMaterialRamps(doc.materials));
};

const rim = 'outline edge { mode = dark; strength = 1; inner_rim = true; }';
const bare = paintRim('');
const highlighted = paintRim(rim);
const painted = paintRim(`${rim}
  pattern coat { material = stone; pattern solid {} clip_to = body; }
  pattern finish { material = stone; pattern solid {} clip_to = body; }`);
const finalPixels = painted.final.raster.rgba.copy();
const grainPixels = painted.stages.grain.rgba.copy();
for (const x of [12, 32, 51]) {
  const idx = 8 * 64 + x;
  const tone = bare.final.evidence[idx]?.baseTone;
  assert.ok(tone != null && (x === 12 ? tone > 2 : tone < 2), `x=${x} tone=${tone}`);
  assert.equal(highlighted.final.evidence[idx]?.layer, 'edge');
  assert.equal(highlighted.final.evidence[idx]?.baseTone, tone);
  if (x === 51) {
    assert.equal(tone, 0);
    assert.equal(painted.final.evidence[idx]?.layer, 'edge');
    continue;
  }
  assert.ok(tone > 0);
  assert.equal(painted.final.evidence[idx]?.layer, 'finish');
  assert.equal(painted.final.evidence[idx]?.baseTone, tone);
  assert.deepEqual(
    finalPixels.slice(idx * 4, idx * 4 + 4),
    grainPixels.slice(idx * 4, idx * 4 + 4),
  );
}

console.log('sprite evidence finalization ok | zero-copy in-place freeze verified');
