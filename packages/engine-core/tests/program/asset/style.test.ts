import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src/compiler/program/asset/compile';
import { ASSET_BUDGET } from '../../../src/compiler/program/asset/budgets';
import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';

const selector = Object.freeze({ packageName: 'wolf', entryName: 'wolf' });
const first = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
const second = compileAssetWorkspaceEntry(validAssetWorkspace(), selector);
assert.equal(
  first.ok,
  true,
  first.ok ? '' : first.diagnostics.map((item) => item.message).join('\n'),
);
assert.equal(
  second.ok,
  true,
  second.ok ? '' : second.diagnostics.map((item) => item.message).join('\n'),
);
if (first.ok && second.ok) {
  assert.equal(
    first.build.productHash,
    second.build.productHash,
    'identical workspace sources must compile to byte-identical product hashes',
  );
}

const baseWorkspace = validAssetWorkspace();
const stale = {
  ...baseWorkspace,
  lock: {
    ...baseWorkspace.lock,
    compilerFingerprint: 'ashfox-asset-compiler:workspace+typed-hir+instantiation+canonical:v1',
  },
};
const rejected = compileAssetWorkspaceEntry(stale, selector);
assert.equal(
  rejected.ok,
  false,
  'The previous compiler lock must not be accepted by a compatibility path',
);

const chartText = 'chart body box { origin = (0px, 0px); fill = body; }';
const lower = (styles: string, charts: string) => {
  const source = VALID_ASSET_SOURCE.replace(
    'export surface contract Fur',
    styles + ' export surface contract Fur',
  )
    .replace('red_fur: Fur', 'red_fur')
    .replace('skin: Fur', 'skin: red_fur')
    .replace(chartText, charts);
  const entry = resolveWorkspaceEntryCompilation(validAssetWorkspace(source), selector);
  assert.ok(entry.ok, entry.ok ? '' : JSON.stringify(entry.diagnostics));
  return buildAssetHir(entry.value.closure);
};

const repeat = (count: number, declaration: (index: number) => string) =>
  Array.from({ length: count }, (_, i) => declaration(i)).join(' ');

for (const size of [64, 128]) {
  const base =
    'style Base {fill=body;' + 'pattern ao {strength=0.4;radius=0.8u;}'.repeat(size) + '}';
  const siblings = repeat(size * 2, (i) => `style S${i}:Base {}`);
  const shared = lower(
    base + siblings,
    'chart body : Base {} chart second : S0 {} chart third : S1 {pattern edge=none;}',
  );
  assert.ok(shared.ok, shared.ok ? '' : JSON.stringify(shared.diagnostics));
  const charts = Object.values(shared.hir.surfaces)[0]!.textureSource!.payload.statements.filter(
    (s) => s.kind === 'chart',
  );
  assert.equal(charts.length, 3);
  assert.equal(charts[0]!.statements.length, size + 1);
  assert.ok(Object.isFrozen(charts[0]!.statements));
  assert.equal(new Set(charts.map((chart) => chart.statements)).size, 1);

  // Each inherited AO contributes its statement and two properties.
  for (const kind of ['style', 'chart'] as const) {
    const cost = size * 3 + (kind === 'style' ? 2 : 1);
    const limit = Math.floor(ASSET_BUDGET.treeNodes / cost);
    const build = (count: number) =>
      kind === 'style'
        ? lower(base + repeat(count, (i) => `style S${i}:Base {fill=shadow;}`), chartText)
        : lower(
            base,
            repeat(count, (i) => `chart ${i === 0 ? 'body' : 'c' + i} : Base {}`),
          );
    const within = build(limit);
    assert.ok(within.ok, within.ok ? '' : JSON.stringify(within.diagnostics));
    const exceeded = build(limit + 1);
    assert.ok(!exceeded.ok);
    assert.deepEqual(
      exceeded.diagnostics.map((d) => d.code),
      ['asset.tree-limit'],
    );
  }
}
for (const [styles, code] of [
  ['style A:B{} style B:A{}', 'asset.style-cycle'],
  ['style D:C{} style C:B{} style B:A{} style A{}', 'asset.style-depth'],
] as const) {
  const result = lower(styles, chartText);
  assert.ok(!result.ok);
  assert.ok(result.diagnostics.some((d) => d.code === code));
}

const checkLocation = (
  direct: boolean,
  declaration: string,
  local: string,
  code: string,
  ...slices: string[]
) => {
  const imported = direct ? '{ Badge }' : 'as paint';
  const parent = direct ? 'Badge' : 'paint.Badge';
  const main = VALID_ASSET_SOURCE.replace(
    'model wolf {',
    `model wolf { import "./styles.ashfox" ${imported};`,
  ).replace(chartText, `chart body : ${parent} {origin=(0px,0px); ${local}}`);
  const styles = `ashfox 1 module styles {
    export mask M { rect mark { x=0px; y=0px; width=1px; height=1px; } }
    ${' '.repeat(main.length)}style Base { ${declaration} }
    export style Badge : Base {}
  }`;
  const workspace = workspaceFixture(
    [
      { path: 'wolf/main.ashfox', source: main },
      { path: 'wolf/styles.ashfox', source: styles },
    ],
    {
      root: 'wolf',
      packageName: 'wolf',
      entries: [{ name: 'wolf', path: 'main.ashfox' }],
      modules: [{ subpath: './styles', path: 'styles.ashfox' }],
    },
  );
  const result = compileAssetWorkspaceEntry(workspace, selector);
  assert.ok(!result.ok);
  const diagnostics = result.diagnostics.filter((d) => d.code === code);
  assert.ok(diagnostics.length, JSON.stringify(result.diagnostics));
  const actual = diagnostics.map(({ source }) => {
    assert.ok(source);
    assert.equal(source.path, local ? 'wolf/main.ashfox' : 'wolf/styles.ashfox');
    return (local ? main : styles).slice(source.start.offset, source.end.offset);
  });
  assert.deepEqual([...new Set(actual)], slices);
};

for (const direct of [false, true]) {
  const mask = 'fill=body; mask=M;';
  checkLocation(direct, mask, '', 'asset.chart-coverage-mismatch', 'mask=M;');
  const override = 'mask { rect here { x=0px; y=0px; width=1px; height=1px; } }';
  checkLocation(direct, mask, override, 'asset.chart-coverage-mismatch', override);
  checkLocation(direct, 'fill=missing;', '', 'asset.texture.unknown-role', 'missing');
  checkLocation(
    direct,
    'fill=missing;',
    'fill=localMissing;',
    'asset.texture.unknown-role',
    'localMissing',
  );
  checkLocation(
    direct,
    'fill=shadow; pattern gradient {to=fill.light;axis=y;space=model;soft=0.35;}',
    '',
    'asset.texture.ramp-required',
    'shadow',
    'to=fill.light',
  );
}
