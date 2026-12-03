/**
 * Fixtures for platform.test.mjs: synthetic terrain bins, a flat thornhold_basin manifest
 * with the real settlement layout, compiled hooks of the siege cast (from the built GLBs),
 * a fake asset library whose templates have no clips, and a headless harness that boots a
 * game definition with scripted input, a real follow camera and a recording null HUD.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  STRUCTURE_BOUNDS,
  THORNHOLD,
  SELLSWORDS_POIS,
  chunkList,
  flatBins,
  siegeManifest,
} from './fixtures/worlds/thornhold_basin.mjs';
import { HOOKS, MODEL_BOUNDS } from './fixtures/hooks.mjs';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const firstExisting = (label, candidates) => {
  const hit = candidates.map((rel) => path.join(repoRoot, rel)).find((abs) => existsSync(abs));
  if (!hit) throw new Error(`${label} not found; looked in ${candidates.join(', ')}`);
  return hit;
};

/** Absolute, JSON-quoted module path under `demo/<dir>`. */
export const viewerModule = (dir, file) =>
  JSON.stringify(path.join(firstExisting(dir, [`demo/${dir}`]), file));

const platformExports = () => {
  const m = (file) => viewerModule('platform', file);
  return `
    import * as THREE from 'three';
    import RAPIER from '@dimforge/rapier3d-compat';
    export { THREE, RAPIER };
    export { createRng } from ${m('rng.js')};
    export { createMachine, createLifecycle } from ${m('machine.js')};
    export { createGame } from ${m('game.js')};
    export { loadRapier, createPhysics, LAYER, groups } from ${m('physics.js')};
    export { createHeightSampler, createWorldAnchors } from ${m('terrain.js')};
    export { buildTerrainColliders, buildStructureColliders, readHooks } from ${m('colliders.js')};
    export { createNullGraphics } from ${m('graphics.js')};
    export { createNullAudio } from ${m('audio.js')};
`;
};

/**
 * Bundles the platform modules (plus `extra` ESM source) for Node with esbuild, imports the
 * bundle and initialises real Rapier the way the browser does (global, then loadRapier).
 */
export const loadPlatform = async (name, extra = '') => {
  const tempDir = await mkdtemp(path.join(tmpdir(), `ashfox-${name}-test-`));
  const outfile = path.join(tempDir, `${name}.bundle.mjs`);
  buildSync({
    stdin: { contents: `${platformExports()}\n${extra}`, resolveDir: repoRoot, loader: 'js' },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    absWorkingDir: repoRoot,
    logLevel: 'error',
  });
  const P = await import(pathToFileURL(outfile).href);
  globalThis.AshfoxRapier = P.RAPIER;
  const RAPIER = await P.loadRapier('/media/catalog/physics.js');
  return { P, RAPIER, cleanup: () => rm(tempDir, { recursive: true, force: true }) };
};

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/** Synthetic chunk height bins (65x65 u16, row-major z outer) sampled from `fn(x, z)`. */
export const makeBins = (manifest, fn) => {
  const bins = new Map();
  const n = 65;
  const per = manifest.size / manifest.chunkSize;
  const span = manifest.heightMax - manifest.heightMin;
  for (let cx = 0; cx < per; cx++) {
    for (let cz = 0; cz < per; cz++) {
      const bin = new Uint16Array(n * n);
      const ox = -manifest.size / 2 + cx * manifest.chunkSize;
      const oz = -manifest.size / 2 + cz * manifest.chunkSize;
      for (let z = 0; z < n; z++) {
        for (let x = 0; x < n; x++) {
          const wx = ox + (x / (n - 1)) * manifest.chunkSize;
          const wz = oz + (z / (n - 1)) * manifest.chunkSize;
          const u = ((fn(wx, wz) - manifest.heightMin) / span) * 65535;
          bin[z * n + x] = Math.max(0, Math.min(65535, Math.round(u)));
        }
      }
      bins.set(`${cx}_${cz}`, bin);
    }
  }
  return bins;
};

export { STRUCTURE_BOUNDS, THORNHOLD, SELLSWORDS_POIS, chunkList, flatBins, siegeManifest };
export { HOOKS, MODEL_BOUNDS };

const normalizeId = (id) =>
  String(id)
    .replace(/-/g, '_')
    .replace(/^goblin_raider$/, 'goblin');

