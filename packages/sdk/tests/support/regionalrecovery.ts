import * as browser from '../../../engine-core/tests/support/chromeHarness';
import { regionalFixture, REGIONAL_PAGE } from './regionalworld';

/** Upload pausing, a lost context during an optional read and failed projections, in one page. */
export const regionalRecovery = async (): Promise<unknown> =>
  browser.runBrowserModule(
    `
    import * as THREE from 'three';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    ${browser.THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    import { RegionalUploads } from './packages/library/sdk/three/core/regionalUploads';
    import { VoxelPageError } from './packages/library/sdk/spec/voxelRecords';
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
      const { fetchFn: read, transcoder } = await regionalPage(fixture);
      const { isBrick } = await publishedHalls(read);
      let refuse = false, refused = 0, hold;
      const fetchFn = async (...args) => {
        const brick = isBrick(...args);
        if (brick && hold) { hold.started.resolve(); await hold.gate.promise; }
        if (brick && refuse) {
          refused++;
          throw new VoxelPageError('missing sky sample', true);
        }
        return read(...args);
      };
      const renderer = new THREE.WebGLRenderer(), gl = renderer.getContext();
      renderer.setSize(64, 64, false);
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
      const rt = createAshfoxRuntime({ scene: new THREE.Scene(), renderer, fetchFn });
      try {
        // Face away from the terrain so entry publishes only the spawn ring.
        cam.position.set(48, 30, 60); cam.lookAt(48, 100, 60); cam.updateMatrixWorld();
        const Instance = WebAssembly.Instance;
        let primary = 0;
        WebAssembly.Instance = class extends Instance {
          get exports() {
            const api = super.exports;
            return !api.room_view ? api : {...api, room_view(...args) { primary++; return api.room_view(...args); }};
          }
        };
        const NativeWorker = Worker, report = globalThis.reportError, reports = [];
        let lostWorker = false;
        globalThis.Worker = class extends NativeWorker {
          postMessage(...args) {
            if (lostWorker) return this.dispatchEvent(new MessageEvent('messageerror'));
            super.postMessage(...args);
          }
        };
        const w = await rt.loadWorld('current.json', { camera: cam, transcoder, quality: 'mobile', enableAtmosphere: false });
        const key = ({ level, x, z }) => [level, x, z].join();
        const seen = new Set(w.shownTiles().map(key));
        ok(seen.size > 0, 'resident');
        for (const x of [-90, 90]) {
          cam.position.set(x, 30, -90); cam.lookAt(0, 10, 0); cam.updateMatrixWorld();
          refuse = true;
          const failed = await w.streamAround(cam), count = refused;
          ok(failed.lastError?.includes('missing sky sample'), 'sky refusal ' + failed.lastError);
          await w.streamAround(cam);
          eq(refused, count, 'same rejected cover');
          refuse = false;
          if (x < 0) {
            const cell = [48, Math.ceil(w.heightAt(48, 60)), 60];
            const blockId = w.blockId('terrain.GrassTopSurface');
            ok(w.applyEdits(w.revision, [{cell, blockId, facing: 0, state: 0}]).revision, 'published edit');
            ok((await w.streamAround(cam)).readyForView, 'retry after publication');
          }
        }
        cam.position.set(48, 30, 60); cam.lookAt(51, 14, 60); cam.updateMatrixWorld();
        const ready = await w.streamAround(cam);
        ok(ready.readyForView, 'ready before visible edits');
        const placement = { key:'other', blocks:[108,1,12], turns:1 };
        const approach = () => rt.loadWorld('current.json', { placement, camera:cam, transcoder, quality:'mobile', enableAtmosphere:false });
        const cancelled = approach();
        rt.releaseWorld(placement.key);
        ok(await cancelled.then(()=>false,()=>true),'cancel incoming');
        lostWorker = true;
        ok(await approach().then(()=>false,()=>true),'worker loss');
        lostWorker = false;
        eq(rt.queryWorld,w,'active survived reversal');
        const peer = await approach(), m=peer.spatial.blockMeters;
        ok(peer.root.visible && w.root.visible && peer.stats().shown && w.stats().shown,'overlap');
        eq(Math.round(peer.local([109*m,m,12*m])[2]/m),1,'inverse grid');
        ok(peer.revision.generation!==w.revision.generation,'independent generations');
        for(const target of [peer,w]){
          ok((await target.streamAround(cam)).readyForView,'front ready');
          ok(rt.selectWorld(target.placementKey),'handover');
          eq(rt.queryWorld,target,'selected frame');
        }
        const left=[];
        peer.onTile(e=>left.push(e));
        const reload=await approach();
        ok(left.length && left.every(e=>e.type==='left' && e.placementKey===placement.key && e.generation===peer.revision.generation),'retired tiles scoped');
        ok(!peer.root.parent && reload.root.parent && w.root.parent,'independent reload');
        rt.releaseWorld(placement.key);
        ok(!reload.root.parent && w.root.visible,'release');
        // One sky serves both placements, also when the query region goes while the other loads.
        const scene = new THREE.Scene(), lit = createAshfoxRuntime({ scene, renderer, fetchFn });
        const load = (key) => lit.loadWorld('current.json', { placement:{ ...placement, key }, camera:cam, transcoder, quality:'mobile' });
        await load('first'); const successor = load('second'); lit.releaseWorld('first');
        eq(await successor, lit.queryWorld, 'successor takes over');
        ok(scene.getObjectByName('ashfoxWorldAtmosphere'), 'sky outlives the query region');
        lit.dispose(); ok(!scene.getObjectByName('ashfoxWorldAtmosphere'), 'last release ends the sky');
        const pick = () => w.pickBlock([48.5,30,60.5],[0,-40,0])?.blockId;
        const block = pick(), revision = w.revision.revision;
        ok(block, 'committed ground');
        const event = (name: string) => new Promise(resolve => renderer.domElement.addEventListener(name, resolve, { once: true }));
        const ext = gl.getExtension('WEBGL_lose_context')!, lost = event('webglcontextlost'), restored = event('webglcontextrestored');
        // Interrupt an optional read so recovery cannot reuse only cached bricks.
        const next = cam.clone(); next.position.set(90,30,-90); next.lookAt(0,10,0); next.updateMatrixWorld();
        const pause = () => ({ started: Promise.withResolvers(), gate: Promise.withResolvers() });
        hold = pause();
        w.prepareView(next); w.update(.016, cam); await hold.started.promise;
        ok(w.stats().readyForView, 'optional prefetch');
        ext.loseContext(); await lost;
        eq(w.stats().readyForView, false, 'lost arena');
        hold.gate.resolve();
        await new Promise(requestAnimationFrame);
        hold = pause();
        const failure = Promise.withResolvers();
        globalThis.reportError = failure.resolve;
        ext.restoreContext(); await restored; await hold.started.promise;
        eq(w.stats().readyForView, false, 'replacement pending');
        renderer.toneMappingExposure = 3;
        ok(w.render(cam), 'restored GL');
        eq(renderer.toneMappingExposure, 3, 'draw returns the exposure');
        eq(primary, 0, 'no retired primary');
        eq(pick(), block, 'committed during loss');
        hold.gate.reject(Error('recovery interrupted')); hold = undefined;
        eq((await failure.promise).message, 'recovery interrupted', 'failed recovery');
        eq(w.stats().readyForView, false, 'failed replacement');
        w.prepareView();
        const stats = await w.streamAround(cam);
        eq(stats.failed, ready.failed, 'no extra tile failure');
        eq(stats.voxelProjectionError, undefined, 'no edit failure');
        eq(w.revision.revision, revision, 'same revision');
        eq(pick(), block, 'committed after recovery');
        w.render(cam); eq(primary, 1, 'replacement primary');
        ok(stats.readyForView, 'restored view ' + JSON.stringify(stats));
        ok(w.shownTiles().some(tile => !seen.has(key(tile))), 'new tile published ' + [...seen]);
        eq(stats.queuedUploads, 0, 'drained');
        ok(stats.uploadAllowanceMs >= 2 && stats.uploadAllowanceMs <= 4, 'bounded allowance');
        eq(gl.getError(), 0, 'restored uploads');
        WebAssembly.Instance = Instance;
        globalThis.Worker = NativeWorker;
        globalThis.reportError = e => reports.push(e);
        const upload = gl.texSubImage2D.bind(gl), broken = Error('transfer interrupted');
        let commits = 0;
        const off = w.onRevision(() => commits++);
        const geometry = () => w.root.getObjectsByProperty('isMesh', true).filter(m => m.material.name === 'voxel_ground').map(m => m.geometry.id).join();
        for (const [fault, edits] of [['upload',1],['',3],['worker',1]]) {
          const before = geometry(), count = commits;
          reports.length = 0;
          lostWorker = fault === 'worker';
          if (fault === 'upload') gl.texSubImage2D = () => { throw broken; };
          for (let i = 0; i < edits; i++) {
            const x = 49 + commits, y = Math.ceil(w.heightAt(x,60)), blockId = w.blockId('terrain.GrassTopSurface');
            const next = w.revision.revision + 1;
            eq(w.applyEdits(w.revision, [{cell:[x,y,60],blockId,facing:0,state:0}]).revision?.revision, next, 'accepted once');
            eq(w.stats().readyForView, false, 'projection pending');
            eq(geometry(), before, 'held draw');
            await Promise.resolve(); // Let the first job leave before the next commit.
            eq(w.pickBlock([x+.5,y+2,60.5],[0,-3,0])?.blockId, blockId, 'committed query');
          }
          const failure = await w.updateStill(cam).then(() => undefined, e => e);
          const view = w.stats();
          eq(failure, view.voxelProjectionError, 'still reports projection failure');
          gl.texSubImage2D = upload;
          eq(view.readyForView, !fault, 'complete projection ' + reports);
          eq(view.failed, ready.failed, 'no tile failure');
          eq(commits, count + edits, 'one notification per edit');
          eq(reports.length, Number(!!fault), 'one report per failure');
          if (fault) ok(view.voxelProjectionError.message.includes(lostWorker ? 'Voxel Worker lost output' : broken.message), 'diagnostic');
          eq(geometry() !== before, !fault, 'complete publication');
        }
        w.render(cam); off(); globalThis.reportError = report;
        w.dispose();
        eq(w.stats().voxelProjectionError, undefined, 'released refusal');
      } finally { rt.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
    }
  `,
    await regionalFixture(),
  );
