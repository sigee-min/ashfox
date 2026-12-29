import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { encodeWav } from '../../../audio-core/src/wav';
import { generateRuntimeSdk } from '../../src';
import { exportGltfResolved } from '../../src/export/targets/gltf/exporter';
import { canonicalTextureBytes } from '../../src/export/bundle';
import { binaryFiles, exportProject } from '../export/fixture';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import {
  getSharedChrome,
  resolveSimulationModule,
  THREE_TEST_PRELUDE,
} from '../support/chromeHarness';
import { gameWireFixture, type RuntimeManifestFixture } from '../../../sdk/tests/support/gamewire';
import { registerTest } from '../support/pending';

import { REPO_ROOT } from './harness';

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    {
      id: 'vfx.flash',
      kind: 'vfx',
      model: 'models/lantern.glb',
      loop: 'once',
      durationSeconds: 1,
    },
    { id: 'prop.lantern', kind: 'model', model: 'models/lantern.glb' },
    {
      id: 'sfx.ping',
      kind: 'sound',
      codec: 'wav',
      variants: [
        {
          id: 'a',
          file: 'audio/ping.wav',
          durationSeconds: 0.2,
          sampleRate: 48000,
          channels: 1,
          frames: 9600,
          playback: { kind: 'oneshot' },
          stream: false,
        },
      ],
    },
  ],
};

const compileLanternGlb = async (): Promise<Uint8Array> => {
  const src = VALID_ASSET_SOURCE.replace(
    'skeleton = Wolf;',
    `motion cue : CreatureRig { purpose = action;
    duration = 1s; fps = 30; loop = loop; rest_relative = true;
    cue 0.05s sound "sfx.ping";
    track root.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 1s = (0deg, 90deg, 0deg) linear; }
  }
  skeleton = Wolf;
  motions = [cue = cue];`,
  );
  const project = exportProject(src, 'hotreload-lantern');
  const textures = new Map(
    Object.values(project.document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(project.document, t), contentType: t.source.contentType },
    ]),
  );
  const bundle = await exportGltfResolved(
    project.document,
    { target: 'glb', modelPath: 'lantern' },
    project.build,
    { resolveBlob: async (blob) => textures.get(blob.key) ?? null },
  );
  return Buffer.from(binaryFiles(bundle).find((f) => f.path.endsWith('.glb'))!.data);
};

const makePingWav = (): Buffer => {
  const pcm = new Float64Array(9600);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  return Buffer.from(encodeWav(pcm, 48000, 1));
};

