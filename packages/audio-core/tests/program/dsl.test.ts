import assert from 'node:assert/strict';
import {
  SoundSyntaxError,
  compileSoundSource,
  compileSoundRecipe,
  prepareSoundRecipe,
  parseSoundUnit,
  resolveCrossModuleSoundDesigns,
} from '../../src';
import { fixture, STD_BANKS } from './fixture';

const effect = (layers: string, voice = '', banks = STD_BANKS) =>
  compileSoundSource(
    `ashfox 1
sound test { profile = ui; duration = 1s; seed = 123; channels = 1;
  variants { base = 42; alternate = 43; }
  ${voice}
  sfx { ${layers} }
  master { gain = -12db; peak = -3db; }
}`,
    'effect.ashfox',
    banks,
  );
const contact = 'transient { duration = 60ms; }';
const explicit = compileSoundRecipe({
  ...fixture(),
  voices: [
    {
      id: 'tap',
      source: { kind: 'noise', color: 'pink' },
      lowpass: 6000,
      gain: { env: 'ad', attack: 0, curve: 'exp', peak: 0.22 },
    },
  ],
  sequences: [
    {
      id: 'hit',
      layer: 'transient',
      start: 0,
      steps: [{ id: 'primary', voice: 'tap', at: 0, duration: 0.06, gain: 0.55 }],
    },
  ],
});
assert.deepEqual(
  effect(contact).map((p) => p.wav),
  explicit.map((p) => p.wav),
);
const grouped = prepareSoundRecipe({
  ...fixture(),
  sequences: [{ ...fixture().sequences[0], layer: 'body' }],
  output: { gainDb: 0, peakDb: -1, targetLufs: -14, limit: true },
});
const ordinary = grouped.compile('tone');
let captures = 0;
for (const product of ordinary) {
  const variant = product.variant;
  const capture = () => ++captures;
  assert.throws(() => grouped.compile('tone', { variant: 'missing', capture }), /variant/);
  assert.deepEqual(grouped.compile('tone', { variant, capture }), [product]);
}
assert.equal(captures, ordinary.length);
assert.deepEqual(grouped.compile('tone'), ordinary);
const motion = 'whoosh { duration = 150ms; }';
const solid = 'material = metal; bank = steel; body { duration = 300ms; }';
assert.deepEqual(effect(motion + solid + contact), effect(contact + solid + motion));
const replacement = STD_BANKS.map(({ file, source }) => ({
  file,
  source: source.replace('modal steel {', 'modal alloy {'),
}));
assert.deepEqual(effect(solid.replace('steel', 'alloy'), '', replacement), effect(solid));
assert.throws(() => effect(solid, '', replacement), /unknown modal bank "steel"/);
const single = effect(motion)[0]!;
assert.deepEqual(single.sfx?.layers, ['whoosh']);
const later = effect(motion + 'transient { at = 500ms; duration = 60ms; }')[0]!;
const onset = Math.floor(single.wav.length / 3);
assert.ok(single.wav.subarray(0, onset).every((byte, i) => byte === later.wav[i]));
assert.notDeepEqual(
  effect(
    'transient { duration = 60ms; sweetener = tick; }',
    'voice tick : noise { color = white; gain { env = ad; attack = 0ms; } }',
  )[0]!.wav,
  explicit[0]!.wav,
);
for (const [input, reason] of [
  ['', /at least one/],
  [motion + motion, /duplicate layer/],
  ['sweetener = tap;' + motion, /unknown sfx field/],
  ['body { duration = 200ms; } material = jelly;', /unknown modal bank "jelly"/],
  ['whoosh { duration = 100ms; sweetener = missing; }', /unknown voice missing/],
  ['size = 1.01;' + motion, /effect.ashfox:5:.*size.*0\.\.1/],
] as const)
  assert.throws(() => effect(input), reason);

