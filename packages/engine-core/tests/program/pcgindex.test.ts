import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  PCG_CONFORMANCE_VECTORS,
  decodePcgPageBytes,
  encodePcgMacroIndex,
  encodePcgRegionPage,
  readPcgMacroIndex,
  readPcgTile,
  validatePcgIndex,
  type PcgHlodRecord,
} from '../../../../packages/library/sdk/spec/pcgIndex.ts';
import {
  encodePcgCanonicalJson,
  pcgCanonicalHlodPath,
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

// 5. Complete HLOD closure accepts L4->L3->L0 and cross-page negative L5->L0 with 1 lazy fetch.
const { pPos } = PCG_CONFORMANCE_VECTORS.valid;
const mkHlod = (
  level: number,
  tx: number,
  tz: number,
  spanM: number,
  children: PcgHlodRecord['children'],
): PcgHlodRecord => {
  const boundsMin = [tx * spanM, 0, tz * spanM] as const;
  const boundsMax = [(tx + 1) * spanM, 64, (tz + 1) * spanM] as const;
  const art = {
    ...pPos.hlod[0]!.artifacts[0]!,
    path: pcgCanonicalHlodPath(level, tx, tz, 'mesh'),
    boundsMin,
    boundsMax,
  };
  return {
    level,
    tx,
    tz,
    spanM,
    maxErrorM: level - 1,
    boundsMin,
    boundsMax,
    children,
    artifacts: [art],
  };
};
const l4 = mkHlod(4, 0, 0, 1024, [{ level: 3, tx: 0, tz: 0 }]);
const l5 = mkHlod(5, -1, 0, 4096, [{ level: 0, tx: -1, tz: 0 }]);
const cEnc = encodePcgRegionPage({ ...pPos, hlod: [pPos.hlod[0]!, l4, l5] });
const cLoc = { ...macroRt.pages[1]!, digest: cEnc.digest, byteLength: cEnc.byteLength };
const cMacro = { ...macroRt, pages: [macroRt.pages[0]!, cLoc] };
const cPages = new Map([
  [cMacro.pages[0]!.path, pages.get(macro.pages[0]!.path)!],
  [cLoc.path, cEnc.bytes],
]);
assert.equal(validatePcgIndex(cMacro, cPages).length, 2);
const cFetched: string[] = [];
assert.equal(readPcgTile(cMacro, (k) => (cFetched.push(k), cPages.get(k)), 0, 0)?.cx, 0);
assert.deepEqual(cFetched, ['pages/p_0_0.page.json']);

// 6. Placement size/validation is invariant across archetype content (digest only).
const p = tile!.placements[0]!;
assert.equal(readPcgPlacement(p, [-1, 0], 64, 'p').archetypeHash.length, 64);
assert.equal(
  decodePcgPageBytes(pages.get(macro.pages[0]!.path)!, macroRt, macro.pages[0]!).chunks.length,
  1,
);
console.log('pcgindex: sparse 16km index, seams, single-tile read and vectors ok');
