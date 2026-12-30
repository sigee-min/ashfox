import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { generateRuntimeSdk } from '../../../engine-core/src';
import { contextRestore } from '../../../engine-core/tests/support/contextrestore';
import * as browser from '../../../engine-core/tests/support/chromeHarness';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
import { registerTest } from '../../../engine-core/tests/support/pending';

// The same delivered files and trace run in Node and a browser Worker without a renderer.
const simulation = regionalFixture().then(async (fixture) => {
  const sdk = generateRuntimeSdk('three');
  const entry = sdk.find((f) => f.fileName === 'ashfox-simulation.mjs')!.content;
  const test = buildSync({
    stdin: {
      loader: 'ts',
      resolveDir: process.cwd(),
      contents: `
 ${REGIONAL_PAGE}
 export async function replay(url,fixture){
   const s=await import(url), {files,fetchFn}=await regionalPage(fixture);
   const bytes=files.get('ashfox-voxel.wasm'), module=new WebAssembly.Module(bytes);
   const cold=new s.SpatialWorld({world:'w',generation:1,revision:0,baseDigest:''},1,64);
   const q={origin:[1,1,1],probe:{kind:'point'},path:{kind:'overlap'},limit:1};
   try{cold.query(q);throw Error('cold read')}catch(e){if(!String(e).includes('installSimulationModule'))throw e}
   s.installSimulationModule(module);
   if(cold.query(q).status!=='unknown')throw Error('missing terrain');
   const model=[...files].find(([key])=>key.includes('_exterior/')&&key.endsWith('.glb'))[1];
   const pose=s.readPoseRig(model).sample([]).world;
   let reads=0, pause;
   const open=(options={})=>s.openVoxelWorld('current.json','w',module,{...options,fetchFn:async(...args)=>{
     reads++;await pause?.();return fetchFn(...args);
   }});
   let a=await open();
   const left=a.pinSet(),right=a.pinSet();
   const west=[-2,-2],east=[1,1],both=[west,east];
   for(const [user,ids,count,expected='ready'] of [
     [left,[west],4],[right,both,8],[left,[east,west,west],8],[right,[],8],
     [left,[[9,9]],8,'unavailable'],[left,[east],4],[left,both,8],
   ]){
     const prior=reads, size=a.spatial.resident;
     if(await user.keep_loaded(ids)!==expected||a.spatial.resident!==count||size===count&&reads!==prior)
       throw Error('regional union '+user.status+' '+a.spatial.resident);
   }
   const snapshot=a.runtime.pin();
   for(const x of [-94,94]){
     const start={tile:0,x,y:14,z:x}, edit={cell:[x,14,x],blockId:a.operations.blockId('terrain.GrassTopSurface'),facing:0,state:0};
     if(!a.runtime.route(start,{...start,x:x+1})||!('revision' in a.operations.submit(a.spatial.revision,[edit]))||
       a.operations.pick([x+.5,14.5,x-1.5],[0,0,3])?.blockId!==edit.blockId)throw Error('distant simulation '+x);
   }
   await left.release();
   if(a.spatial.resident||snapshot.sample({tile:0,x:94,y:14,z:94})!==0)throw Error('snapshot lifetime');
   snapshot.release();
   let resume,started;
   const began=new Promise(resolve=>started=resolve),gate=new Promise(resolve=>resume=resolve);
   pause=()=>{started();return gate};
   const late=right.keep_loaded([east]);
   await began;
   const retired=right.release();
   pause=undefined;resume();
   if(await late!=='unavailable'||await retired!=='ready'||a.spatial.resident)throw Error('late load');
   const capped=await open({residentBytes:a.runtime.memoryBytes}), one=capped.pinSet();
   if(await one.keep_loaded([east])!=='ready'||await one.keep_loaded(both)!=='over-budget'||
     capped.spatial.resident!==4||capped.runtime.sample({tile:0,x:94,y:14,z:94})!==0)throw Error('lost accepted pin');
   capped.dispose();
   const limited=await open({concurrency:0});
   if(await limited.pinSet().keep_loaded(both)!=='over-budget'||limited.spatial.resident)throw Error('saturation');
   limited.dispose();
   a.dispose();a=await open();const b=await open();
   await b.pinSet().keep_loaded([[0,0]]);
   await a.pinSet().keep_loaded([[0,0]]);
   const {runtime:r,operations:o,spatial}=a;
   const at={tile:0,x:2,y:14,z:2}, cell=[2,14,2], origin=[2.5,14.5,.5], travel=[0,0,3];
   const pin=r.pin(), old=spatial.revision, first=r.abi.memory.buffer;
   const ports=[new MessageChannel(),new MessageChannel()];
   for(const {port2} of ports)s.serveSimulation(port2);
   const dispatch=ports[0].port2.postMessage.bind(ports[0].port2);
   ports[0].port2.postMessage=(...args)=>setTimeout(()=>dispatch(...args),10);
   const pool=n=>new s.SimulationWorkers(ports.slice(0,n).map(p=>p.port1),new s.SimulationBudget(n));
   const batch={kind:'ray',min:new Float64Array([...origin,-94,-3,2]),mask:new Uint32Array([1,1]),
     displacement:new Float64Array([...travel,...travel])};
   const before=r.pinQueries(), parallel=pool(2), expected=await parallel.run(before,batch);
   const reader=spatial.pin(), frozen=reader.workers(), probe={...q,origin,path:{kind:'cast',direction:[0,0,1],travel:3}};
   const initial=reader.query(probe).status, pending=parallel.run(before,batch);
   before.release();
   r.abi.memory.grow(1);
   const edit={cell,blockId:o.blockId('terrain.GrassTopSurface'),facing:0,state:0};
   const change=o.submit(old,[edit]), cut=o.save();
   const held=pin.sample(at), after=r.pinQueries(), equal=(a,b)=>a.length===b.length&&a.every((x,i)=>x===b[i]);
   if(!equal(await pending,expected)||batch.min[0]!==origin[0])throw Error('mixed revision');
   const contacts=await parallel.run(frozen,{kind:'contacts',origins:new Float64Array(origin),directions:new Float64Array([0,0,1]),
     travel:new Float64Array([3]),shapes:new Float64Array(3),radii:new Float64Array(1),limit:1});
   if(reader.query(probe).status!==initial||initial!=='miss'||contacts[0]!==0||spatial.query(probe).status!=='hit')throw Error('mixed spatial revision');
   reader.release();frozen.release();
   const current=await parallel.run(after,batch);
   const stop=new AbortController(), cancelled=parallel.run(after,batch,stop.signal);
   stop.abort();
   if(await cancelled.then(()=>true,()=>false))throw Error('accepted cancellation');
   if(await parallel.run(before,batch).then(()=>true,()=>false))throw Error('released revision');
   if(!equal(await pool(1).run(after,batch),current)||current[0]!==r.trace(origin,undefined,travel,1)
      ||current[0]===expected[0]||current[9]!==-8)throw Error('parallel ray mismatch');
   after.release();
   for(const {port1,port2} of ports){port1.close();port2.close()}
   pin.release();
   const rejected=fn=>{try{fn();return false}catch{return true}};
   const results=[spatial instanceof s.SpatialWorld,spatial.resident===9,r instanceof s.VoxelRuntime,
     pose.length>0,first.byteLength===0,held===0,rejected(()=>pin.sample(at)),
     'revision' in change,o.submit(old,[edit]).failure==='stale',r.sample({...at,x:-94,y:-3})===undefined,
     o.pick(origin,travel)?.blockId===edit.blockId,r.trace(origin,[2.6,14.6,.6],travel,1)>0,
     b.runtime.sample(at)===0,b.operations.submit(b.spatial.revision,cut.slice(1)).failure==='invalid',
     'revision' in b.operations.submit(b.spatial.revision,cut),b.operations.pick(origin,travel)?.blockId===edit.blockId];
   const last=r.abi.memory.buffer;
   a.dispose();b.dispose();
   if(!results.every(Boolean)||last.byteLength||!rejected(()=>r.sample(at)))throw Error('simulation: '+results);
   return [[...cut],[...pose]];
 }
 `,
    },
    write: false,
    bundle: true,
    format: 'esm',
  }).outputFiles[0]!.text;
  const url = (source: string) =>
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const inputs = [url(test), url(entry), fixture] as const;
  const node = await (await import(inputs[0])).replay(inputs[1], fixture);
  const worker = await browser.getSharedChrome().withPage((page) =>
    page.evaluate(`
      (async inputs=>{
        const blob=text=>URL.createObjectURL(new Blob([text],{type:'text/javascript'}));
        const worker=new Worker(blob('self.onmessage=({data:[test,...args]})=>import(test).then(m=>m.replay(...args)).then(v=>postMessage(v),e=>postMessage(String(e)))'));
        const page=await (await import(inputs[0])).replay(...inputs.slice(1));
        try{return [page,await new Promise((resolve,reject)=>{
          worker.onmessage=e=>resolve(e.data);worker.onerror=e=>reject(Error(e.message));worker.postMessage(inputs);
        })]} finally {worker.terminate()}
      })(${JSON.stringify(inputs)})
    `),
  );
  assert.deepEqual(worker, [node, node]);
});

