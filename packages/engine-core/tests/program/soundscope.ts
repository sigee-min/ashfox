import assert from 'node:assert/strict';
import { parseSoundUnit } from '@ashfox/audio-core';
import { prepareSoundGraph } from '../../src/compiler/directory/sound';

const kit = `ashfox 1 module kit {
params { level = 0.8; }
export voice ping : noise { color = white; highpass = 100hz; lowpass = 3000hz; gain { env = ad; attack = 4ms; peak = level; } }
}`;
const steps = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `step hit${i} { voice = soundbank.ping; at = ${30 * i}ms; duration = 30ms; }`,
  ).join('\n');
const moduleText = (n: number) => `ashfox 1 module phrase {
import "./kit.ashfox" as soundbank { level = 0.6; };
export seq line { ${steps(n)} }
}`;
const entry = `ashfox 1 sound bell {
import "./phrase.ashfox" as first;
import "./phrase.ashfox" as second;
import "./kit.ashfox" as loud { level = 0.9; };
profile = ui;
duration = 0.5s;
seed = 7;
seq a = first.line;
seq b = second.line;
seq c { step accent { voice = loud.ping; at = 300ms; duration = 50ms; } }
variants { main = 1; }
master { gain = -12db; peak = -3db; }
}`;
const graph = (count: number, source = entry) => {
  const files = new Map(
    (
      [
        ['bell.ashfox', source],
        ['kit.ashfox', kit],
        ['phrase.ashfox', moduleText(count)],
      ] as const
    ).map(([path, source]) => [path, { path, source }]),
  );
  const parsed = new Map(
    [...files].map(([path, file]) => [path, parseSoundUnit(file.source, path)]),
  );
  const unit = parsed.get('kit.ashfox')!;
  let merges = 0;
  parsed.set('kit.ashfox', {
    ...unit,
    params: {
      get level() {
        merges++;
        return unit.params.level!;
      },
    },
  });
  const result = prepareSoundGraph(parsed, files, 'bell.ashfox');
  return { merges, result };
};

for (const count of [2, 8]) {
  const { merges, result } = graph(count);
  assert.equal(merges, 3);
  const voices = result.resolvedRecipe.voices;
  assert.ok(Array.isArray(voices));
  assert.deepEqual(
    voices.map((v) => [v.id, v.gain.peak]),
    [
      ['ping', 0.6],
      ['second_soundbank_ping', 0.6],
      ['loud_ping', 0.9],
    ],
  );
  const sequences = result.resolvedRecipe.sequences;
  assert.ok(Array.isArray(sequences));
  for (const [i, id] of ['ping', 'second_soundbank_ping'].entries()) {
    assert.deepEqual(
      sequences[i].steps.map((step: { voice: string }) => step.voice),
      Array(count).fill(id),
    );
  }
}
assert.throws(
  () => graph(2, entry.replace('seq b = second.line;', 'seq b = first.line;')),
  /sound\.unused-import.*second/,
);
assert.throws(() => graph(2, entry.replace('level = 0.9', 'wrong = 0.9')), /sound\.unknown-param/);
