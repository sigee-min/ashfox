import assert from 'node:assert/strict';
import { buildUseSnippets } from '../src/studio/snippets.js';

const snippetsFor = (meta) =>
  Object.fromEntries(
    buildUseSnippets(
      {
        id: 'sound',
        domain: 'sound',
        sourceHref: '/sound.ashfox',
        outputHref: '/media/catalog/sound.wav',
        meta,
      },
      'en',
      {},
      'https://example.test/agent.md',
    ).map((snippet) => [snippet.id, snippet.code]),
  );

for (const loop of [false, true, undefined]) {
  const s = snippetsFor({ channels: 2, sampleRate: 48000, durationSec: 1.5, loop });
  assert.deepEqual(Object.keys(s), ['agent', 'cli', 'three', 'bevy']);
  assert.equal(s.three.includes('src.loop = true;'), loop === true);
  assert.ok(s.bevy.includes('asset_server.load("sound.wav")'));
}
