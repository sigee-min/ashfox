import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');

// Landing parity (sweep #13, #14) + viewer zero-legacy contracts (#48, #53, #82, #84).
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { SDK_TEXT_LOADERS } = require(path.join(repoRoot, 'scripts/shared/sdkLibrary.js'));
const read = (rel) => readFile(path.join(repoRoot, rel), 'utf8');

for (const rel of ['scripts/landing/viewer/ibl.js']) {
  const text = await read(rel);
  assert.match(text, /applyStudioEnvironment/, `${rel} uses the shared studio IBL`);
  assert.doesNotMatch(
    text,
    /PMREMGenerator|RoomEnvironment|EquirectangularReflectionMapping/,
    `${rel} must not bake a private environment`,
  );
}

for (const rel of ['scripts/landing/viewer/scene.js']) {
  const text = await read(rel);
  assert.match(text, /addViewportLighting\(scene\)/, `${rel} uses the shared studio rig`);
  assert.doesNotMatch(
    text,
    /new THREE\.(HemisphereLight|DirectionalLight)\(/,
    `${rel} must not build its own studio lights`,
  );
  // #48: no dead 'day' stage lookup or unreachable non-atmosphere world branch
  assert.doesNotMatch(
    text,
    /stage\s*===\s*['"]day['"]/,
    `${rel} must not look up nonexistent 'day' stage`,
  );
  assert.doesNotMatch(
    text,
    /else if \(cfg\.background === null && activeDomain === 'world'\)/,
    `${rel} must not keep unreachable world backdrop branch`,
  );
}

// #53: deterministic viewer ready handshake without 60x50ms polling or dual stop fallback
{
  const stage3d = await read('apps/site/src/studio/stage/stage3d.js');
  const landingJs = await read('apps/site/src/landing.js');
  const viewerEntry = await read('scripts/landing/viewer.js');
  assert.match(viewerEntry, /ashfox:viewer-ready/, 'viewer dispatches deterministic ready event');
  assert.doesNotMatch(
    stage3d,
    /setTimeout\(resolve,\s*50\)/,
    'stage3d must not poll with 50ms timer',
  );
  assert.doesNotMatch(
    landingJs,
    /setTimeout\(resolve,\s*50\)/,
    'landing must not poll with 50ms timer',
  );
  assert.doesNotMatch(
    stage3d,
    /setPlaying\?\.\(false\)/,
    'stage3d stop must use canonical controller.stop()',
  );
  // #301: one shared waiter; no ashfoxViewerReady promise or per-page copies remain.
  const handshake = await read('apps/site/src/viewerReady.js');
  assert.match(handshake, /window\.ashfoxWhenViewer = /, 'viewerReady.js owns the waiter');
  for (const [rel, text] of [
    ['stage3d.js', stage3d],
    ['landing.js', landingJs],
    ['viewer.js', viewerEntry],
  ]) {
    assert.doesNotMatch(
      text,
      /ashfoxViewerReady|addEventListener\(\s*'ashfox:viewer-ready'/,
      `${rel} must not re-own the handshake`,
    );
  }
  assert.match(stage3d, /window\.ashfoxWhenViewer\(\)/, 'stage3d awaits the shared waiter');
  assert.match(landingJs, /window\.ashfoxWhenViewer\(\)/, 'landing awaits the shared waiter');
}

// #84: backdrop requires canonical cameraSpawn.target (no heightMin/heightMax * 0.35 fallback)
{
  const backdrop = await read('scripts/landing/viewer/backdrop.js');
  assert.doesNotMatch(
    backdrop,
    /heightMin|heightMax|0\.35/,
    'backdrop must not guess target from heightMin/heightMax',
  );
  assert.match(
    backdrop,
    /missing required cameraSpawn\.target/,
    'backdrop must fail closed without cameraSpawn.target',
  );
}

// #82: motion controller selects clips[0] by default (never hardcoded wing_display) and honors ashfoxPreviewClip
{
  const tempDir = await mkdtemp(path.join(tmpdir(), 'ashfox-motion-contract-'));
  try {
    const outfile = path.join(tempDir, 'motion.bundle.mjs');
    buildSync({
      stdin: {
        contents: `
          import * as THREE from 'three';
          export { THREE };
          export { createMotionController } from ${JSON.stringify(path.join(repoRoot, 'scripts/landing/viewer/motion.js'))};
        `,
        resolveDir: repoRoot,
        loader: 'js',
      },
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      absWorkingDir: repoRoot,
      loader: SDK_TEXT_LOADERS,
    });
    const { THREE, createMotionController } = await import(pathToFileURL(outfile).href);
    const root = new THREE.Group();
    const idle = new THREE.AnimationClip('idle', 1.0, []);
    const wing = new THREE.AnimationClip('wing_display', 1.0, []);
    const ctrl = createMotionController({ matches: false });
    ctrl.attach(root, [idle, wing]);
    assert.equal(
      ctrl.getState().activeClip,
      'idle',
      'default clip must be clips[0], not wing_display',
    );
    root.userData.ashfoxPreviewClip = 'wing_display';
    ctrl.attach(root, [idle, wing]);
    assert.equal(
      ctrl.getState().activeClip,
      'wing_display',
      'explicit ashfoxPreviewClip is honored',
    );
    ctrl.dispose();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

console.log('landing studio lighting and viewer zero-legacy parity tests passed');
