import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const siteDist = path.join(repoRoot, 'apps/site/dist');
require('../tests/tsRegister.js');
const THREE = require('three');
const { createPlaybackController } = require('../../packages/render-core/src/viewer/playback.ts');
const {
  getSharedChrome,
  closeSharedChrome,
} = require('../../packages/engine-core/tests/support/chromeHarness.ts');
const { serveStaticFile } = require('../shared/staticServer.js');

const makeAnimatedGlb = (clips) => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const t = new Float32Array([0, 0.4]);
  const v = new Float32Array([0, 0, 0, 0, 1, 0]);
  const bin = Buffer.concat([
    Buffer.from(pos.buffer),
    Buffer.from(t.buffer),
    Buffer.from(v.buffer),
  ]);
  const json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: t.byteLength },
        {
          buffer: 0,
          byteOffset: pos.byteLength + t.byteLength,
          byteLength: v.byteLength,
        },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        {
          bufferView: 1,
          componentType: 5126,
          count: 2,
          type: 'SCALAR',
          min: [0],
          max: [0.4],
        },
        {
          bufferView: 2,
          componentType: 5126,
          count: 2,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [0, 1, 0],
        },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0, translation: [0, 0, 0] }],
      scenes: [{ nodes: [0] }],
      scene: 0,
      animations: clips.map(({ name, ashfoxLoop }) => ({
        name,
        extras: { ashfoxLoop },
        samplers: [{ input: 1, interpolation: 'LINEAR', output: 2 }],
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
      })),
    }),
  );
  const jPad = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const bPad = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
  const out = Buffer.alloc(28 + jPad.length + bPad.length);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jPad.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jPad.copy(out, 20);
  out.writeUInt32LE(bPad.length, 20 + jPad.length);
  out.writeUInt32LE(0x004e4942, 24 + jPad.length);
  bPad.copy(out, 28 + jPad.length);
  return out;
};

// 1. Pure data: playback controller reduced-motion state machine unit checks.
{
  const mkQuery = (m) => {
    const ls = new Set();
    return {
      matches: m,
      addEventListener: (_t, fn) => ls.add(fn),
      removeEventListener: (_t, fn) => ls.delete(fn),
      set(next) {
        this.matches = next;
        ls.forEach((fn) => fn({ matches: next }));
      },
    };
  };
  const mkClip = (name, dur, loop) =>
    Object.assign(
      new THREE.AnimationClip(name, dur, [
        new THREE.VectorKeyframeTrack('rig.position', [0, dur], [0, 0, 0, 0, 1, 0]),
      ]),
      { userData: { ashfoxLoop: loop } },
    );
  const mkRig = () => {
    const r = new THREE.Group();
    r.add(Object.assign(new THREE.Group(), { name: 'rig' }));
    return r;
  };
  const modelClips = [mkClip('idle', 1, 'loop'), mkClip('fish', 1, 'loop')];
  const vfxClips = [mkClip('spore_bloom', 0.4, 'hold_on_last_frame')];

  const q1 = mkQuery(true);
  const m1 = createPlaybackController(q1);
  m1.attach(mkRig(), modelClips, 'fish');
  assert.deepEqual([m1.getState().activeClip, m1.getState().playing], ['fish', false]);
  m1.update(0.3);
  assert.equal(m1.getState().time, 0);
  const v1 = createPlaybackController(q1);
  v1.attach(mkRig(), vfxClips, 'spore_bloom');
  v1.replay({ auto: true });
  assert.equal(v1.getState().playing, false);
  q1.set(false);
  m1.syncReducedMotion();
  v1.syncReducedMotion();
  assert.equal(m1.getState().playing, true);
  assert.equal(v1.getState().playing, true);
  m1.update(0.25);
  assert.ok(m1.getState().time > 0.2);
  m1.dispose();
  v1.dispose();

  const q2 = mkQuery(false);
  const m2 = createPlaybackController(q2);
  m2.attach(mkRig(), modelClips, 'fish');
  const r2 = mkRig();
  const v2 = createPlaybackController(q2);
  v2.attach(r2, vfxClips, 'spore_bloom');
  v2.update(0.5);
  assert.equal(v2.getState().playing, false);
  v2.replay({ auto: true });
  assert.equal(v2.getState().playing, true);
  v2.update(0.1);
  const midT = v2.getState().time;
  q2.set(true);
  m2.syncReducedMotion();
  v2.syncReducedMotion();
  assert.equal(m2.getState().playing, false);
  assert.equal(v2.getState().playing, false);
  q2.set(false);
  v2.syncReducedMotion();
  assert.equal(v2.getState().playing, true);
  assert.equal(v2.getState().time, midT);
  v2.update(0.5);
  const done = v2.getState();
  for (const red of [true, false]) {
    q2.set(red);
    v2.syncReducedMotion();
    v2.update(0.1);
    assert.deepEqual(v2.getState(), done);
    assert.ok(Math.abs(r2.children[0].position.y - 1) < 1e-6);
  }
  v2.replay();
  assert.equal(v2.getState().playing, true);
  assert.equal(r2.children[0].position.y, 0);
  m2.setPlaying(true);
  q2.set(false);
  m2.syncReducedMotion();
  q2.set(true);
  m2.syncReducedMotion();
  assert.equal(m2.getState().playing, true);
  m2.setPlaying(false);
  q2.set(false);
  m2.syncReducedMotion();
  assert.equal(m2.getState().playing, false);
  m2.dispose();
  v2.dispose();
}