const dsl = `ashfox 1
sound dsl_demo {
  profile = foley; duration = 450ms; seed = 777;
  room_ir local_room { mix = 0.2; decay = 0.38s; damping = 4500hz; size = 0.65; pre_delay_ms = 8ms; width = 0.9; er_gain = 0.55; fdn_gain = 0.55; }
  space { preset = local_room; mix = 22%; decay = 320ms; damping = 5.5khz; }
  instrument blade { burst_ms = 2.5ms; coupling = 0.18; damping = 0.18; stiffness = 0.65; brightness = 0.75; }
  voice body : waveguide {
    model = blade; pitch = log(0: 480hz -> 1: 620hz); damping = 0.3; stiffness = 0.65; brightness = 0.8;
    highpass = 80hz; eq { low = (140hz, 2db); mid = (1.4khz, -1.5db, 1.2); high = (6khz, 1.5db); }
    drive : tube { amount = 1.6; }
    fx : chorus { mix = 20%; rate = 1.8hz; depth = 30%; }
    pan = -0.65 -> 0.65;
    gain { env = adsr; attack = 8ms; decay = 90ms; sustain = 0.65; release = 110ms; peak = 0.92; curve = exp; }
  }
  voice wind : whoosh {
    velocity = lin(0: 0.3 -> 0.4: 2.1 -> 1: 0.2); thickness = 0.04; doppler = 0.7; sweep_pan = -0.5 -> 0.7;
    duck { by = body; amount = 35%; release_ms = 60ms; }
    drift { target = pan; depth = 25%; rate = 1.2hz; }
    gain { env = ad; attack = 6ms; peak = 0.8; curve = exp; }
  }
  seq hit {
    start = 10ms;
    step blade { voice = body; at = 0s; duration = 380ms; vary_timing = -4ms..4ms; vary_pitch = -35cents..35cents; vary_gain = 90%..110%; }
    step air { voice = wind; at = 15ms; duration = 350ms; }
  }
  master { target = -13lufs; peak = -1.5db; punch = 35%; limit = true; }
}`;

const products = compileSoundSource(dsl, 'dsl_demo.ashfox');
assert.equal(products.length, 2);
assert.equal(products[0]!.sample_rate, 48000);
assert.equal(products[0]!.channels, 2);
assert.deepEqual(products[0]!.playback, { kind: 'oneshot' });
assert.deepEqual(
  products.map((p) => p.variant),
  ['alternate', 'base'],
);
assert.deepEqual(
  compileSoundSource(
    dsl
      .replace('profile = foley;', 'params { low = 480hz; upper = 4ms; } profile = foley;')
      .replace('0: 480hz', '0: low')
      .replace('-4ms..4ms', '-4ms..upper'),
    'dsl_demo.ashfox',
  ),
  products,
);
assert.throws(
  () => compileSoundSource(dsl.replace('mix = 22%;', 'mix = 22%; mix = 23%;'), 'dup.ashfox'),
  /duplicate/,
);
assert.throws(
  () =>
    compileSoundSource(
      dsl.replace('velocity = lin(0: 0.3 -> 0.4: 2.1 -> 1: 0.2);', ''),
      'w.ashfox',
    ),
  /missing field velocity/,
);
assert.notDeepEqual(products[0]!.wav, products[1]!.wav);

// Hard-cut rejection of legacy headers, JSON syntax, legacy aliases, and camelCase keys.
for (const bad of [
  `ashfox-model 1 sound old_hdr { profile = ui; duration = 0.3s; seed = 1; master { peak = -2db; } }`,
  `ashfox 1 sound old_arr { profile = ui; duration = 0.3s; seed = 1; voices = []; sequences = []; master { peak = -2db; } }`,
  `ashfox 1 sound old_rate { profile = ui; duration = 0.3s; sampleRate = 48000; seed = 1; voice v : noise { color = white; gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_alias { profile = ui; duration = 0.3s; seed = 1; voice v : modal_plate { gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
]) {
  assert.throws(
    () => compileSoundSource(bad, 'legacy.ashfox'),
    (err: unknown) =>
      err instanceof SoundSyntaxError ||
      (err instanceof Error && /header|unknown voice/.test(err.message)),
  );
}

// Design evaluation, cross-module 512-bit rational budget, and design checks.
const squares = (seed: string, n: number) =>
  [
    `x0: ratio = ${seed};`,
    ...Array.from({ length: n }, (_, i) => `x${i + 1}: ratio = x${i} * x${i};`),
  ].join('\n');
const designMod = (fields: string, imports = '') =>
  `ashfox 1 module g { ${imports} export design D {\n${fields}\n} }`;

assert.deepEqual(parseSoundUnit(designMod(squares('0.5', 8))).designs?.D?.x8, { value: 2 ** -256 });
assert.throws(
  () => parseSoundUnit(designMod(squares('0.5', 9)), 'unused.ashfox'),
  /sound\.design-budget:/,
);
const importedChain = designMod(squares('base.D.x0', 9), 'import "base" as base;');
assert.throws(
  () =>
    resolveCrossModuleSoundDesigns(
      new Map([
        [
          'consumer',
          parseSoundUnit(designMod('check v = chain.D.x9 > 0%;', 'import "chain" as chain;')),
        ],
        ['chain', parseSoundUnit(importedChain)],
        ['base', parseSoundUnit(designMod('x0: ratio = 0.5;'))],
      ]),
      (_, p) => p,
      () => {},
      (_f, _o, msg) => {
        throw new Error(msg);
      },
    ),
  /sound\.design-budget:/,
);
assert.throws(
  () => parseSoundUnit('ashfox 1 module b { export design T { check invalid = false; } }'),
  /asset\.design-check/,
);

process.stdout.write('sound dsl: ashfox 1 blocks, designs, and legacy rejection passed\n');
