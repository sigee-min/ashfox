import assert from 'node:assert/strict';
import { parseSoundSource, parseSoundUnit, resolveParamValue, isSoundDecimal } from '../../src';

const source = `ashfox 1 sound demo {
  profile = ui; duration = 1s; seed = 1; sample_rate = 48000hz;
  voice z : noise { color = white; gain = 0 -> 0.2 -> 0; }
  voice a : noise { color = pink; gain = 0 -> 0.1 -> 0; }
  seq a { step a { voice = a; duration = 100ms; } step z { voice = z; duration = 200ms; } }
  master { peak = -2db; }
}`;

const recipe = parseSoundSource(source);
assert.throws(() => parseSoundSource(source.replace('pink', 'blue')), /voices\[1\]\.source\.color/);
assert.throws(
  () => parseSoundSource(source.replace('100ms', '5ms')),
  /sequences\[0\]\.steps\[0\]\.duration/,
);
for (const [field, literal] of [
  ['seed', '1.00000000000000001'],
  ['duration', '30.00000000000000001s'],
  ['sample_rate', '48.00000000000000001khz'],
] as const) {
  assert.throws(
    () =>
      parseSoundSource(source.replace(new RegExp(field + ' = [^;]+;'), `${field} = ${literal};`)),
    new RegExp('recipe[.]' + field + ': expected'),
  );
}
assert.deepEqual(parseSoundSource(source.replace('48000hz', '48khz')), recipe);
assert.throws(
  () => parseSoundSource(source.replace('100ms;', '100ms; vary_gain = 1.00000000000000001..1;')),
  /vary\.gain: minimum .* exceeds maximum/,
);

const parse = (text: string) => parseSoundUnit(`ashfox 1 sound tracks {\n${text}\n}`);
assert.throws(() => parse('params { span = 1s;\n  span = 2s; }'), /duplicate param span/);
const scopes = parse(
  'import "kit.ashfox" as a { span = 2s; }\nimport "kit.ashfox" as b { span = 3s; }\nparams { span = 1s; }',
);
const resolve = (params: typeof scopes.params, dim: string) =>
  resolveParamValue({ $param: 'span', $dim: dim }, params, assert.fail);
assert.equal(resolve(scopes.params, 'sec'), 1);
assert.deepEqual(
  scopes.imports.map((i) => resolve(i.params!, 'sec')),
  [2, 3],
);

const long = '0.' + '3'.repeat(1023);
const repeated = parse(`params { span = ${long}s; }`).params;
const first = resolve(repeated, 'sec');
assert.ok(isSoundDecimal(first) && first.rounded === 1 / 3);
assert.equal(resolve(repeated, 'sec'), first);
assert.throws(() => parse(`duration =\n  ${long}3s;`), /1024 digits/);
assert.throws(
  () =>
    parse(
      `params { level = ${long}; }\nvoice v : noise { gain = ${Array(16).fill('level').join(' -> ')} ->\n  invalid; }`,
    ),
  /expected 2\.\.16 entries/,
);
assert.throws(() => parseSoundUnit(source.replace(': noise', ': noies')), /Did you mean "noise"/);
