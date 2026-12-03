import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Landing parity (sweep #13, #14): the landing viewer and thumbnails light
// through render-core's studio rig and IBL; the rig itself is covered by
// apps/cli/tests/integration/studiorig.test.ts on the render-core track.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFile(path.join(repoRoot, rel), 'utf8');

for (const rel of ['scripts/landing/viewer/ibl.js', 'scripts/landing/thumbs.js']) {
  const text = await read(rel);
  assert.match(text, /applyStudioEnvironment/, `${rel} uses the shared studio IBL`);
  assert.doesNotMatch(
    text,
    /PMREMGenerator|RoomEnvironment|EquirectangularReflectionMapping/,
    `${rel} must not bake a private environment`,
  );
}

for (const rel of ['scripts/landing/viewer/scene.js', 'scripts/landing/thumbs.js']) {
  const text = await read(rel);
  assert.match(text, /addViewportLighting\(scene\)/, `${rel} uses the shared studio rig`);
  assert.doesNotMatch(
    text,
    /new THREE\.(HemisphereLight|DirectionalLight)\(/,
    `${rel} must not build its own studio lights`,
  );
}

console.log('landing studio lighting parity tests passed');
