import assert from 'node:assert/strict';
import {
  compileSoundSource,
  encodeWav,
  master,
  measure,
  parseSoundSource,
  parseSoundUnit,
  render,
  SoundSyntaxError,
} from '../../src';
import { readRecipe } from '../../src/read';
import { envelope, fixture, native } from './fixture';

const recipe = fixture();
const text = native(recipe);
const products = compileSoundSource(text, 'sound.ashfox');
assert.deepEqual(products, compileSoundSource(text, 'sound.ashfox'));
assert.deepEqual(products[0]!.wav, products[1]!.wav, 'unmodulated FM has no random behavior');

const expanded = text.replace(
  'seed = 123;',
  `// voices = []; }\nmeta marker : fx.note { text = "}; voices = []; {"; }\nanchor spot : fx.position { /* } */ data = "{;"; }\nfor i in 0..1 { for j in 0..1 { seed = (123 + i + j); } }`,
);
assert.deepEqual(parseSoundUnit(expanded).hookAliases, ['fx']);
assert.deepEqual(compileSoundSource(expanded, 'sound.ashfox'), products);

const repeated = `ashfox 1 sound test {\n for i in 0..2 { for j in 0..2 { voice v_\${i}_\${j} : noise { color = white; } } }\n preview { label = "};"; }\n}`;
assert.deepEqual(
  parseSoundUnit(repeated).voices.map((v) => v.id),
  ['v_0_0', 'v_0_1', 'v_1_0', 'v_1_1'],
);
assert.equal(
  parseSoundUnit(repeated).previews[0]?.fieldSpans.label?.start.offset,
  repeated.indexOf('label'),
);
for (const [bad, token] of [
  ['colro = white;', 'colro'],
  ['color = "white";', '"white"'],
  ['gain = 12ms;', '12ms'],
] as const) {
  const src = repeated.replace('color = white;', bad);
  assert.throws(
    () => parseSoundUnit(src),
    (err: unknown) => {
      assert.ok(err instanceof SoundSyntaxError);
      const { start, end } = err.diagnostics[0]!.span;
      assert.equal(start.offset, src.indexOf(token));
      assert.equal(end.offset, start.offset + token.length);
      return true;
    },
  );
}

for (const product of products) {
  const b = Buffer.from(product.wav);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(40), product.frames * 2);
  assert.equal(product.rawFrames, 48000);
  const decoded = Float64Array.from(
    { length: product.frames },
    (_, i) => b.readInt16LE(44 + 2 * i) / 32767,
  );
  assert.deepEqual(measure(decoded), {
    peak: product.peak,
    rms: product.rms,
    dc: product.dc,
    seamDelta: product.seamDelta,
    maxAdjacentDelta: product.maxAdjacentDelta,
  });
}

assert.ok(Object.isFrozen(readRecipe(recipe).voices[0]!.source));
assert.throws(
  () => parseSoundSource(text.replace('highpass = 10hz;', 'highpass = 20000hz;'), 'owned.ashfox'),
  /owned\.ashfox:\d+:\d+: sound\.invalid: recipe\.voices\[0\]\.highpass/,
);
assert.equal(parseSoundSource(text.replace(/^\s*start\s*=.*;\r?\n?/m, '')).sequences[0]!.start, 0);
assert.throws(() => encodeWav(new Float64Array([NaN])), /Non-finite/);
assert.throws(() => master(new Float64Array([0, 0]), recipe.output), /silent/);
const half = {
  ...recipe,
  sequences: [
    { ...recipe.sequences[0]!, steps: [{ ...recipe.sequences[0]!.steps[0]!, gain: 0.5 }] },
  ],
};
const fullPcm = master(render(recipe), recipe.output);
const halfPcm = master(render(half), recipe.output);
for (let i = 0; i < fullPcm.length; i++) assert.equal(halfPcm[i], fullPcm[i]! * 0.5);
assert.throws(
  () =>
    compileSoundSource(
      native({
        ...recipe,
        voices: [{ ...recipe.voices[0]!, gain: envelope(0.000001) }],
        output: { gainDb: -24, peakDb: -3 },
      }),
      'tiny',
    ),
  /quantizes to silence/,
);

process.stdout.write(
  'sound: closed grammar, deterministic products, and gain/silence gates passed\n',
);
