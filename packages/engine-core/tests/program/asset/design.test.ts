import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { type AuthoredAssetWorkspace } from '../../../src/project/workspace';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';

const selector = { packageName: 'wolf', entryName: 'wolf' };
const compile = (source: string) =>
  compileAssetWorkspaceEntry(validAssetWorkspace(source), selector);
const design = `export design Dimensions {
  size: vec3<unit> = (Dimensions.edge, Dimensions.edge, Dimensions.edge);
  edge: unit = 8u / 2;
  width: texel = texels(Dimensions.edge * 4, 1);
  height: texel = texels(Dimensions.edge * 2, 1);
  zero: vec3<unit> = (0u, 0u, 0u);
  anchor: vec3<unit> = (2u, 0u, -2u);
  origin: vec3<unit> = mirror_x(Dimensions.anchor, 0u);
  atlas_origin: vec2<texel> = (Dimensions.width - Dimensions.width, 0px);
  seed: integer = 23;
  check positive = Dimensions.edge > 0u;
}`;
const withDesign = (body: string) =>
  VALID_ASSET_SOURCE.replace('model wolf {', 'model wolf {\n' + body);
const source = withDesign(design)
  .replace('at = (0u, 0u, 0u);', 'at = Dimensions.zero;')
  .replaceAll('size = (16px, 8px);', 'size = (Dimensions.width, Dimensions.height);')
  .replace('atlas = (16px, 8px);', 'atlas = (Dimensions.width, Dimensions.height);')
  .replace('at = (0px, 0px);', 'at = Dimensions.atlas_origin;')
  .replace('at = (-2u, 0u, -2u);', 'at = Dimensions.origin;')
  .replace('size = (4u, 4u, 4u);', 'size = Dimensions.size;')
  .replace('seed = 23;', 'seed = Dimensions.seed;');

const baseline = compile(VALID_ASSET_SOURCE);
const actual = compile(source);
assert.ok(baseline.ok);
assert.ok(actual.ok, actual.ok ? '' : JSON.stringify(actual.diagnostics));
if (actual.ok && baseline.ok) {
  assert.equal(
    actual.build.productHash,
    baseline.build.productHash,
    'shared design values preserve block geometry, pixels and the original mood',
  );
  assert.deepEqual(actual.model, baseline.model);
}

const expectFailure = (body: string, code: string, use = ''): void => {
  const candidate = compile(
    withDesign(body).replace(
      'size = (4u, 4u, 4u);',
      use === '' ? 'size = (4u, 4u, 4u);' : 'size = ' + use + ';',
    ),
  );
  assert.equal(candidate.ok, false, body);
  if (!candidate.ok) {
    assert.ok(
      candidate.diagnostics.some((item) => item.code === code),
      JSON.stringify(candidate.diagnostics),
    );
    assert.ok(candidate.diagnostics.every((item) => item.source?.path === 'wolf/main.ashfox'));
  }
};
expectFailure('design D { a: unit = D.b; b: unit = D.a; }', 'asset.design-cycle');
expectFailure('design D { a: unit = 1u; a: unit = 2u; }', 'asset.design-duplicate-field');
expectFailure('design D { a: unit = 1u; check a = true; }', 'asset.design-duplicate-field');
expectFailure('design D { a: unit = 1px; }', 'asset.value.unit-mismatch');
expectFailure('design D { a: unit = Missing.width; }', 'asset.design-reference');
expectFailure('design D { a: unit = D.missing; }', 'asset.design-reference');
expectFailure('design D { a: unit = 1u; check positive = D.a < 0u; }', 'asset.design-check');
expectFailure(
  'design Str { a: string = "stone"; b: string = "wood"; check eq = Str.a == Str.b; }',
  'asset.design-check',
);
expectFailure('design D { check invalid = 1u; }', 'asset.value.type-mismatch');
expectFailure('design D { a: integer = 4; }', 'asset.value.unit-mismatch', '(D.a, 4u, 4u)');
expectFailure('design D { a: texel = texels(1u / 3, 1); }', 'asset.value.invalid-call');
expectFailure('design D { a: unit = 1u; }', 'asset.design-axis', '(D.a.x, 4u, 4u)');
expectFailure('design D { a: vec2<unit> = (1u, 2u); }', 'asset.design-axis', '(D.a.z, 4u, 4u)');
// The second declaration owns the error even when design elaboration erases one side.
const bodyDesign = 'design Body { a: unit = 1u; }';
for (const [candidate, duplicate] of [
  [withDesign('component Body { geometry {} }'), 'component Body'],
  [withDesign(bodyDesign), 'component Body'],
  [VALID_ASSET_SOURCE.replace('settings {', bodyDesign + '\n  settings {'), bodyDesign],
] as const) {
  const result = compile(candidate);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ['asset.duplicate-symbol'],
  );
  const location = result.diagnostics[0]!.source;
  assert.equal(location?.path, 'wolf/main.ashfox');
  assert.equal(location?.start.offset, candidate.lastIndexOf(duplicate));
}