// 2. Real Chrome built landing page with live CDP Emulation.setEmulatedMedia prefers-reduced-motion toggles.
const modelGlb = makeAnimatedGlb([
  { name: 'idle', ashfoxLoop: 'loop' },
  { name: 'fish', ashfoxLoop: 'loop' },
]);
const vfxGlb = makeAnimatedGlb([
  { name: 'spore_bloom', ashfoxLoop: 'hold_on_last_frame' },
  { name: 'fish', ashfoxLoop: 'loop' },
]);
const server = createServer((req, res) => {
  const p = new URL(req.url, 'http://127.0.0.1').pathname;
  if (p === '/test-motion/model.glb')
    return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(modelGlb);
  if (p === '/test-motion/vfx.glb')
    return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(vfxGlb);
  serveStaticFile(req, res, { rootDir: siteDist, pathname: p });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const setReduced = async (page, reduce) => {
  await page.cdp('Emulation.setEmulatedMedia', {
    features: [
      {
        name: 'prefers-reduced-motion',
        value: reduce ? 'reduce' : 'no-preference',
      },
    ],
  });
  await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
};
try {
  const chrome = getSharedChrome();
  const mountBoth = `(async () => {
    const { viewer } = await window.ashfoxWhenViewer();
    const hosts = [...document.querySelectorAll('[data-scene] [data-stage-model]')];
    window.__m = await viewer.mountScene(hosts[0], '/test-motion/model.glb', { domain: 'model', autoRotate: true, previewClip: 'fish' });
    window.__v = await viewer.mountScene(hosts[3], '/test-motion/vfx.glb', { domain: 'vfx', autoRotate: true, previewClip: 'spore_bloom' });
    return { m: window.__m.getState(), v: window.__v.getState() };
  })()`;

  await chrome.withPage(async (page) => {
    await setReduced(page, true);
    await page.navigate(`${baseUrl}/?fastLayout=1`);
    const s0 = await page.evaluate(mountBoth);
    assert.deepEqual([s0.m.activeClip, s0.m.playing, s0.m.autoRotate], ['fish', false, false]);
    assert.deepEqual(
      [s0.v.activeClip, s0.v.playing, s0.v.autoRotate],
      ['spore_bloom', false, false],
    );
    await setReduced(page, false);
    const s1 = await page.evaluate(
      '(() => { const o = { m: window.__m.getState(), v: window.__v.getState() }; window.__m.dispose(); window.__v.dispose(); return o; })()',
    );
    assert.deepEqual(
      [s1.m.playing, s1.m.autoRotate, s1.v.playing, s1.v.autoRotate],
      [true, true, true, true],
    );
  });

  await chrome.withPage(async (page) => {
    await setReduced(page, false);
    await page.navigate(`${baseUrl}/?fastLayout=1`);
    const s0 = await page.evaluate(mountBoth);
    assert.deepEqual([s0.m.playing, s0.v.playing], [true, true]);
    await setReduced(page, true);
    const s1 = await page.evaluate(
      '(() => { const o = { m: window.__m.getState(), v: window.__v.getState() }; window.__m.setPlaying(true); return o; })()',
    );
    assert.deepEqual([s1.m.playing, s1.v.playing], [false, false]);
    await setReduced(page, false);
    await setReduced(page, true);
    const survived = await page.evaluate(
      '(() => { const p = window.__m.getState().playing; window.__m.dispose(); window.__v.dispose(); return p; })()',
    );
    assert.equal(survived, true, 'explicit setPlaying(true) survives media toggles');
  });
  console.log('landing reduced-motion unit & real Chrome Emulation media-toggle tests passed');
} finally {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await closeSharedChrome();
}