const buildClientBundle = (sdkSource: string): string =>
  buildSync({
    stdin: {
      loader: 'ts',
      resolveDir: REPO_ROOT,
      contents: `
        import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
        import { MeshoptDecoder } from 'meshoptimizer';
        ${sdkSource}
        ${THREE_TEST_PRELUDE}
        const dryWorld = { bindDynamicEntity: () => () => {}, queryWetExposureAt: () => 1 };
        const waitFor = async (fn: () => boolean, label: string) => {
          for (let i = 0; i < 150; i += 1) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); }
          throw new Error('Timed out waiting for ' + label);
        };
        const ctrl = (cmd: string, body?: unknown) =>
          fetch('/__ctrl/' + cmd, { method: 'POST', body: body === undefined ? '' : JSON.stringify(body) }).then((r) => r.json());
        const renderPixels = (renderer: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.Camera) => {
          renderer.render(scene, cam);
          const px = new Uint8Array(32 * 32 * 4);
          renderer.getContext().readPixels(0, 0, 32, 32, renderer.getContext().RGBA, renderer.getContext().UNSIGNED_BYTE, px);
          return px;
        };
        (globalThis as Record<string, unknown>).__runHotReload = async () => {
          await MeshoptDecoder.ready;
          const origin = location.origin;
          const manifestUrl = origin + '/dist/game/manifest.json';
          const manifest = await (await fetch(manifestUrl)).json();
          const makeLoader = () => new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
          const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
          renderer.setSize(32, 32, false);
          const gl = renderer.getContext();
          const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
          cam.position.set(0, 1.5, 4); cam.lookAt(0, 0.5, 0);
          const audioCtx = new OfflineAudioContext(2, 48000, 48000);
          THREE.AudioContext.setContext(audioCtx);
          const listener = new THREE.AudioListener();
          // Warm up Three.js one-time internal renderer texture before leak accounting.
          {
            const ws = new THREE.Scene(), wb = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
            ws.add(wb); renderer.render(ws, cam); wb.geometry.dispose(); wb.material.dispose();
          }
          const baseTex = renderer.info.memory.textures;
          try {
            // 1. Real GLB + WAV caching, WebGL2 render, SSE dedup, refresh(), reconnect & GPU/audio/SSE teardown.
            const scene = new THREE.Scene();
            scene.add(new THREE.DirectionalLight(0xffffff, 2));
            const runtime = createAshfoxRuntime({
              scene, manifestUrl, manifest, loader: makeLoader(), audioListener: listener,
            });
            const actor1 = await runtime.spawn('prop.lantern', { world: dryWorld });
            const peer1 = await runtime.spawn('prop.lantern', { world: dryWorld });
            const s1 = await ctrl('stats');
            eq(s1.glbFetches, 1, 'two spawns share one compiled GLB fetch');
            const frame1 = renderPixels(renderer, scene, cam);
            ok(frame1.some((v, i) => i % 4 !== 3 && v > 0), 'compiled lantern rendered lit pixels');

            actor1.play('cue'); actor1.update(0.1);
            await ctrl('wait-wav', { count: 1 });
            actor1.play('cue'); actor1.update(0.1);
            await new Promise((r) => setTimeout(r, 30));
            const sAudio1 = await ctrl('stats');
            eq(sAudio1.wavFetches, 1, 'two cue triggers share one decoded WAV fetch');

            const received: any[] = [];
            const handle = runtime.enableHotReload({ onAssetUpdated: (ev: any) => received.push(ev) });
            const ev1 = { type: 'asset_updated', assetId: 'prop.lantern', kind: 'model', url: '/dist/game/models/lantern.glb', hash: 'hash-1', timestamp: 1000 };
            await ctrl('wait-sse', { count: 1 });
            await ctrl('push-sse', ev1);
            await ctrl('push-sse', ev1); // duplicate hash must deduplicate
            await waitFor(() => received.length === 1, 'hash-1');
            await new Promise((r) => setTimeout(r, 40));
            eq(received.length, 1, 'duplicate SSE hash deduplicated');
            eq(received[0].hash, 'hash-1', 'hash-1 payload');

            // Invalidated cache re-fetches manifest, GLB, and WAV; GPU templates reclaim on dispose.
            const actor2 = await runtime.spawn('prop.lantern', { world: dryWorld });
            const group2 = await runtime.spawnInstanced('prop.lantern', 2);
            const s2 = await ctrl('stats');
            eq(s2.glbFetches, 2, 're-fetched GLB after invalidation');
            eq(s2.manifestFetches, 2, 're-fetched manifest after invalidation');
            actor2.play('cue'); actor2.update(0.1);
            await ctrl('wait-wav', { count: 2 });
            const sAudio2 = await ctrl('stats');
            eq(sAudio2.wavFetches, 2, 're-fetched WAV after invalidation');

            renderer.render(scene, cam);
            const geoBefore = renderer.info.memory.geometries;
            const latest2 = { ...ev1, hash: 'hash-2', timestamp: 2000 };
            await ctrl('set-latest', latest2);
            const refreshed = await handle.refresh();
            eq(refreshed?.hash, 'hash-2', 'refresh consumed /events/latest.json');
            eq(received.length, 2, 'received hash-2');

            actor2.dispose();
            eq(renderer.info.memory.geometries, geoBefore, 'gen-2 stays live while group2 active');
            group2.dispose();
            ok(renderer.info.memory.geometries < geoBefore, 'gen-2 GPU geometry reclaimed after all refs disposed');

            // Native EventSource reconnect ('open') & server 'ready' pull missed updates.
            await ctrl('set-latest', { ...latest2, hash: 'hash-3', timestamp: 3000 });
            await ctrl('drop-sse');
            await waitFor(() => received.length === 3, 'reconnect hash-3');
            eq(received[2].hash, 'hash-3', 'SSE reconnect pulled hash-3');

            await ctrl('set-latest', { ...latest2, hash: 'hash-4', timestamp: 4000 });
            await ctrl('push-sse', { kind: 'ready', revision: 4 });
            await waitFor(() => received.length === 4, 'ready hash-4');
            eq(received[3].hash, 'hash-4', 'SSE ready pulled hash-4');

            // Dispose tears down SSE, audio voices, GPU buffers, and rejects further hot-reload.
            peer1.dispose(); actor1.dispose(); runtime.dispose();
            eq(runtime.getStats().sounds.active, 0, 'zero active audio voices after dispose');
            eq(renderer.info.memory.geometries, 0, 'zero leaked GPU geometries');
            eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked GPU textures');
            await ctrl('wait-sse-closed');
            eq(await handle.refresh(), null, 'refresh returns null after dispose');
            let threwDisposed = false;
            try { runtime.enableHotReload(); } catch (e) { threwDisposed = /disposed/.test(String(e)); }
            ok(threwDisposed, 'enableHotReload rejects after dispose');

            // 2. In-flight GLB load invalidated mid-flight stays live until actor disposes.
            await ctrl('set-latest', null);
            {
              let dInvalidated = false;
              const dScene = new THREE.Scene();
              const dRt = createAshfoxRuntime({ scene: dScene, manifestUrl, manifest, loader: makeLoader() });
              const dHr = dRt.enableHotReload({ onAssetUpdated: (ev: any) => { if (ev.hash === 'hash-inflight') dInvalidated = true; } });
              await ctrl('wait-sse', { count: 1 });
              await ctrl('hold-next-glb');
              const pending = dRt.spawn('prop.lantern', { world: dryWorld });
              const anchor = new THREE.Group();
              dScene.add(anchor);
              const stale = dRt.spawnVfx('flash',anchor);
              await ctrl('wait-held-glb');
              await ctrl('push-sse', { ...ev1, hash: 'hash-inflight', timestamp: 5000 });
              await waitFor(() => dInvalidated, 'inflight SSE received');
              await ctrl('release-glb');
              eq(await stale, null, 'stale effect generation');
              const live = await pending;
              renderer.render(dScene, cam);
              ok(renderer.info.memory.geometries > 0, 'in-flight template stayed live');
              live.dispose();
              eq(renderer.info.memory.geometries, 0, 'in-flight template reclaimed on dispose');
              const hit = {attach:'world',normal:new THREE.Vector3(-1,0,0),seed:7,scale:2};
              anchor.position.x=1;
              const detached=dRt.spawnVfx('flash',anchor,hit);
              anchor.position.x=2;
              const first=(await detached)!.object;
              eq(first.position.x,1,'snapshot before load');
              const repeat=(await dRt.spawnVfx('flash',anchor,hit))!.object;
              ok(first.quaternion.equals(repeat.quaternion),'same seed replays');
              ok(!first.quaternion.equals((await dRt.spawnVfx('flash',anchor,{...hit,seed:8}))!.object.quaternion),'distinct hits');
              ok(new THREE.Vector3(0,1,0).applyQuaternion(first.quaternion).distanceTo(hit.normal)<1e-5,'normal basis');
              const local=(await dRt.spawnVfx('flash',anchor,{attach:'local'}))!.object;
              anchor.position.x=3;
              eq(local.getWorldPosition(new THREE.Vector3()).x,3,'local follows');
              anchor.removeFromParent(); dRt.update(0.1);
              ok(!local.parent && first.parent===dScene,'only detached hits survive');
              first.position.x=1000; dRt.update(1);
              eq(dRt.getStats().vfx.active,0,'offscreen retirement');
              dHr.close(); dRt.dispose();
              await ctrl('wait-sse-closed');
            }

            // 2b. Cached resolved template released -> re-acquired -> invalidated before await stays live until released.
            {
              let cInvalidated = false;
              const cScene = new THREE.Scene();
              const cRt = createAshfoxRuntime({ scene: cScene, manifestUrl, manifest, loader: makeLoader() });
              const cHr = cRt.enableHotReload({ onAssetUpdated: (ev: any) => { if (ev.hash === 'hash-cached-race') cInvalidated = true; } });
              await ctrl('wait-sse', { count: 1 });
              const c1 = await cRt.spawn('prop.lantern', { world: dryWorld });
              c1.dispose();
              const c2Promise = cRt.spawn('prop.lantern', { world: dryWorld });
              await ctrl('push-sse', { ...ev1, hash: 'hash-cached-race', timestamp: 6000 });
              await waitFor(() => cInvalidated, 'cached-race SSE received');
              const c2 = await c2Promise;
              renderer.render(cScene, cam);
              ok(renderer.info.memory.geometries > 0, 'cached-race template stayed live');
              c2.dispose();
              eq(renderer.info.memory.geometries, 0, 'cached-race template reclaimed on dispose');
              cHr.close(); cRt.dispose();
              await ctrl('wait-sse-closed');
            }

            // 3. Load failure propagates cleanly; remount succeeds with deterministic frame.
            {
              await ctrl('fail-next-glb');
              const fScene = new THREE.Scene();
              fScene.add(new THREE.DirectionalLight(0xffffff, 2));
              const fRt = createAshfoxRuntime({ scene: fScene, manifestUrl, manifest, loader: makeLoader() });
              let failed = false;
              try { await fRt.spawn('prop.lantern', { world: dryWorld }); } catch { failed = true; }
              ok(failed, 'HTTP 500 GLB load failure propagated');
              eq(renderer.info.memory.geometries, 0, 'failed spawn leaked zero geometries');
              fRt.dispose();

              const rScene = new THREE.Scene();
              rScene.add(new THREE.DirectionalLight(0xffffff, 2));
              const rRt = createAshfoxRuntime({ scene: rScene, manifestUrl, manifest, loader: makeLoader() });
              const remounted = await rRt.spawn('prop.lantern', { world: dryWorld });
              const frame2 = renderPixels(renderer, rScene, cam);
              ok(frame1.every((v, i) => v === frame2[i]), 'remounted actor renders deterministic frame');
              remounted.dispose(); rRt.dispose();
              eq(renderer.info.memory.geometries, 0, 'remount leaked zero geometries');
              eq(renderer.info.memory.textures - baseTex, 0, 'remount leaked zero textures');
            }
            return { ok: true, glErr: gl.getError() };
          } finally {
            renderer.dispose();
            renderer.forceContextLoss();
          }
        };
      `,
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    loader: { '.glsl': 'text' },
  }).outputFiles[0]!.text;

const run = async (): Promise<void> => {
  // Real Chrome WebGL2 + native EventSource + OfflineAudioContext + compiled GLB & WAV over HTTP.
  const sdkSource = generateRuntimeSdk(
    'three',
    MANIFEST.assets.map((asset) => asset.id),
  )[0]!.content;
  const [glbBytes, wavBytes, clientJs] = [
    await compileLanternGlb(),
    makePingWav(),
    buildClientBundle(resolveSimulationModule(sdkSource)),
  ];
  const manifestJson = JSON.stringify(gameWireFixture(MANIFEST.assets));

  let manifestFetches = 0;
  let glbFetches = 0;
  let wavFetches = 0;
  let latestPayload: Record<string, unknown> | null = null;
  let holdNextGlb = false;
  let failNextGlb = false;
  const heldGlb: http.ServerResponse[] = [];
  const sseClients = new Set<http.ServerResponse>();
  const waiters: (() => void)[] = [];
  const notify = () => {
    for (const fn of waiters.splice(0)) fn();
  };
  const waitUntil = (pred: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      if (pred()) return resolve();
      const timer = setTimeout(() => reject(new Error('HTTP control wait timed out')), 10000);
      const check = () => {
        if (!pred()) return waiters.push(check);
        clearTimeout(timer);
        resolve();
      };
      waiters.push(check);
    });

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/ashfox-voxel.wasm') {
      res.writeHead(200, { 'content-type': 'application/wasm' }).end(loadVoxelModule());
      return;
    }
    if (pathname === '/') {
      res
        .writeHead(200, { 'content-type': 'text/html' })
        .end('<!doctype html><script src="/app.js"></script>');
      return;
    }
    if (pathname === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' }).end(clientJs);
      return;
    }
    if (pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('retry: 40\n\n');
      sseClients.add(res);
      notify();
      req.on('close', () => {
        sseClients.delete(res);
        notify();
      });
      return;
    }
    if (pathname === '/events/latest.json') {
      res
        .writeHead(latestPayload ? 200 : 404, { 'content-type': 'application/json' })
        .end(latestPayload ? JSON.stringify(latestPayload) : '{}');
      return;
    }
    if (pathname === '/dist/game/manifest.json') {
      manifestFetches += 1;
      res.writeHead(200, { 'content-type': 'application/json' }).end(manifestJson);
      return;
    }
    if (pathname === '/dist/game/models/lantern.glb') {
      glbFetches += 1;
      if (failNextGlb) {
        failNextGlb = false;
        res.writeHead(500).end();
        return;
      }
      if (holdNextGlb) {
        holdNextGlb = false;
        heldGlb.push(res);
        notify();
        return;
      }
      res
        .writeHead(200, { 'content-type': 'model/gltf-binary', 'cache-control': 'no-store' })
        .end(glbBytes);
      return;
    }
    if (pathname === '/dist/game/audio/ping.wav') {
      wavFetches += 1;
      res
        .writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'no-store' })
        .end(wavBytes);
      notify();
      return;
    }
    if (pathname.startsWith('/__ctrl/')) {
      const cmd = pathname.slice(8);
      let raw = '';
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : undefined;
      if (cmd === 'stats') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({ manifestFetches, glbFetches, wavFetches, sseCount: sseClients.size }),
          );
        return;
      }
      if (cmd === 'wait-sse') await waitUntil(() => sseClients.size >= (body?.count ?? 1));
      else if (cmd === 'wait-wav') await waitUntil(() => wavFetches >= (body?.count ?? 1));
      else if (cmd === 'wait-sse-closed') await waitUntil(() => sseClients.size === 0);
      else if (cmd === 'push-sse') {
        const line = `data: ${JSON.stringify(body)}\n\n`;
        for (const client of sseClients) client.write(line);
      } else if (cmd === 'drop-sse') {
        for (const client of [...sseClients]) client.end();
      } else if (cmd === 'set-latest') latestPayload = body;
      else if (cmd === 'hold-next-glb') holdNextGlb = true;
      else if (cmd === 'wait-held-glb') await waitUntil(() => heldGlb.length > 0);
      else if (cmd === 'release-glb') {
        heldGlb.shift()?.writeHead(200, { 'content-type': 'model/gltf-binary' }).end(glbBytes);
      } else if (cmd === 'fail-next-glb') failNextGlb = true;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    const result = await getSharedChrome().withPage<{ ok: boolean; glErr: number }>(
      async (page) => {
        await page.navigate(`http://127.0.0.1:${port}/`);
        return page.evaluate('globalThis.__runHotReload()');
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.glErr, 0, 'zero WebGL2 errors in sdkhotreload');
    console.log(
      'sdkhotreload: real Chrome SSE, compiled GLB, WAV AudioContext & GPU teardown verified',
    );
  } finally {
    for (const c of sseClients) c.end();
    for (const r of heldGlb) r.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

registerTest(run());