const strCheck = compile(
  withDesign(
    'design Str { a: string = "stone"; b: string = "wood"; c: string = "stone"; check same = Str.a == Str.c; check diff = Str.a != Str.b; }',
  ),
);
assert.ok(strCheck.ok, strCheck.ok ? '' : JSON.stringify(strCheck.diagnostics));

const axis = compile(
  withDesign('design D { size: vec3<unit> = (4u, 4u, 4u); x: unit = 4u; }').replace(
    'size = (4u, 4u, 4u);',
    'size = (D.size.x, D.x, D.size.z);',
  ),
);
assert.ok(axis.ok, axis.ok ? '' : JSON.stringify(axis.diagnostics));
if (axis.ok && baseline.ok) assert.equal(axis.build.productHash, baseline.build.productHash);

const parameter = compile(
  withDesign(design)
    .replace('export component Body {', 'export component Body { param width: unit;')
    .replace('size = (4u, 4u, 4u);', 'size = (width, 4u, 4u);')
    .replace('use body : Body {', 'use body : Body { width = Dimensions.edge;'),
);
assert.ok(parameter.ok, parameter.ok ? '' : JSON.stringify(parameter.diagnostics));
if (parameter.ok && baseline.ok)
  assert.equal(parameter.build.productHash, baseline.build.productHash);
const motion = compile(
  withDesign(`design Timing {
  duration: second = 1s;
  tilt: vec3<degree> = (5deg, 0deg, 0deg);
}
export motion idle : CreatureRig {
  duration = Timing.duration; fps = 20; loop = loop; rest_relative = true;
  track root.rotation {
    key 0s = (0deg, 0deg, 0deg) linear;
    key Timing.duration = Timing.tilt linear;
  }
}`).replace('skeleton = Wolf;', 'skeleton = Wolf; motions = [idle];'),
);
assert.ok(motion.ok, motion.ok ? '' : JSON.stringify(motion.diagnostics));

const chain = Array.from(
  { length: 130 },
  (_, index) => `v${index}: unit = ${index === 129 ? '1u' : `D.v${index + 1}`};`,
).join('\n');
expectFailure(`design D { ${chain} }`, 'asset.design-limit');
const shadowed = compile(
  withDesign(design).replace(
    'export component Body {',
    'export component Body { param Dimensions: vec3<unit>;',
  ),
);
assert.equal(shadowed.ok, false);
if (!shadowed.ok)
  assert.ok(shadowed.diagnostics.some((item) => item.code === 'asset.design-namespace'));

const imported = (moduleSource: string): AuthoredAssetWorkspace => {
  return workspaceFixture(
    [
      {
        path: 'wolf/main.ashfox',
        source: VALID_ASSET_SOURCE.replace(
          'model wolf {',
          'model wolf { import "./dims.ashfox" as dims;',
        ).replace('size = (4u, 4u, 4u);', 'size = (dims.D.edge, dims.D.edge, dims.D.edge);'),
      },
      { path: 'wolf/dims.ashfox', source: moduleSource },
    ],
    {
      root: 'wolf',
      packageName: 'wolf',
      entries: [{ name: 'wolf', path: 'main.ashfox' }],
      modules: [{ subpath: './dims', path: 'dims.ashfox' }],
    },
  );
};
const shared = compileAssetWorkspaceEntry(
  imported('ashfox 1 module dims { export design D { edge: unit = 4u; } }'),
  selector,
);
assert.ok(shared.ok, shared.ok ? '' : JSON.stringify(shared.diagnostics));
if (shared.ok && baseline.ok) assert.equal(shared.build.productHash, baseline.build.productHash);
const privateDesign = compileAssetWorkspaceEntry(
  imported('ashfox 1 module dims { design D { edge: unit = 4u; } }'),
  selector,
);
assert.equal(privateDesign.ok, false);
if (!privateDesign.ok)
  assert.ok(privateDesign.diagnostics.some((item) => item.code === 'asset.design-reference'));

