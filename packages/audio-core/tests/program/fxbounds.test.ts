import assert from 'node:assert/strict';
import { compileSoundSource, SoundSyntaxError } from '../../src';
import { fixture, native } from './fixture';

const file = 'fx-bounds.ashfox';
const base = native(fixture());
const cases = [
  {
    kind: 'chorus',
    field: 'rate',
    edge: 8,
    inside: 7.99,
    outside: 10,
    unit: 'hz',
    range: '0.05..8',
  },
  {
    kind: 'phaser',
    field: 'rate',
    edge: 8,
    inside: 7.99,
    outside: 10,
    unit: 'hz',
    range: '0.05..8',
  },
  {
    kind: 'phaser',
    field: 'stages',
    edge: 8,
    inside: 7,
    outside: 12,
    unit: '',
    range: 'integer 2..8',
  },
  {
    kind: 'delay',
    field: 'feedback',
    edge: 0.92,
    inside: 0.91,
    outside: 0.95,
    unit: '',
    range: '0..0.92',
  },
  {
    kind: 'delay',
    field: 'damping',
    edge: 300,
    inside: 301,
    outside: 200,
    unit: 'hz',
    range: '300..18000',
  },
  {
    kind: 'shimmer',
    field: 'feedback',
    edge: 0.85,
    inside: 0.84,
    outside: 0.95,
    unit: '',
    range: '0..0.85',
  },
] as const;

const withFx = ({ kind, field, unit }: (typeof cases)[number], value: number): string => {
  const time = kind === 'delay' ? ' time_ms = 40ms;' : '';
  return base.replace(
    'voice tone : fm {',
    `voice tone : fm {\n    fx : ${kind} { mix = 0.5;${time}\n      ${field} = ${value}${unit};\n    }`,
  );
};

for (const fx of cases) {
  const label = `${fx.kind}.${fx.field}`;
  const atEdge = withFx(fx, fx.edge);
  const [first] = compileSoundSource(atEdge, file);
  const [repeated] = compileSoundSource(atEdge, file);
  const [inside] = compileSoundSource(withFx(fx, fx.inside), file);
  assert.ok(first && repeated && inside, label);
  assert.equal(Buffer.compare(first.wav, repeated.wav), 0, `${label} renders deterministically`);
  assert.notEqual(Buffer.compare(first.wav, inside.wav), 0, `${label} changes up to its boundary`);
}

for (const fx of cases) {
  const invalid = withFx(fx, fx.outside);
  assert.throws(
    () => compileSoundSource(invalid, file),
    (error) => {
      assert.ok(error instanceof SoundSyntaxError);
      assert.equal(error.file, file);
      assert.equal(
        error.line,
        invalid.split('\n').findIndex((line) => line.startsWith(`      ${fx.field} =`)) + 1,
      );
      assert.equal(error.column, 7);
      assert.ok(
        error.detail.includes(`.fx[0].${fx.field}: expected ${fx.range}; received ${fx.outside}`),
      );
      return true;
    },
    `${fx.kind}.${fx.field} rejects ${fx.outside}`,
  );
}
