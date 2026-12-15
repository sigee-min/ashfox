import assert from 'node:assert/strict';
import {
  SoundSyntaxError,
  compileSoundSource,
  parseSoundSource,
  parseSoundUnit,
  resolveCrossModuleSoundDesigns,
} from '../../src';

// 1. Native Sound DSL (ashfox 1) block syntax, units, curves, envelopes, and smart defaults.
const dsl = `ashfox 1
sound dsl_demo {
  profile = foley;
  duration = 450ms;
  seed = 777;
  space { preset = timber_room; mix = 22%; decay = 320ms; damping = 5.5khz; }

  voice body : waveguide {
    model = blade;
    pitch = log(0: 480hz -> 1: 620hz);
    damping = 0.3;
    stiffness = 0.65;
    brightness = 0.8;
    highpass = 80hz;
    eq { low = (140hz, 2db); mid = (1.4khz, -1.5db, 1.2); high = (6khz, 1.5db); }
    drive : tube { amount = 1.6; }
    fx : chorus { mix = 20%; rate = 1.8hz; depth = 30%; }
    pan = -0.65 -> 0.65;
    gain { env = adsr; attack = 8ms; decay = 90ms; sustain = 0.65; release = 110ms; peak = 0.92; curve = exp; }
  }

  voice wind : whoosh {
    velocity = lin(0: 0.3 -> 0.4: 2.1 -> 1: 0.2);
    thickness = 0.04;
    doppler = 0.7;
    sweep_pan = -0.5 -> 0.7;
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

const recipe = parseSoundSource(dsl, 'dsl_demo.ashfox');
assert.equal(recipe.sample_rate, 48000);
assert.equal(recipe.channels, 2);
assert.deepEqual(recipe.playback, { kind: 'oneshot' });
assert.equal(recipe.variants.length, 2);
assert.deepEqual(
  recipe.variants.map((v) => v.id),
  ['alternate', 'base'],
);
assert.equal(recipe.duration, 0.45);

const parameterized = dsl
  .replace('profile = foley;', 'params { low = 480hz; upper = 4ms; } profile = foley;')
  .replace('0: 480hz', '0: low')
  .replace('-4ms..4ms', '-4ms..upper');
assert.deepEqual(parseSoundSource(parameterized), recipe);
for (const [original, duplicate] of [
  ['mix = 22%;', 'mix = 22%; mix = 23%;'],
  ['vary_timing = -4ms..4ms;', 'vary_timing = -4ms..4ms; vary_timing = 0ms..1ms;'],
] as const) {
  assert.throws(() => parseSoundSource(dsl.replace(original, duplicate)), /duplicate/);
}

const products = compileSoundSource(dsl, 'dsl_demo.ashfox');
assert.equal(products.length, 2);
assert.equal(products[0]!.channels, 2);
assert.notDeepEqual(products[0]!.wav, products[1]!.wav);

// 2. Hard-cut rejection of legacy headers, camelCase keys, JSON syntax, legacy voice aliases, and dual-grammar shims.
assert.throws(
  () =>
    parseSoundSource(
      `ashfox-model 1 sound old_hdr { profile = ui; duration = 0.3s; seed = 1; master { peak = -2db; } }`,
      'legacy.ashfox',
    ),
  /expected "ashfox 1" header/,
);
assert.throws(
  () =>
    parseSoundSource(
      `ashfox-vfx 1 sound old_hdr { profile = ui; duration = 0.3s; seed = 1; master { peak = -2db; } }`,
      'legacy.ashfox',
    ),
  /expected "ashfox 1" header/,
);
for (const legacy of [
  `ashfox 1 sound old_arr { profile = ui; duration = 0.3s; seed = 1; voices = []; sequences = []; master { peak = -2db; } }`,
  `ashfox 1 sound old_obj { profile = ui; duration = 0.3s; seed = 1; voice v : noise { color = "white"; gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_res { profile = ui; duration = 0.3s; seed = 1; voice v : resonator { gain { env = ad; attack = 5ms; } } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_rate { profile = ui; duration = 0.3s; sampleRate = 48000; seed = 1; voice v : noise { color = white; gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_out { profile = ui; duration = 0.3s; seed = 1; outputs { wav; } voice v : noise { color = white; gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_flt { profile = ui; duration = 0.3s; seed = 1; voice v : noise { color = white; filter bandpass { cutoff = 800hz; } gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_exc { profile = ui; duration = 0.3s; seed = 1; voice v : noise { color = white; exciter = 0.8; gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_eq { profile = ui; duration = 0.3s; seed = 1; voice v : noise { color = white; eq { low { hz = 120hz; db = 2db; } } gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
  `ashfox 1 sound old_cut { profile = ui; duration = 0.3s; seed = 1; voice v : noise { color = white; cutoff = 1200hz; q = 1.0; gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
]) {
  assert.throws(
    () => parseSoundSource(legacy, 'legacy.ashfox'),
    (error: unknown) =>
      error instanceof SoundSyntaxError && error.diagnostics[0]?.code === 'sound.syntax',
  );
}
for (const alias of ['modal_plate', 'aero_whoosh', 'impulse_burst']) {
  assert.throws(
    () =>
      parseSoundSource(
        `ashfox 1 sound old_alias { profile = ui; duration = 0.3s; seed = 1; voice v : ${alias} { gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
        'legacy.ashfox',
      ),
    /unknown voice source type/,
  );
}
assert.throws(
  () =>
    parseSoundSource(
      `ashfox 1 sound old_tuple { profile = creature; duration = 0.3s; seed = 1; voice v : vocal { pitch = 200hz; formants = (500hz, 1500hz, 2500hz); gain = 0.5; } seq t { step a { voice = v; at = 0s; duration = 0.2s; } } master { peak = -2db; } }`,
      'legacy.ashfox',
    ),
  /expected \[/,
);

const designMod = parseSoundUnit(
  `ashfox 1
module shared_theme {
  export design Derived {
    fwd_mat: string = T.voice_mat;
  }
  export design T {
    alias_mat: string = T.voice_mat;
    double_dur: second = T.duration * 2;
    duration: second = 0.6s;
    mix: ratio = 20%;
    pitch: frequency = 420hz;
    edge: unit = 4u;
    voice_mat: string = "iron";
    check valid_dur = T.duration > 200ms;
    check valid_edge = T.edge > 0u;
    check valid_rem = 5 % 2 == 1;
    check valid_min = min(1, 2) == 1;
    check valid_max = max(2u, 4u) == 4u;
    check valid_clamp = clamp(9u, 1u, 5u) == 5u;
    check valid_abs = abs(-3) == 3;
  }
}`,
  'shared_theme.ashfox',
);
assert.deepEqual(designMod.designs?.Derived?.fwd_mat, { value: 'iron' });
assert.deepEqual(designMod.designs?.T?.duration, { value: 0.6, unit: 's' });
assert.deepEqual(designMod.designs?.T?.mix, { value: 20, unit: '%' });
assert.deepEqual(designMod.designs?.T?.pitch, { value: 420, unit: 'hz' });
assert.deepEqual(designMod.designs?.T?.voice_mat, { value: 'iron' });
assert.deepEqual(designMod.designs?.T?.alias_mat, { value: 'iron' });
assert.deepEqual(designMod.designs?.T?.double_dur, { value: 1.2, unit: 's' });

const squares = (seed: string, count: number) =>
  [
    `x0: ratio = ${seed};`,
    ...Array.from({ length: count }, (_, i) => `x${i + 1}: ratio = x${i} * x${i};`),
  ].join('\n');

const designSource = (fields: string, imports = '') =>
  `ashfox 1 module growth { ${imports} export design D {\n${fields}\n} }`;

// x11 = 2^-2048 is finite after conversion. Squaring its 2049-bit denominator
// again must fail even when nothing references the final field.
const small = parseSoundUnit(designSource(squares('0.5', 11)));
assert.deepEqual(small.designs?.D?.x11, { value: 0 });
for (const seed of ['0.5', '2']) {
  assert.throws(
    () => parseSoundUnit(designSource(squares(seed, 12)), 'unused.ashfox'),
    /unused\.ashfox:14:14: sound\.design-budget: Product/,
  );
}

const importedChain = designSource(squares('base.D.x0', 12), 'import "base" as base;');
const consumer = designSource('check valid = chain.D.x12 > 0%;', 'import "chain" as chain;');
assert.throws(
  () =>
    resolveCrossModuleSoundDesigns(
      new Map([
        ['consumer', parseSoundUnit(consumer)],
        ['chain', parseSoundUnit(importedChain)],
        ['base', parseSoundUnit(designSource('x0: ratio = 0.5;'))],
      ]),
      (_, path) => path,
      () => {},
      (file, offset, message) => {
        assert.equal(file, 'chain');
        assert.equal(offset, importedChain.indexOf('x11 * x11'));
        throw new Error(message);
      },
    ),
  /sound\.design-budget: Product/,
);

// Multiplication by the reciprocal fits. Comparing the same operands would
// require a 4098-bit cross product.
const wide = 1n << 2048n;
const reciprocal = `(1 / ${wide})`;
const exact = parseSoundUnit(
  designSource(`
  one: ratio = ${wide} * ${reciprocal};
  check lt = -1 / 3 < 0;
  check le = 1 / 3 <= 2 / 6;
  check ge = 2 / 6 >= 1 / 3;
  check gt = 2 / 3 > 1 / 3;
  check eq = 1 / 3 == 2 / 6;
  check ne = 1 / 3 != 2 / 3;
`),
);
assert.deepEqual(exact.designs?.D?.one, { value: 1 });
for (const expr of [
  `${wide} < ${reciprocal}`,
  `${wide} == ${reciprocal}`,
  `min(${wide}, ${reciprocal}) == 0`,
]) {
  assert.throws(
    () => parseSoundUnit(designSource(`check bound = ${expr};`), 'check.ashfox'),
    /check\.ashfox:2:15: sound\.design-budget: Product/,
  );
}

// Each square costs 2048² + 1 bit pairs, just over one sixteenth of the
// shared budget. Remainder keeps every result small.
const edge = 1n << 2047n;
const workload = (count: number) =>
  designSource(
    Array.from({ length: count }, (_, i) => `v${i}: ratio = (${edge} * ${edge}) % 2;`).join('\n'),
  );
assert.deepEqual(parseSoundUnit(workload(15)).designs?.D?.v14, { value: 0 });
assert.throws(
  () => parseSoundUnit(workload(16), 'work.ashfox'),
  /work\.ashfox:17:14: sound\.design-budget: Cumulative/,
);

// Each unit fits its own parse pass. The graph pass shares one allowance.
const half = workload(8);
assert.throws(
  () =>
    resolveCrossModuleSoundDesigns(
      new Map([
        ['first', parseSoundUnit(half)],
        ['second', parseSoundUnit(half)],
      ]),
      (_, path) => path,
      () => {},
      (file, offset, message) => {
        assert.equal(file, 'second');
        assert.equal(offset, half.lastIndexOf('('));
        throw new Error(message);
      },
    ),
  /sound\.design-budget: Cumulative/,
);

const litMod = parseSoundUnit(
  `ashfox 1
module lit_theme {
  export design Derived {
    b: string = T.a;
  }
  export design T {
    a: string = iron /* inline comment */;
    dur: second = 0.6s // line comment
    ;
    check c = a == "iron";
    check d_ok = dur == 600ms;
  }
}`,
  'lit_theme.ashfox',
);
assert.deepEqual(litMod.designs?.T?.a, { value: 'iron' });
assert.deepEqual(litMod.designs?.Derived?.b, { value: 'iron' });
assert.deepEqual(litMod.designs?.T?.dur, { value: 0.6, unit: 's' });

assert.throws(
  () =>
    parseSoundUnit(
      `ashfox 1 module bad { export design T { color: color = #ff0000; check invalid = false; } }`,
      'bad.ashfox',
    ),
  /asset\.design-check/,
);
assert.throws(
  () =>
    parseSoundUnit(
      `ashfox 1 module bad2 { export design T { d: second = 0.6s; check too_long = T.d > 1s; } }`,
      'bad2.ashfox',
    ),
  /asset\.design-check/,
);
assert.throws(
  () =>
    parseSoundUnit(
      `ashfox 1 module bad3 { export design T { check rem_bad = 5 % 2 == 0; } }`,
      'bad3.ashfox',
    ),
  /asset\.design-check/,
);
assert.throws(
  () =>
    parseSoundUnit(
      `ashfox 1 module bad4 { export design T { check uneval = missing_sym == 1; } }`,
      'bad4.ashfox',
    ),
  /asset\.design-check/,
);

// `: whoosh` requires explicit velocity.
const velocityLine = '    velocity = lin(0: 0.3 -> 0.4: 2.1 -> 1: 0.2);\n';
assert.throws(
  () => parseSoundSource(dsl.replace(velocityLine, ''), 'w.ashfox'),
  /missing field velocity/,
);

process.stdout.write(
  'sound dsl: ashfox 1 blocks, units, shorthand curves, smart defaults, and legacy rejection passed\n',
);