const badType = parseAssetSource(
  'ashfox 1 module d { design D { width: float = 2; } }',
  'd.ashfox',
);
assert.equal(badType.unit, null);
assert.ok(badType.diagnostics.some((item) => item.code === 'asset.invalid-slot-type'));
console.log('asset design values and checks ok');

for (const count of [100, 200]) {
  const imports = Array.from({ length: count }, (_, i) => `import "./s${i}.ashfox" as tone_${i};`);
  const designs = Array.from(
    { length: count },
    (_, i) => `design Sound${i} : ambience_preset { layers=[]; }`,
  );
  const input = `ashfox 1 module test { ${imports.join(' ')} ${designs.join(' ')} }`;
  const add = Set.prototype.add;
  let visits = 0;
  try {
    Set.prototype.add = function (value) {
      if (typeof value === 'string' && value.startsWith('tone_')) visits++;
      return add.call(this, value);
    };
    assert.deepEqual(parseAssetSource(input).diagnostics, []);
  } finally {
    Set.prototype.add = add;
  }
  assert.equal(visits, count);
}

{
  const unit = (body: string) => parseAssetSource(`ashfox 1 module test { ${body} }`).diagnostics;
  const statement = 'import "./sound.ashfox" as fire;';
  const preset = (name: string) =>
    `design ${name} : ambience_preset { layers=[{sound=fire.voice;radius=(1,10);gain=1;stages=[day];}]; }`;
  const refs = (body: string) => unit(body).filter((d) => d.actual === 'fire.voice').length;
  assert.deepEqual(unit(statement + preset('After')), []);
  assert.equal(refs(preset('Before') + statement + preset('After')), 1);
  assert.equal(refs(preset('Isolated')), 1);
  const nested = `design Outer : ambience_preset { ${statement} layers=[]; }${preset('Next')}`;
  assert.ok(unit(nested).some((d) => d.code === 'program.invalid-import-scope'));
  assert.equal(refs(nested), 1);
}

// Independent design namespace, malformed reference, local vector and budget checks.
{
  const compileWolf = (source: string) =>
    compileAssetWorkspaceEntry(validAssetWorkspace(source), {
      packageName: 'wolf',
      entryName: 'wolf',
    });
  const add = (design: string, expression = '(4u, 4u, 4u)') =>
    VALID_ASSET_SOURCE.replace('model wolf {', `model wolf { ${design}`).replace(
      'size = (4u, 4u, 4u);',
      `size = ${expression};`,
    );
  for (const expression of ['D.size.x.x', 'D.size.nope', 'D.size.x.nope', 'D..size', 'D.size.']) {
    assert.equal(
      compileWolf(add('design D { size: vec3<unit> = (4u, 4u, 4u); }', `(${expression}, 4u, 4u)`))
        .ok,
      false,
      expression,
    );
  }
  const axes = compileWolf(
    add('design x { y: vec3<unit> = (4u, 4u, 4u); }', '(x.y.x, x.y.y, x.y.z)'),
  );
  assert.ok(axes.ok, axes.ok ? '' : JSON.stringify(axes.diagnostics));
  const local = compileWolf(
    VALID_ASSET_SOURCE.replace('component Body {', 'component Body { param dimensions: vec3<unit>;')
      .replace('size = (4u, 4u, 4u);', 'size = (dimensions.x, dimensions.y, dimensions.z);')
      .replace('use body : Body {', 'use body : Body { dimensions = (4u, 4u, 4u);'),
  );
  assert.ok(local.ok, local.ok ? '' : JSON.stringify(local.diagnostics));
  const shadowed = compileWolf(
    add('design dimensions { x: unit = 8u; }')
      .replace('component Body {', 'component Body { param dimensions: vec3<unit>;')
      .replace('use body : Body {', 'use body : Body { dimensions = (4u, 4u, 4u);'),
  );
  assert.equal(shadowed.ok, false);
  if (!shadowed.ok)
    assert.ok(shadowed.diagnostics.some((d) => d.code === 'asset.design-namespace'));
  const longChain = Array.from(
    { length: 130 },
    (_, i) => `f${i}: unit = ${i === 129 ? '4u' : `D.f${i + 1}`};`,
  ).join('\n');
  const bounded = compileWolf(add(`design D { ${longChain} }`));
  assert.equal(bounded.ok, false);
  if (!bounded.ok) assert.ok(bounded.diagnostics.some((d) => d.code === 'asset.design-limit'));
  assert.equal(
    compileWolf(add('design D { enabled: bool = true; }', '(D.enabled, 4u, 4u)')).ok,
    false,
  );
}
