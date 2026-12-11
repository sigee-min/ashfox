import assert from 'node:assert/strict';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { buildUseSnippets } from '../src/studio/snippets.js';

const loaderModule = 'three/addons/loaders/GLTFLoader.js';
const decoderModule = 'three/addons/libs/meshopt_decoder.module.js';

const runSnippet = (entry) => {
  const snippets = buildUseSnippets(entry, 'en', {}, 'https://example.test/agent.md');
  const code = snippets.find((snippet) => snippet.id === 'three').code;
  const imports = [];
  const added = [];
  const mixers = [];
  const played = [];
  const deltas = [];
  const decoder = {};
  let finishLoad;
  class GLTFLoader {
    setMeshoptDecoder(value) {
      assert.equal(value, decoder);
      return this;
    }
    load(url, onLoad) {
      assert.equal(url, entry.outputHref);
      finishLoad = onLoad;
    }
  }
  class AnimationMixer {
    constructor(root) {
      mixers.push(root);
    }
    clipAction(clip) {
      return { play: () => played.push(clip) };
    }
    update(delta) {
      deltas.push(delta);
    }
  }
  const modules = new Map([
    ['three', { AnimationMixer }],
    [loaderModule, { GLTFLoader }],
    [decoderModule, { MeshoptDecoder: decoder }],
  ]);
  // Execute the generated module with isolated stand-ins, retaining lexical import semantics.
  const executable = transformSync(
    code + '\ntypeof updateAnimation === "function" ? updateAnimation : undefined;',
    { format: 'cjs', loader: 'js' },
  ).code;
  const update = vm.runInNewContext(executable, {
    require(name) {
      imports.push(name);
      assert.ok(modules.has(name), `Unexpected module: ${name}`);
      return modules.get(name);
    },
    scene: { add: (root) => added.push(root) },
  });
  assert.equal(typeof finishLoad, 'function');
  return { imports, added, mixers, played, deltas, update, finishLoad };
};

// Model motions take precedence; VFX can select the first catalog clip instead.
for (const [entry, name] of [
  [
    {
      domain: 'model',
      outputHref: '/media/catalog/model.glb',
      motions: ['walk', 'run'],
      meta: { clips: ['idle'] },
    },
    'walk',
  ],
  [
    {
      domain: 'vfx',
      outputHref: '/media/catalog/effect.glb',
      motions: [],
      meta: { clips: ["burst's glow"] },
    },
    "burst's glow",
  ],
]) {
  const snippet = runSnippet(entry);
  assert.deepEqual(snippet.imports, ['three', loaderModule, decoderModule]);
  assert.equal(typeof snippet.update, 'function');
  snippet.update(0.5); // Safe before asynchronous loading completes.
  assert.deepEqual(snippet.deltas, []);

  const root = {};
  const selected = { name };
  snippet.finishLoad({ scene: root, animations: [{ name: 'unselected' }, selected] });
  assert.deepEqual(snippet.added, [root]);
  assert.deepEqual(snippet.mixers, [root]);
  assert.deepEqual(snippet.played, [selected]);
  for (const delta of [0, 1 / 60, 1 / 30]) snippet.update(delta);
  assert.deepEqual(snippet.deltas, [0, 1 / 60, 1 / 30]);

  // A stale catalog clip name still loads the mesh without allocating or updating a mixer.
  const missing = runSnippet(entry);
  missing.finishLoad({ scene: root, animations: [{ name: 'unselected' }] });
  missing.update(1 / 60);
  assert.deepEqual(missing.added, [root]);
  assert.deepEqual(missing.mixers, []);
  assert.deepEqual(missing.played, []);
  assert.deepEqual(missing.deltas, []);
}

// Static GLBs use only the loader and decoder, with no animation setup or frame hook.
for (const entry of [
  { domain: 'model', outputHref: '/media/catalog/static.glb' },
  { domain: 'structure', outputHref: '/media/catalog/structure.glb', meta: { clips: [] } },
]) {
  const snippet = runSnippet(entry);
  assert.deepEqual(snippet.imports, [loaderModule, decoderModule]);
  assert.equal(snippet.update, undefined);
  const root = {};
  snippet.finishLoad({ scene: root, animations: [] });
  assert.deepEqual(snippet.added, [root]);
  assert.deepEqual(snippet.mixers, []);
  assert.deepEqual(snippet.played, []);
  assert.deepEqual(snippet.deltas, []);
}