/** A night world whose atmosphere is switched off while the context is away. */
registerTest(
  simulation
    .then(() => contextRestore({ id: 'disabled_lit', night: true, detach: true, compare: false }))
    .then(async () =>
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
      let refuse = false, refused = 0, hold;
      const fetchFn = async (...args) => {
        const brick = String(args[0]).includes('/bricks/');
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
        const Instance = WebAssembly.Instance, report = globalThis.reportError, reports = [];
        let fault, attempts = 0, primary = 0;
        WebAssembly.Instance = class extends Instance {
          get exports() {
            const api = super.exports;
            return !api.project ? api : {...api, room_view(...args) { primary++; return api.room_view(...args); }, project(full) {
              attempts++;
              if (fault instanceof VoxelPageError) throw fault;
              return api.project(full);
            }};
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
        ok(w.render(cam), 'restored GL');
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
        globalThis.reportError = e => reports.push(e);
        const upload = gl.texSubImage2D.bind(gl), broken = Error('transfer interrupted');
        const limit = new VoxelPageError('brick [3,0,3] during meshing needs 7 records, 6 available', true);
        const pressure = new VoxelPageError('transaction pages exhausted', false);
        let commits = 0, published = w.revision.revision;
        const off = w.onRevision(() => commits++);
        const geometry = () => w.root.getObjectsByProperty('isMesh', true).filter(m => m.material.name === 'voxel_ground').map(m => m.geometry.id).join();
        for (const [error, recover, work] of [[broken,false,2],[null,true,1],[pressure,true,2],[pressure,false,2],[limit,false,1]]) {
          const x = 49 + commits, y = Math.ceil(w.heightAt(x,60)), blockId = w.blockId('terrain.GrassTopSurface');
          const before = geometry(), next = w.revision.revision + 1, count = commits;
          attempts = reports.length = 0;
          fault = error;
          if (error === broken) gl.texSubImage2D = () => { throw broken; };
          eq(w.applyEdits(w.revision, [{cell:[x,y,60],blockId,facing:0,state:0}]).revision?.revision, next, 'accepted once');
          if (error) eq(w.stats().readyForView, false, 'incomplete projection');
          eq(w.pickBlock([x+.5,y+2,60.5],[0,-3,0])?.blockId, blockId, 'committed query');
          await Promise.resolve();
          if (error) {
            eq(geometry(), before, 'held draw');
            eq(w.stats().voxelProjectionError?.cause, error, 'original refusal');
            ok(reports[0].message.includes('generation '+w.revision.generation+', committed '+next+', published '+published) && reports[0].message.includes(error.message), 'projection context');
          }
          if (recover) fault = null;
          w.update(.016, cam);
          gl.texSubImage2D = upload;
          w.update(.016, cam);
          await Promise.resolve();
          const view = await w.streamAround(cam);
          eq(view.readyForView, recover, 'still projection');
          eq(view.failed, ready.failed, 'no tile failure');
          eq(view.voxelProjectionError, w.stats().voxelProjectionError, 'same diagnostic');
          eq(attempts, work, 'bounded refresh');
          eq(commits, count+1, 'single cue delivery');
          eq(reports.length, recover ? work - 1 : work, 'one report per transition '+reports);
          eq(w.stats().readyForView, recover, 'published projection');
          eq(!!w.stats().voxelProjectionError, !recover, 'outstanding refusal');
          eq(geometry() !== before, recover, 'complete publication');
          if (recover) published = next;
        }
        w.render(cam); off(); globalThis.reportError = report;
        w.dispose();
        eq(w.stats().voxelProjectionError, undefined, 'released refusal');
      } finally { rt.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
    }
  `,
        await regionalFixture(),
      ),
    ),
);
