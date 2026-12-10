import assert from 'node:assert/strict';
import { compileSoundSource, parseSoundSource } from '../../src';
import { fixture, native } from './fixture';

// The default loop crossfade is derived once from the resolved endpoints, so literal and
// parameterized loops deliver identical bytes and an explicit xfade always wins.
const base = fixture();
const text = native({
  ...base,
  playback: { kind: 'loop', start: 0.4, end: 0.5, crossfade: 0.01 },
});
const withLoop = (loop: string, params = ''): string =>
  text
    .replace(/ {2}loop \{[^\n]*\}/, `  ${loop}`)
    .replace(`sound ${base.id} {\n`, `sound ${base.id} {\n${params}`);
const params = (start: number, end: number, extra = ''): string =>
  `  params { ls = ${start}s; le = ${end}s;${extra} }\n`;
const crossfadeOf = (source: string): number => {
  const playback = parseSoundSource(source).playback;
  assert.equal(playback.kind, 'loop');
  return playback.crossfade;
};
const sameProducts = (literal: string, parameterized: string): readonly { frames: number }[] => {
  const a = compileSoundSource(literal, 'literal.ashfox');
  const b = compileSoundSource(parameterized, 'param.ashfox');
  assert.equal(a.length, b.length);
  a.forEach((p, i) => {
    assert.equal(p.frames, b[i]!.frames);
    assert.equal(Buffer.compare(Buffer.from(p.wav), Buffer.from(b[i]!.wav)), 0);
  });
  return a;
};

// Short 55 ms loop: the old 50 ms parameterized fallback exceeded a quarter of the resolved
// loop and was rejected; the resolved default is 2.75 ms and delivers 2640 - 132 frames.
{
  const literal = withLoop('loop { at = 0.4s..0.455s; }');
  const parameterized = withLoop('loop { at = ls..le; }', params(0.4, 0.455));
  assert.ok(Math.abs(crossfadeOf(parameterized) - 0.00275) < 1e-12);
  assert.equal(crossfadeOf(literal), crossfadeOf(parameterized));
  for (const p of sameProducts(literal, parameterized)) assert.equal(p.frames, 2508);
}
// Defaulted mid-range endpoints: 5% of a resolved 0.2 s loop.
{
  const literal = withLoop('loop { at = 0.3s..0.5s; }');
  const parameterized = withLoop('loop { at = ls..le; }', params(0.3, 0.5));
  assert.ok(Math.abs(crossfadeOf(parameterized) - 0.01) < 1e-12);
  assert.equal(crossfadeOf(literal), crossfadeOf(parameterized));
  sameProducts(literal, parameterized);
}
// The default clamps to 2 ms below (a 20 ms loop delivers 960 - 96 frames and is rejected by the
// delivered-length floor, not by an oversized overlap) and to 80 ms above.
assert.throws(
  () => crossfadeOf(withLoop('loop { at = ls..le; }', params(0.4, 0.42))),
  /minimum delivered length 2400 frames; received 864/,
);
{
  const long = (source: string) => source.replace('duration = 1s;', 'duration = 2s;');
  const literal = long(withLoop('loop { at = 0s..2s; }'));
  const parameterized = long(withLoop('loop { at = ls..le; }', params(0, 2)));
  assert.equal(crossfadeOf(literal), 0.08);
  assert.equal(crossfadeOf(parameterized), 0.08);
  sameProducts(literal, parameterized);
}
// Explicit crossfades keep precedence, literal or parameterized.
{
  const literal = withLoop('loop { at = 0.3s..0.5s; xfade = 0.004s; }');
  const parameterized = withLoop(
    'loop { at = ls..le; xfade = xf; }',
    params(0.3, 0.5, ' xf = 4ms;'),
  );
  assert.equal(crossfadeOf(literal), 0.004);
  assert.equal(crossfadeOf(parameterized), 0.004);
  sameProducts(literal, parameterized);
}
process.stdout.write(
  'loopxfade: resolved default crossfade for literal/parameterized, clamped and explicit endpoints passed\n',
);
