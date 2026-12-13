import assert from 'node:assert/strict';
import { suggestClosest, damerauLevenshtein } from '@ashfox/internal-contracts';
import { parseSoundSource, parseSoundUnit, resolveParamValue, isSoundDecimal } from '../../src';

const source = `ashfox 1 sound demo {
  profile = ui; duration = 1s; seed = 1; sample_rate = 48000hz;
  voice z : noise { color = white; gain = 0 -> 0.2 -> 0; }
  voice a : noise {
    color = pink;
    gain = 0 -> 0.1 -> 0;
  }
  seq z { step tail { voice = z; duration = 50ms; } }
  seq a {
    step z { voice = z; duration = 50ms; }
    step a {
      voice = a;
      duration = 100ms;
    }
  }
  master { peak = -2db; }
}`;

const recipe = parseSoundSource(source);
assert.throws(
  () => parseSoundSource(source.replace('pink', 'blue')),
  /ashfox:5:5: .*voices\[1\]\.source\.color/,
);
assert.throws(
  () => parseSoundSource(source.replace('100ms', '5ms')),
  /ashfox:13:7: .*sequences\[1\]\.steps\[1\]\.duration/,
);
for (const [field, literal] of [
  ['seed', '1.00000000000000001'],
  ['duration', '30.00000000000000001s'],
  ['duration', '49.99999999999999999ms'],
  ['sample_rate', '48.00000000000000001khz'],
] as const) {
  for (const param of [false, true]) {
    const invalid = source
      .replace(new RegExp(field + ' = [^;]+;'), field + ' = ' + (param ? 'v' : literal) + ';')
      .replace('profile =', param ? `params { v = ${literal}; } profile =` : 'profile =');
    assert.throws(() => parseSoundSource(invalid), new RegExp('recipe[.]' + field + ': expected'));
  }
}
for (const param of [false, true]) {
  const loop = (duration: string, end: string) =>
    parseSoundSource(
      source
        .replace('1s;', param ? 'length;' : duration + ';')
        .replace(
          'profile =',
          param ? `params { length = ${duration}; stop = ${end}; } profile =` : 'profile =',
        )
        .replace('master {', `loop { at = 0s..${param ? 'stop' : end}; } master {`),
    );
  const longer = '1.00000000000000001s';
  assert.equal(loop(longer, longer).playback.kind, 'loop');
  assert.equal(loop(longer, '1000.00000000000001ms').playback.kind, 'loop');
  assert.throws(() => loop('0.99999999999999999s', '1s'), /recipe\.playback\.end: expected/);
  assert.throws(() => loop(longer, '1000.00000000000002ms'), /recipe\.playback\.end: expected/);

  const gain = '1.00000000000000001';
  const reversed = source
    .replace('profile =', param ? `params { low = ${gain}; } profile =` : 'profile =')
    .replace('100ms;', `100ms; vary_gain = ${param ? 'low' : gain}..1;`);
  assert.throws(() => parseSoundSource(reversed), /vary\.gain: minimum .* exceeds maximum/);
}
assert.deepEqual(parseSoundSource(source.replace('48000hz', '48khz')), recipe);
assert.deepEqual(
  parseSoundSource(
    source.replace('48000hz', 'rate').replace('profile =', 'params { rate = 48khz; } profile ='),
  ),
  recipe,
);
assert.throws(
  () => parseSoundSource(source.replace('100ms', '19.999999999999999999ms')),
  /steps\[1\]\.duration/,
);
assert.throws(
  () => parseSoundSource(source.replace('gain = 0 -> 0.1', 'gain = 0 -> 2.00000000000000001')),
  /voices\[1\]\.gain/,
);
parseSoundUnit(`ashfox 1 module exact { export design D {
  x: second = 1.00000000000000001s;
  y: second = 1000.00000000000001ms;
  check bigger = x > 1s;
  check equal = x == y;
} }`);

const names = Array.from({ length: 1000 }, (_, index) => 'track' + index);
const body = names.map((id) => 'seq ' + id + ' = kit.play;').join('\n');
const parse = (text: string) => parseSoundUnit('ashfox 1 sound tracks {\n' + text + '\n}');
for (const between of ['', '} duration = span; params {']) {
  assert.throws(
    () => parse(`params { span = 1s; ${between}\n  span = 2s; }`),
    /ashfox:3:3: duplicate param span/,
  );
}
const scopes = parse(`import "kit.ashfox" as a { span = 2s; }
import "kit.ashfox" as b { span = 3s; }
params { span = 1s; } params { level = 0.5; }`);
const resolve = (params: typeof scopes.params, dim: string) =>
  resolveParamValue({ $param: 'span', $dim: dim }, params, assert.fail);
assert.equal(resolve(scopes.params, 'sec'), 1);
assert.deepEqual(scopes.params.level, { decimal: '0.5' });
assert.deepEqual(
  scopes.imports.map((i) => resolve(i.params!, 'sec')),
  [2, 3],
);
const long = '0.' + '3'.repeat(1023);
const repeated = parse(`params { span = ${long}s; }`).params;
for (const dim of ['sec', 'ms']) {
  const first = resolve(repeated, dim);
  assert.ok(isSoundDecimal(first));
  assert.equal(first.rounded, dim === 'sec' ? 1 / 3 : 1000 / 3);
  for (let i = 1; i < 16; i++) assert.equal(resolve(repeated, dim), first);
}
assert.throws(() => parse(`params { span =\n  ${long}3s; }`), /ashfox:3:3: .*1024 digits/);
assert.throws(() => parse(`duration =\n  ${long}3s;`), /ashfox:3:3: .*1024 digits/);
const knots = Array(16).fill('level').join(' -> ');
const curveSource = (extra: string) =>
  parse(`params { level = ${long}; }
voice v : noise { gain = ${knots}${extra}; }`);
curveSource('');
assert.throws(() => curveSource(' ->\n  invalid'), /ashfox:4:3: expected 2\.\.16 entries/);

const has = Set.prototype.has;
let checks = 0;
try {
  Set.prototype.has = function (value: unknown) {
    if (typeof value === 'string' && value.startsWith('track')) checks++;
    return has.call(this, value);
  };
  assert.throws(
    () => parse(body + '\nseq track999 = kit.play;'),
    /ashfox:1002:13: duplicate seq track999/,
  );
} finally {
  Set.prototype.has = has;
}
assert.equal(checks, names.length + 1);
for (let i = 0; i < 2; i++)
  assert.deepEqual(
    parse(body).sequences.map((s) => s.id),
    names,
  );

const original = globalThis.Uint32Array;
const rows: number[] = [];
try {
  globalThis.Uint32Array = new Proxy(original, {
    construct(target, args) {
      rows.push(args[0]);
      return Reflect.construct(target, args);
    },
  });
  const long = 'n'.repeat(200000);
  assert.equal(suggestClosest(long, ['noise', 'fm']), null);
  assert.deepEqual(rows, []);
  assert.equal(suggestClosest(long + 'ab', [long + 'ba']), long + 'ba');
  assert.deepEqual(rows, [5, 5, 5]);
} finally {
  globalThis.Uint32Array = original;
}
assert.throws(() => parseSoundUnit(source.replace(': noise', ': noies')), /Did you mean "noise"/);
assert.equal(suggestClosest('bat', ['cat', 'bar']), 'bar');
assert.equal(damerauLevenshtein('abc', 'xyzabc'), 3);
