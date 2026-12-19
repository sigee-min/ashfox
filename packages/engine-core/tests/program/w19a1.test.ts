import assert from 'node:assert/strict';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import type {
  AssetGeometryProperty,
  AssetPropertyDecl,
  AssetComponentDecl,
  AssetRigContractDecl,
} from '../../src/project/program/asset/contract';
import { createDomainFail } from '../../src/project/program/syntax/blockLowering';
import { SourceInputError } from '../../src/project/source/failure';
import { VALID_ASSET_SOURCE } from './asset/fixture';

const ok = parseAssetSource(VALID_ASSET_SOURCE, 'wolf/main.ashfox');
assert.deepEqual(ok.diagnostics, []);
assert.ok(ok.unit !== null);
const rig = ok.unit.declarations.find((d): d is AssetRigContractDecl => d.kind === 'rig-contract');
const comp = ok.unit.declarations.find((d): d is AssetComponentDecl => d.kind === 'component');
const frameProps: readonly AssetPropertyDecl[] = rig?.frame?.properties ?? [];
assert.deepEqual(
  frameProps.map((p) => [p.kind, p.name]),
  [
    ['property', 'x_axis'],
    ['property', 'y_axis'],
    ['property', 'z_axis'],
  ],
);
const block = comp?.geometry.statements[0];
const cube = block?.kind === 'geometry-block' ? block.statements[0] : undefined;
const geomProps = (cube?.kind === 'geometry-block' ? cube.statements : []).filter(
  (s): s is AssetGeometryProperty => s.kind === 'geometry-property',
);
assert.deepEqual(
  geomProps.map((p) => [p.kind, p.name]),
  [
    ['geometry-property', 'at'],
    ['geometry-property', 'size'],
  ],
);

const malformed = [
  ['density = 16;', 'badKey = 16;', 'wolf/bad.ashfox', 'asset.invalid-key', 'badKey'],
  [
    'size = (4u, 4u, 4u);',
    'bogusProp = 1u;',
    'wolf/badgeom.ashfox',
    'asset.invalid-key',
    'bogusProp',
  ],
  [
    'size = (4u, 4u, 4u);',
    'size = (4u, 4u, 4u);\n          size = (2u, 2u, 2u);',
    'wolf/dupgeom.ashfox',
    'asset.duplicate-geometry-property',
    'size = (2u, 2u, 2u)',
  ],
] as const;

for (const [from, to, file, code, snippet] of malformed) {
  const source = VALID_ASSET_SOURCE.replace(from, to);
  const res = parseAssetSource(source, file);
  const diag = res.diagnostics.find((d) => d.code === code);
  assert.ok(diag, `${file}: expected ${code}`);
  assert.equal(diag.path, file);
  assert.equal(source.slice(diag.span.start.offset, diag.span.end.offset), snippet);
  assert.ok(diag.hint && diag.hint.length > 0, `${file}: expected hint`);
}

const span = { start: { offset: 5, line: 2, column: 3 }, end: { offset: 9, line: 2, column: 7 } };
const fail = createDomainFail('structure.syntax', 'structure', (detail) => {
  throw new SourceInputError(detail);
});
const issue = { code: 'x', message: 'm', severity: 'error' as const, span };
const cases = [
  ['a.ashfox', span, 'number', 'foo', undefined, undefined, 'foo', undefined, undefined],
  [
    'a.ashfox',
    span,
    'kind',
    '',
    ['wall', 'floor'],
    undefined,
    'EOF',
    'ashfox docs structure',
    undefined,
  ],
  [
    'a.ashfox',
    span,
    'kind',
    'wal',
    ['wall', 'floor'],
    undefined,
    'wal',
    'ashfox docs structure',
    ['wall'],
  ],
  ['a.ashfox', span, 'valid', 'err', undefined, [issue], 'err', undefined, undefined],
] as const;

for (const [
  file,
  sp,
  expected,
  actual,
  candidates,
  issues,
  outActual,
  docs,
  suggestions,
] of cases) {
  assert.throws(
    () => fail(file, sp, expected, actual, candidates, issues),
    (err: unknown) => {
      assert.ok(err instanceof SourceInputError);
      assert.equal(err.detail.code, 'structure.syntax');
      assert.equal(err.detail.file, file);
      assert.deepEqual(err.detail.span, sp);
      assert.equal(err.detail.expected, expected);
      assert.equal(err.detail.actual, outActual);
      assert.equal(err.detail.hint, "Hint: run 'ashfox docs structure'");
      assert.equal(err.detail.details?.docs, docs);
      assert.deepEqual(err.detail.details?.suggestions, suggestions);
      assert.deepEqual(err.detail.issues, issues);
      return true;
    },
  );
}
