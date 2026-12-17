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
const { readWorldManifest } = require('../../packages/library/sdk/spec/worldManifest.ts');
const { WORLD_WIRE_FIXTURE } = require('../../packages/engine-core/tests/project/worldwirefix.ts');

// 1. Pure data: playback controller selects clips[0] by default and honors ashfoxPreviewClip.
{
  const root = new THREE.Group();
  const clips = [
    new THREE.AnimationClip('idle', 1, []),
    new THREE.AnimationClip('wing_display', 1, []),
  ];
  const ctrl = createPlaybackController({ matches: false });
  ctrl.attach(root, clips);
  assert.equal(ctrl.getState().activeClip, 'idle', 'default clip is clips[0], not wing_display');
  root.userData.ashfoxPreviewClip = 'wing_display';
  ctrl.attach(root, clips);
  assert.equal(ctrl.getState().activeClip, 'wing_display', 'ashfoxPreviewClip honored');
  ctrl.dispose();
}

// 2. Real Chrome built Studio page: keyboard shortcut ownership, orbit drag, fly mode, hidden & standalone focus.
const bin = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
const j = Buffer.from(
  JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  }),
);
const jPad = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
const glb = Buffer.alloc(28 + jPad.length + bin.length);
Buffer.from('glTF', 'ascii').copy(glb, 0);
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(glb.length, 8);
glb.writeUInt32LE(jPad.length, 12);
glb.writeUInt32LE(0x4e4f534a, 16);
jPad.copy(glb, 20);
glb.writeUInt32LE(bin.length, 20 + jPad.length);
glb.writeUInt32LE(0x004e4942, 24 + jPad.length);
bin.copy(glb, 28 + jPad.length);

const heightBin = new Uint8Array(WORLD_WIRE_FIXTURE.heightBin.samplesPerAxis ** 2 * 2);
const worldJson = JSON.stringify(
  readWorldManifest({
    ...WORLD_WIRE_FIXTURE,
    id: 'test',
    size: 64,
    chunkSize: 64,
    chunksPerAxis: 1,
    chunks: [{ cx: 0, cz: 0 }],
  }),
);
const server = createServer((req, res) => {
  const p = new URL(req.url, 'http://127.0.0.1').pathname;
  if (p.endsWith('/test.world.json'))
    return res.writeHead(200, { 'content-type': 'application/json' }).end(worldJson);
  if (p.endsWith('.height.bin'))
    return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(heightBin);
  if (p.startsWith('/test-world/') && p.endsWith('.glb'))
    return res.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(glb);
  serveStaticFile(req, res, { rootDir: siteDist, pathname: p });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
try {
  const chrome = getSharedChrome();
  await chrome.withPage(async (page) => {
    await page.navigate(`http://127.0.0.1:${server.address().port}/assets/?domain=sprite`);
    const res = await page.evaluate(`(async () => {
      const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
      const ok = (c, m) => { if (!c) throw new Error(m); };
      const { status, viewer } = await window.ashfoxWhenViewer();
      eq(status, 'ready', 'viewer ready');
      const stage = document.querySelector('[data-studio-stage]');
      const stage3d = document.querySelector('[data-stage-3d]');
      const host = document.querySelector('[data-inspector-3d]');
      stage.hidden = stage3d.hidden = host.hidden = false;
      host.style.cssText = 'width:160px;height:160px;';
      let snaps = 0;
      const ctrl = await viewer.mount(host, '/test-world/test.world.json', { domain: 'world', cameraMode: 'orbit', onState: () => { snaps += 1; } });
      ok(ctrl && ctrl.getState().ready, 'world mounted');
      const sendKey = (target, key, code, extra = {}) => {
        const down = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...extra });
        target.dispatchEvent(down);
        target.dispatchEvent(new KeyboardEvent('keyup', { key, code, bubbles: true, cancelable: true, ...extra }));
        return down.defaultPrevented;
      };
      const box = document.createElement('div');
      const [pre, btn, inp] = ['pre', 'button', 'input'].map((t) => document.createElement(t));
      box.append(pre, btn, inp); stage.append(box);
      for (const [k, c] of [['ArrowLeft','ArrowLeft'],['ArrowRight','ArrowRight'],[' ','Space'],['PageDown','PageDown'],['Home','Home']]) eq(sendKey(pre, k, c), false, 'pre ' + c);
      eq(sendKey(btn, ' ', 'Space'), false, 'button Space');
      eq(sendKey(inp, 'r', 'KeyR'), false, 'input r');
      eq(sendKey(stage, 'r', 'KeyR', { ctrlKey: true }), false, 'ctrl+r');

      const before = snaps;
      eq(sendKey(stage, 'r', 'KeyR'), true, 'orbit owns r');
      ok(snaps > before, 'r reset snapshot');
      host.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 40, clientY: 40, bubbles: true }));
      document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 40, bubbles: true }));
      ctrl.stop();
      document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, pointerType: 'mouse', bubbles: true }));
      eq(sendKey(stage, 'r', 'KeyR'), false, 'stopped ignores r');
      eq(sendKey(stage, ' ', 'Space'), false, 'stopped ignores Space');

      ok(await ctrl.load('/test-world/test.world.json', { domain: 'world', cameraMode: 'fly' }), 'reopen fly');
      eq(ctrl.getState().cameraMode, 'fly', 'fly mode');
      eq(sendKey(pre, ' ', 'Space'), false, 'fly respects pre');
      eq(sendKey(stage, ' ', 'Space'), true, 'fly owns Space');
      eq(sendKey(stage, 'ArrowUp', 'ArrowUp'), true, 'fly owns ArrowUp');
      eq(sendKey(stage, 'r', 'KeyR'), true, 'fly owns r');
      stage.hidden = true;
      eq(sendKey(document.body, 'r', 'KeyR'), false, 'hidden ignores r');
      stage.hidden = false;
      document.dispatchEvent(new Event('pointerlockerror'));
      eq(ctrl.getState().pointerLocked, false, 'pointerlockerror');
      ctrl.dispose();

      const solo = document.createElement('div');
      solo.style.cssText = 'width:160px;height:160px;';
      const child = document.createElement('div');
      solo.append(child); document.body.append(solo);
      const sCtrl = await viewer.mount(solo, '/test-world/test.world.json', { domain: 'world', cameraMode: 'orbit' });
      eq(sendKey(document.body, 'r', 'KeyR'), false, 'unfocused solo ignores r');
      eq(sendKey(child, 'r', 'KeyR'), true, 'focused solo owns r');
      sCtrl.dispose(); solo.remove(); box.remove();
      return { ok: true };
    })()`);
    assert.equal(res.ok, true);
  });
} finally {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await closeSharedChrome();
}
console.log('landing playback default clip & real Chrome keyboard/orbit/fly lifecycle passed');
