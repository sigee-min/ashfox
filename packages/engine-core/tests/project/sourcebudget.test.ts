import assert from 'node:assert/strict';
import { utf8ContractByteLength } from '@ashfox/internal-contracts';
import { assertSourceBudget } from '../../src/compiler/directory/checks';
import type { DirectoryFile } from '../../src/project/directory/contract';

const MAX_FILES = 512;
const MAX_BYTES = 8 * 1024 * 1024;
const BUDGET_ERROR = { message: 'Workspace source budget exceeded' };

const referenceEncoder = new TextEncoder();

const buildExactUtf8 = (unit: string, unitBytes: number, targetBytes: number): string => {
  const count = Math.floor(targetBytes / unitBytes);
  const pad = targetBytes - count * unitBytes;
  return unit.repeat(count) + 'a'.repeat(pad);
};

const fileEntry = (path: string, source: string): DirectoryFile => ({ path, source });

const throwingSourceFile = (path: string, onRead: () => void): DirectoryFile => ({
  path,
  get source(): string {
    onRead();
    throw new Error(`unexpected source read for ${path}`);
  },
});

// 1. Verify bounded utf8ContractByteLength agrees with TextEncoder across all UTF-8 encodings.
const encodingSamples = [
  '',
  'ascii-only',
  'caf\u00e9',
  '\u0080\u07ff',
  '\u0800\u3042\uffff',
  '\u{1f3b5}\u{1d11e}',
  '\ud800',
  '\udfff',
  '\ud800a',
  '\ud800\u{1f3b5}',
  'a\u00e9\u3042\u{1f3b5}\ud800\udfff',
];
for (const sample of encodingSamples) {
  const expected = referenceEncoder.encode(sample).length;
  assert.equal(utf8ContractByteLength(sample), expected);
  assert.equal(utf8ContractByteLength(sample, expected), expected);
  if (expected > 0) {
    assert.ok(utf8ContractByteLength(sample, expected - 1) > expected - 1);
  }
}

// Pre-build 8 MiB and 8 MiB + 1 byte fixtures across ASCII, multibyte, and lone surrogate cases.
const boundarySpecs: ReadonlyArray<readonly [string, string, number]> = [
  ['ascii', 'a', 1],
  ['2-byte', '\u00e9', 2],
  ['3-byte', '\u3042', 3],
  ['4-byte-surrogate-pair', '\u{1f3b5}', 4],
  ['lone-high-surrogate', '\ud800', 3],
  ['lone-low-surrogate', '\udfff', 3],
];

const boundaryFixtures = boundarySpecs.map(([label, unit, unitBytes]) => ({
  label,
  exact: buildExactUtf8(unit, unitBytes, MAX_BYTES),
  overByOne: buildExactUtf8(unit, unitBytes, MAX_BYTES + 1),
  halfExact: buildExactUtf8(unit, unitBytes, MAX_BYTES / 2),
  halfPlusOne: buildExactUtf8(unit, unitBytes, MAX_BYTES / 2 + 1),
}));

// Verify zero TextEncoder.prototype.encode allocations during all assertSourceBudget checks.
const originalEncode = TextEncoder.prototype.encode;
TextEncoder.prototype.encode = function encodeGuard(): never {
  throw new Error('unexpected TextEncoder.prototype.encode call');
};

try {
  // 2. File count limit: 512 files pass; 513 files fail BEFORE reading any file.source.
  const exactFileLimit: DirectoryFile[] = Array.from({ length: MAX_FILES }, (_, i) =>
    fileEntry(`f${i}.ashfox`, ''),
  );
  assertSourceBudget(exactFileLimit);

  let overFileLimitReads = 0;
  const overFileLimit: DirectoryFile[] = Array.from({ length: MAX_FILES + 1 }, (_, i) =>
    throwingSourceFile(`over${i}.ashfox`, () => {
      overFileLimitReads += 1;
    }),
  );
  assert.throws(() => assertSourceBudget(overFileLimit), BUDGET_ERROR);
  assert.equal(overFileLimitReads, 0);

  // 3. Exact 8 MiB passes and 8 MiB + 1 byte rejects for single-file and multi-file inputs.
  for (const fixture of boundaryFixtures) {
    if (fixture.label !== 'ascii') {
      assert.ok(
        fixture.overByOne.length <= MAX_BYTES,
        `${fixture.label} must exercise multibyte UTF-8 counting (not UTF-16 length fast-path)`,
      );
    }

    // Single file at exact limit and limit + 1.
    assertSourceBudget([fileEntry(`${fixture.label}-exact.ashfox`, fixture.exact)]);
    assert.throws(
      () => assertSourceBudget([fileEntry(`${fixture.label}-over.ashfox`, fixture.overByOne)]),
      BUDGET_ERROR,
    );

    // Multi-file (K >= 2) exact limit with trailing empty file, and over-budget by 1 byte.
    assertSourceBudget([
      fileEntry(`${fixture.label}-a.ashfox`, fixture.halfExact),
      fileEntry(`${fixture.label}-b.ashfox`, fixture.halfExact),
      fileEntry(`${fixture.label}-empty.ashfox`, ''),
    ]);

    // 4. Fail-fast: stop immediately at the first over-budget source without reading later files.
    let laterReads = 0;
    const laterFile = throwingSourceFile(`${fixture.label}-later.ashfox`, () => {
      laterReads += 1;
    });
    assert.throws(
      () =>
        assertSourceBudget([
          fileEntry(`${fixture.label}-first.ashfox`, fixture.halfExact),
          fileEntry(`${fixture.label}-second.ashfox`, fixture.halfPlusOne),
          laterFile,
        ]),
      BUDGET_ERROR,
    );
    assert.equal(laterReads, 0, `${fixture.label} must not read sources after over-budget file`);
  }

  // 5. Fast-path oversized single ASCII file stops before reading subsequent files.
  let fastPathLaterReads = 0;
  assert.throws(
    () =>
      assertSourceBudget([
        fileEntry('huge.ashfox', 'x'.repeat(MAX_BYTES + 1024)),
        throwingSourceFile('never-read.ashfox', () => {
          fastPathLaterReads += 1;
        }),
      ]),
    BUDGET_ERROR,
  );
  assert.equal(fastPathLaterReads, 0);
} finally {
  TextEncoder.prototype.encode = originalEncode;
}

process.stdout.write('sourcebudget: bounded UTF-8 byte counting and fail-fast limits passed\n');
