import { contextRestore } from '../../../engine-core/tests/support/contextrestore';
import * as browser from '../../../engine-core/tests/support/chromeHarness';
import { regionalFixture, REGIONAL_PAGE } from '../../../engine-core/tests/support/regionalworld';
import { registerTest } from '../../../engine-core/tests/support/pending';

/** A night world whose atmosphere is switched off while the context is away. */
registerTest(
  contextRestore({ id: 'disabled_lit', night: true, detach: true, compare: false }).then(async () =>
    browser.runBrowserModule(
      `
    import * as THREE from 'three';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    ${browser.THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    import { RegionalUploads } from './packages/library/sdk/three/core/regionalUploads';
    export async function run(fixture) {
      const q = new RegionalUploads(), { signal } = new AbortController();
      let clock = 0, calls = 0;
      performance.now = () => clock;
      try {
        for (const early of [false, true]) {
          await q.write(signal, () => { clock += 5; });
          const write = () => q.write(signal, () => { calls++; });
          const pending = early && write();
          q.pause();
          await new Promise(requestAnimationFrame);
          eq(calls, Number(early), 'paused');
          q.resume(); q.resume();
          const result = pending || write();
          eq(q.stats().queuedUploads, 1, 'still over budget');
          await new Promise(requestAnimationFrame);
          eq(calls, Number(early) + 1, 'next frame');
          await result;
        }
        q.pause();
        const abort = new AbortController();
        const writes = [abort.signal, signal].map(s => q.write(s, () => { calls++; }).catch(e => e.name));
        abort.abort(); eq(q.stats().queuedUploads, 1, 'abort');
        q.dispose();
        eq((await Promise.all(writes)).join(), 'AbortError,AbortError', 'cancelled');
        eq(calls, 2, 'only live writes');
      } finally { Reflect.deleteProperty(performance, 'now'); }
      const { fetchFn, transcoder } = await regionalPage(fixture);
      const renderer = new THREE.WebGLRenderer(), gl = renderer.getContext();
      renderer.setSize(64, 64, false);
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
      const rt = createAshfoxRuntime({ scene: new THREE.Scene(), renderer, fetchFn });
      try {
        // Face away from the terrain so entry publishes only the spawn ring.
        cam.position.set(48, 30, 60); cam.lookAt(48, 100, 60); cam.updateMatrixWorld();
        const w = await rt.loadWorld('current.json', { camera: cam, transcoder, quality: 'mobile', enableAtmosphere: false });
        const key = ({ level, x, z }) => [level, x, z].join();
        const seen = new Set(w.shownTiles().map(key));
        ok(seen.size > 0, 'resident');
        const event = (name: string) => new Promise(resolve => renderer.domElement.addEventListener(name, resolve, { once: true }));
        const ext = gl.getExtension('WEBGL_lose_context')!, lost = event('webglcontextlost'), restored = event('webglcontextrestored');
        ext.loseContext(); await lost; await new Promise(requestAnimationFrame);
        ext.restoreContext(); await restored;
        cam.position.set(-90, 30, -90); cam.lookAt(0, 10, 0); cam.updateMatrixWorld();
        const stats = await w.streamAround(cam);
        ok(stats.readyForView, 'restored view ' + JSON.stringify(stats));
        ok(w.shownTiles().some(tile => !seen.has(key(tile))), 'new tile published ' + [...seen]);
        eq(stats.queuedUploads, 0, 'drained');
        ok(stats.uploadAllowanceMs >= 2 && stats.uploadAllowanceMs <= 4, 'bounded allowance');
        eq(gl.getError(), 0, 'restored uploads');
        w.dispose();
      } finally { rt.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
    }
  `,
      await regionalFixture(),
    ),
  ),
);
