import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  PCG_CONFORMANCE_VECTORS,
  decodePcgPageBytes,
  encodePcgMacroIndex,
  readPcgMacroIndex,
  readPcgTile,
  validatePcgIndex,
} from '../../../../packages/library/sdk/spec/pcgIndex.ts';
import {
  encodePcgCanonicalJson,
  pcgCellBounds,
  pcgCellToPage,
  pcgFloorDiv,
  pcgPointInBoundsXz,
  pcgSha256Hex,
  pcgWorldToCell,
} from '../../../../packages/library/sdk/spec/pcgTile.ts';
import {
  pcgFootprintCells,
  readPcgPlacement,
} from '../../../../packages/library/sdk/spec/pcgPlacement.ts';

// 1. Canonical SHA-256 matches Node crypto byte-for-byte.
const sampleBytes = encodePcgCanonicalJson({ z: 1, a: -0, m: [true, 'x'] });
assert.equal(new TextDecoder().decode(sampleBytes), '{"a":0,"m":[true,"x"],"z":1}');
assert.equal(pcgSha256Hex(sampleBytes), createHash('sha256').update(sampleBytes).digest('hex'));

// 2. Floor negatives, half-open ownership seam and page-boundary mapping.
const seamRows: readonly [number, number, number][] = [
  [-64.001, -2, -1],
  [-64, -1, -1],
  [-0.001, -1, -1],
  [0, 0, 0],
  [63.999, 0, 0],
  [64, 1, 0],
  [1023.999, 15, 0],
  [1024, 16, 1],
];
for (const [x, cx, px] of seamRows) {
  assert.equal(pcgWorldToCell(x, 0, 64)[0], cx, `cell for x=${x}`);
  assert.equal(pcgFloorDiv(cx, 16), px, `page for cx=${cx}`);
  assert.equal(pcgCellToPage(cx, 0, 16)[0], px);
  const owned = seamRows
    .map((r) => r[1])
    .filter((c, i, a) => a.indexOf(c) === i && pcgPointInBoundsXz(x, 0, pcgCellBounds(c, 0, 64)));
  assert.deepEqual(owned, [cx], `x=${x} owned by exactly one cell`);
}
assert.deepEqual(pcgFootprintCells({ minX: -2, minZ: 8, maxX: 2, maxZ: 14 }, 64), [
  [-1, 0],
  [0, 0],
]);

// 3. Valid sparse 16 km round-trip and single-tile read without global listing.
const { macro, pages } = PCG_CONFORMANCE_VECTORS.valid;
const macroBytes = encodePcgMacroIndex(macro);
const macroRt = readPcgMacroIndex(JSON.parse(new TextDecoder().decode(macroBytes)));
assert.deepEqual(encodePcgMacroIndex(macroRt), macroBytes);
assert.equal(validatePcgIndex(macroRt, pages).length, 2);

const fetched: string[] = [];
const tile = readPcgTile(
  macroRt,
  (p) => {
    fetched.push(p);
    return pages.get(p);
  },
  -1,
  0,
);
assert.equal(fetched.length, 1, 'single-tile read fetches exactly one page');
assert.equal(fetched[0], 'pages/p_-1_0.page.json');
assert.equal(tile?.placements[0]?.id, 'hall_seam');
assert.equal(
  readPcgTile(
    macroRt,
    () => {
      throw new Error('must not fetch missing sparse page');
    },
    100,
    -50,
  ),
  undefined,
);

// 4. All invalid conformance vectors fail closed with their exact contract error.
for (const vec of PCG_CONFORMANCE_VECTORS.invalid) {
  assert.throws(vec.run, vec.expected, `invalid vector '${vec.name}'`);
}

// 5. Placement size/validation is invariant across archetype content (digest only).
const p = tile!.placements[0]!;
assert.equal(readPcgPlacement(p, [-1, 0], 64, 'p').archetypeHash.length, 64);
assert.equal(
  decodePcgPageBytes(pages.get(macro.pages[0]!.path)!, macroRt, macro.pages[0]!).chunks.length,
  1,
);
console.log('pcgindex: sparse 16km index, seams, single-tile read and vectors ok');
