import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readDeclaration, type DeclSchema } from '@ashfox/internal-contracts';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { parseFailureError, SourceFailureError } from '../../src/project/source/failure';
import { resolveWorldAmbience } from '../../src/compiler/world/ambienceDesign';

const presets = resolve(__dirname, '../../../../library/std/core/ambience/presets.ashfox');
const source = readFileSync(presets, 'utf8');
const digest = createHash('sha256')
  .update(JSON.stringify(resolveWorldAmbience('test', () => source).ambience))
  .digest('hex');
assert.equal(digest, 'ed4a87b0cee9f6edc30ad333292fd0af3a3cd84c576ffb01c0b53bc16f91570f');

const withCheck = (check: string) =>
  source.replace(' : ambience_preset {', ` : ambience_preset { ${check}`);
assert.deepEqual(
  resolveWorldAmbience('test', () => withCheck('check good = true;')).ambience,
  resolveWorldAmbience('test', () => source).ambience,
);
for (const value of ['1', 'missing', 'false']) {
  const check = `check good = ${value};`;
  const input = withCheck(check);
  assert.throws(
    () => resolveWorldAmbience('test', () => input),
    (error: unknown) => {
      assert.ok(error instanceof SourceFailureError);
      const diagnostic = error.diagnostics[0]!;
      assert.match(diagnostic.message, /RiverFlow\.good/);
      const span = diagnostic.location?.span;
      assert.ok(span);
      assert.equal(input.slice(span.start.offset, span.end.offset), check);
      return true;
    },
  );
}

const sample = (fields: string, check = '') => `ashfox 1
module test {
 import "std/sound/ambient/fire" as fire;
 export design Forge : ambience_preset {
 layers=[{ sound=fire.hearth_roar; radius=(1,10); ${fields} },];
 ${check}
 }
}`;
const valid = sample('gain=0.5; stages=[day,dusk]; interval=(250ms,2s);', 'check good = true;');
for (const parse of [parseAssetSource, parseAshfoxProgram]) {
  assert.deepEqual(parse(valid).diagnostics, []);
  for (const malformed of [
    'check good;',
    'check good =;',
    'check a.b = true;',
    'check good = true extra;',
    'check good = true {}',
    'check good extra = true;',
  ]) {
    const result = parse(valid.replace('check good = true;', malformed));
    assert.equal('unit' in result ? result.unit : result.file, null);
    assert.equal(result.diagnostics[0]?.code, 'design.invalid-check', malformed);
  }
  const input = sample('gain=2; stages=[dya]; interval=(250msec,2s);');
  const mixed = parse(input);
  assert.equal('unit' in mixed ? mixed.unit : mixed.file, null);
  assert.deepEqual(
    mixed.diagnostics.map((d) => d.actual),
    ['2', 'dya', 'msec'],
  );
  const unit = mixed.diagnostics[2]!;
  assert.equal(
    unit.code,
    parse === parseAssetSource ? 'asset.invalid-number-unit' : 'program.invalid-number-unit',
  );
  assert.equal(unit.expected?.type, 'unit');
  assert.deepEqual(unit.suggestions, ['ms']);
  assert.equal(input.slice(unit.span.start.offset, unit.span.end.offset), 'msec');
  const bad = parse(sample('gain=2; stages=[dya]; weathre=(1,2);')).diagnostics;
  assert.deepEqual(
    bad.map((d) => d.actual),
    ['2', 'dya', 'weathre'],
  );
  assert.deepEqual(bad[1]?.suggestions, ['day']);
  assert.deepEqual(bad[2]?.suggestions, ['weather']);
  assert.ok(bad.every((d) => d.expected));
  assert.deepEqual(parseFailureError('test', bad).diagnostics[1]?.suggestions, ['day']);
  const wrong = parse(sample('gain=2s; stages=[[day]];')).diagnostics;
  assert.equal(wrong[0]?.expected?.unit, 'none');
  assert.equal(wrong[1]?.actual, '4');
  assert.ok(parse(valid.replace('fire.hearth_roar', 'missing.voice')).diagnostics.length);
}
assert.equal(
  parseAssetSource(valid.replace('true', 'false')).diagnostics[0]?.code,
  'asset.design-check',
);
assert.equal(
  parseAssetSource(valid.replace('true', '1')).diagnostics[0]?.code,
  'asset.design-check',
);
const typo = parseAshfoxProgram(
  valid.replace('gain', 'gian').replace('day', 'dya').replace('radius', 'raduis'),
);
assert.deepEqual(
  typo.diagnostics.map((item) => item.actual),
  ['raduis', 'gian', 'dya'],
);
const unitTypo = parseAshfoxProgram(valid.replace('250ms', '250msec')).diagnostics[0];
assert.deepEqual(unitTypo?.suggestions, ['ms']);
assert.equal(unitTypo?.actual, 'msec');
assert.equal(
  parseAshfoxProgram(valid.replace('ambience_preset', 'ambience_presett')).diagnostics[0]
    ?.suggestions?.[0],
  'ambience_preset',
);
const design = parseAssetSource(valid).unit?.declarations[0];
assert.ok(design?.kind === 'design' && design.typedDesign?.schema === 'ambience_preset');
const layer = design.typedDesign.value.layers[0]!;
assert.deepEqual(layer.interval, [0.25, 2]);
assert.deepEqual(layer.weather, [0, 0]);
assert.ok(Object.isFrozen(layer) && Object.isFrozen(layer.interval));
assert.throws(() => resolveWorldAmbience('test', () => source.replace(' : ambience_preset', '')));

const schema: DeclSchema = {
  id: 'example',
  doc: 'Open tags.',
  since: 1,
  fields: {
    label: { type: { kind: 'tag' }, optional: false, doc: 'A content tag.' },
    count: {
      type: { kind: 'number', unit: 'none', integer: true },
      optional: true,
      default: 2,
      doc: 'Count.',
    },
  },
};
const span = design.span;
const tagged = (value: string) =>
  readDeclaration(
    schema,
    {
      span,
      entries: [{ key: 'label', span, value: { kind: 'path', value, span } }],
    },
    { schemas: {}, imports: new Set() },
  );
assert.deepEqual(tagged('unregistered.new_tag').value, {
  label: 'unregistered.new_tag',
  count: 2,
});
assert.equal(tagged('bad..tag').value, null);