/** Template matching assets.js: a THREE.Group scene, no clips, hooks via the real readHooks. */
const makeTemplate = ({ THREE, readHooks }, kind, rawId) => {
  const id = normalizeId(rawId);
  const scene = new THREE.Group();
  scene.name = id;
  const b = MODEL_BOUNDS[id] || { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] };
  const size = b.max.map((v, i) => Math.max(0.01, v - b.min[i]));
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(...size),
    new THREE.MeshStandardMaterial({ color: 0x7a5a3a }),
  );
  mesh.name = `${id}_LOD0`;
  mesh.position.set(...b.min.map((v, i) => v + size[i] / 2));
  scene.add(mesh);
  const rawHooks = kind === 'models' ? HOOKS[id] : undefined;
  const gltf = {
    scene,
    animations: [],
    parser: { json: { extras: rawHooks ? { ashfox: { hooks: rawHooks } } : {} } },
    userData: {},
  };
  return {
    scene,
    animations: [],
    hooks: readHooks(gltf),
    bounds: new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max)),
  };
};

export const createFakeAssets = (deps) => {
  const cache = new Map();
  const template = (kind, id) => {
    const key = `${kind}:${id}`;
    if (!cache.has(key)) cache.set(key, makeTemplate(deps, kind, id));
    return cache.get(key);
  };
  return {
    load: async () => {},
    has: () => true,
    template,
    soundHrefs: {},
    dispose: () => cache.clear(),
  };
};

/** Null HUD (the platform's own when available) that records every call by method name. */
export const recordingHud = (P) => {
  const base = typeof P.createNullHud === 'function' ? P.createNullHud() : {};
  const calls = {};
  const hud = { calls };
  const names = new Set([
    ...Object.keys(base),
    'update',
    'toast',
    'hitMarker',
    'damageFlash',
    'showMenu',
    'kill',
    'onAction',
    'dispose',
  ]);
  for (const name of names) {
    const fn = base[name];
    if (fn !== null && typeof fn !== 'function' && fn !== undefined) {
      hud[name] = fn;
      continue;
    }
    hud[name] = (...args) => {
      (calls[name] ||= []).push(args);
      return name === 'onAction' ? () => {} : fn?.(...args);
    };
  }
  return hud;
};

/**
 * Boots a game definition headless on the flat thornhold manifest: real Rapier physics and
 * level colliders, fake assets, null graphics/audio, `createScriptedInput(frames)`, a real
 * follow camera (no renderer) and a recording null HUD. The game is started, not advanced.
 */
export const bootGame = async (P, RAPIER, { id = 'thornhold_siege', seed, frames = [] } = {}) => {
  const def = P.getGameDef(id);
  assert.ok(def && typeof def.setup === 'function', `${id} game is registered`);
  const manifest = siegeManifest();
  const bins = flatBins(manifest);
  const sampleHeight = P.createHeightSampler(manifest, bins);
  const physics = P.createPhysics(RAPIER);
  P.buildTerrainColliders(physics, manifest, bins);
  P.buildStructureColliders(physics, manifest, STRUCTURE_BOUNDS);
  physics.updateQueries();
  const assets = createFakeAssets({ THREE: P.THREE, readHooks: P.readHooks });
  await assets.load();
  const graphics = P.createNullGraphics();
  const audio = P.createNullAudio();
  const game = P.createGame({ physics, graphics, audio, seed: seed ?? def.seed ?? 1 });
  const input = P.createScriptedInput(frames);
  const follow = P.createFollowCamera({ physics, sampleHeight });
  const hud = recordingHud(P);
  const ctx = {
    physics,
    assets,
    graphics,
    audio,
    anchors: P.createWorldAnchors(manifest),
    sampleHeight,
    rng: game.rng,
    lang: 'en',
    input,
    follow,
    hud,
    strings: def.strings?.en ?? {},
    camera: follow.camera,
  };
  await def.setup(game, ctx);
  game.start();
  input.lock();
  const frame = (frameDt = 1 / 60) => {
    input.poll(frameDt);
    const steps = game.advance(frameDt);
    follow.update(frameDt, input);
    input.consumeLook();
    if (steps > 0 || game.lifecycle.state !== 'running') input.consumeEdges();
    return steps;
  };
  const dispose = () => {
    if (game.lifecycle.state !== 'disposed') game.dispose();
    assets.dispose();
  };
  return { def, game, physics, input, follow, hud, ctx, frame, dispose, sampleHeight };
};

/** Rounded copy of a stats-like object (numbers to 1e-4) for deterministic comparisons. */
export const roundDeep = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : String(v);
  if (Array.isArray(v)) return v.map(roundDeep);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).map((k) => [k, roundDeep(v[k])]));
  }
  return v;
};

export const isFinitePos = (p) => Boolean(p) && finite(p.x) && finite(p.y) && finite(p.z);
