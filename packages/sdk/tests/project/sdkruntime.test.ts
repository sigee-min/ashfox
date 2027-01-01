import assert from 'node:assert/strict';
import { generateRuntimeSdk } from '../../../engine-core/src';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { runBrowserModule, voxelModuleUrl } from '../../../engine-core/tests/support/chromeHarness';
import { REGIONAL_PAGE } from '../support/regionalworld';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { soundVariant as variant } from '../../../engine-core/tests/project/harness';

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    {
      id: 'crowd.knight',
      kind: 'model',
      model: 'models/knight.glb',
      crowd: {
        texture: 'models/knight.bat.bin',
        meta: 'models/knight.bat.json',
        schemaVersion: 2,
        boneCount: 1,
        texelsPerBone: 3,
        width: 3,
        height: 1,
        fps: 15,
        format: 'rgba16f',
        clips: {
          idle: {
            id: 0,
            clipId: 'clip0',
            startRow: 0,
            frameCount: 1,
            durationSeconds: 1,
            loop: 'loop',
          },
        },
      },
      colliders: {
        profile: 'creature',
        aabb: { min: [-1, 0, -1], max: [1, 2, 1] },
        colliders: [],
        hitzones: [
          {
            id: 'body',
            bone: 'spine',
            shape: 'sphere',
            multiplier: 1,
            tag: 'body',
            center: [0, 1, 0],
            localCenter: [0, 0, 0],
            radius: 1,
          },
          {
            id: 'head',
            bone: 'spine',
            shape: 'sphere',
            multiplier: 2.5,
            tag: 'head',
            center: [0, 1.5, 0],
            localCenter: [0, 0, 0],
            radius: 0.4,
          },
        ],
      },
      damageState: { state: 'intact', baseId: 'knight' },
    },
    {
      id: 'knight_damaged',
      kind: 'model',
      model: 'models/knight_damaged.glb',
      damageState: { state: 'damaged', baseId: 'knight' },
    },
    {
      id: 'vfx.burst',
      kind: 'vfx',
      model: 'vfx/burst.glb',
      loop: 'once',
      markStartSeconds: 0.125,
      durationSeconds: 0.5,
    },
    {
      id: 'vfx.aura',
      kind: 'vfx',
      model: 'vfx/aura.glb',
      loop: 'loop',
      durationSeconds: 1,
    },
    {
      id: 'sfx.hit',
      kind: 'sound',
      codec: 'wav',
      variants: [variant('a', 'audio/hit.wav', false, false)],
    },
    {
      id: 'sfx.pre',
      kind: 'sound',
      codec: 'wav',
      variants: [variant('a', 'audio/pre.wav', false, false)],
    },
    {
      id: 'sfx.death',
      kind: 'sound',
      codec: 'wav',
      variants: [variant('a', 'audio/death.wav', false, false)],
    },
    {
      id: 'sfx.fire',
      kind: 'sound',
      codec: 'wav',
      variants: [variant('a', 'audio/fire.wav', true, true)],
    },
    {
      id: 'sfx.ambience',
      kind: 'sound',
      codec: 'wav',
      variants: [{ ...variant('a', 'audio/amb.ogg', true, true), codec: 'ogg' }],
    },
  ],
};

const assetIds = MANIFEST.assets.map((a) => a.id);
const source = generateRuntimeSdk('three', assetIds)[0]!.content;

// Real 48 kHz OfflineAudioContext execution of the generated runtime sound pool.
interface RuntimeAudioReport {
  readonly oneshotRms: number;
  readonly gapRms: number;
  readonly secondShotRms: number;
  readonly hitFetches: number;
  readonly soundStatsAfterOneshot: {
    created: number;
    active: number;
    pooled: number;
  };
  readonly loopStartedActive: number;
  readonly loopPausedOnDispose: boolean;
  readonly activeAfterActorDispose: number;
  readonly activeAfterLateDispose: number;
  readonly streamElementLoop: boolean;
  readonly streamDidNotFetchBuffer: boolean;
  readonly activeAfterRuntimeDispose: number;
  readonly streamClearedAfterDispose: boolean;
  readonly vfxMatrix: readonly {
    readonly key: string;
    readonly targetChildren: number;
    readonly controlChildren: number;
    readonly activeAfter: number;
    readonly pooledAfter: number;
    readonly targetSpawned: boolean;
    readonly targetTplDisposed: number;
    readonly controlTplDisposedBefore: number;
    readonly controlTplDisposedAfter: number;
    readonly actorTplDisposedBefore: number;
    readonly actorTplDisposedAfter: number;
  }[];
  readonly vfxStopIsolation: {
    readonly burstLoads: number;
    readonly anchorAAfterNatural: number;
    readonly statsAfterNatural: { readonly active: number; readonly pooled: number };
    readonly reusedOnB: boolean;
    readonly anchorBAfterStale: number;
    readonly activeAfterStale: number;
    readonly pooledAfterStale: number;
    readonly anchorBAfterCurrent: number;
    readonly statsAfterCurrent: { readonly active: number; readonly pooled: number };
    readonly reusedOnC: boolean;
    readonly anchorCAfterRepeatStale: number;
    readonly activeAfterRepeatStale: number;
    readonly anchorCAfterRepeatCurrent: number;
    readonly statsAfterRepeatCurrent: { readonly active: number; readonly pooled: number };
    readonly reusedOnD: boolean;
    readonly anchorDAfterStale: number;
    readonly activeAfterStaleOnD: number;
    readonly anchorDAfterDispose: number;
    readonly statsAfterDispose: { readonly active: number; readonly pooled: number };
    readonly statsAfterPostDisposeStop: { readonly active: number; readonly pooled: number };
    readonly burstTplDisposedBeforeDispose: number;
    readonly burstTplDisposedAfterDispose: number;
  };
  readonly deathCues: {
    readonly preHitFetches: number;
    readonly deathFetches: number;
    readonly preAuraSpawned: boolean;
    readonly deathVfxSpawned: boolean;
    readonly deathVfxActive: number;
    readonly deathStarts: number;
    readonly deathRms: number;
    readonly delayedPreStarts: number;
    readonly delayedPreActiveAfter: number;
    readonly dyingChildrenAfterDispose: number;
    readonly dyingActiveAfterDispose: number;
    readonly dyingActorTplDisposed: number;
  };
  readonly giBrickCounts: readonly (readonly (string | number | boolean)[])[];
  readonly gi3dCheck: {
    readonly glErr: number;
    readonly withinCeiling: boolean;
    readonly b0Zero: boolean;
    readonly b1Blocked: boolean;
    readonly b1CorridorLit: boolean;
    readonly b2CornerLit: boolean;
    readonly b3Grows: boolean;
    readonly wallZero: boolean;
    readonly finite: boolean;
    readonly evicted: boolean;
    readonly rgba8Format: string;
    readonly rgba8SweepOk: boolean;
    readonly rgba8SweepDeltas: readonly (readonly number[])[];
  };
}

const AUDIO_BROWSER_SCRIPT = `
${REGIONAL_PAGE}
import * as THREE from 'three';
import { encodeWav } from './packages/audio-core/src/wav';
import { LPV_COS_C0, VOXEL_GI_MAX_RADIANCE, createVoxelGiBrick, encodeVoxelGiPayload, voxelGiCellIndex } from './packages/library/sdk/spec/voxelGi';
import { createPhase2FrameController } from './packages/library/sdk/three/core/temporalCamera/frameBindings';
import { createThreeVoxelGiPass } from './packages/library/sdk/three/core/voxelGi';
import { dryWorld } from './packages/sdk/tests/support/gamewire';
import { policy, source as hit } from './packages/engine-core/tests/support/impact/vectors.json';
${source}

const RATE = 48000;
function wavBytes(hz: number, seconds: number): Uint8Array {
  const n = Math.floor(RATE * seconds);
  const pcm = new Float64Array(n);
  for (let i = 0; i < n; i++) pcm[i] = 0.6 * Math.sin((2 * Math.PI * hz * i) / RATE);
  return encodeWav(pcm, RATE, 1);
}
function rms(samples: Float32Array, a: number, b: number): number {
  let sum = 0;
  for (let i = a; i < b; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / Math.max(1, b - a));
}

export async function run(manifest: Record<string, unknown>) {
  const hitWav = wavBytes(440, 0.25);
  const fetches = new Map<string, number>();
  const inFlightAudio = new Set<Promise<unknown>>();
  let audioLoadError: unknown = null;
  const trackAudio = <T>(promise: Promise<T>): Promise<T> => {
    const settled = promise.then(
      () => undefined,
      (err: unknown) => {
        if (audioLoadError === null) audioLoadError = err;
      },
    );
    inFlightAudio.add(settled);
    void settled.finally(() => inFlightAudio.delete(settled));
    return promise;
  };
  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };
  const nextMacrotask = (): Promise<void> =>
    new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => resolve();
      channel.port2.postMessage(0);
    });
  const fetchFn = (url: string) =>
    url.endsWith('ashfox-voxel.wasm') ? fetch('${voxelModuleUrl()}') :
    trackAudio(
      Promise.resolve().then(() => {
        fetches.set(url, (fetches.get(url) ?? 0) + 1);
        const res = new Response(hitWav.slice().buffer, { status: 200 });
        const origArrayBuffer = res.arrayBuffer.bind(res);
        res.arrayBuffer = () => trackAudio(origArrayBuffer());
        return res;
      }),
    );
  const makeTemplate = () => {
    const scene = new THREE.Group();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
    const mkClip = (name: string, sound: string) => {
      const clip = new THREE.AnimationClip(name, 1, []);
      clip.userData = { ashfoxActions:[name],ashfoxCues: [{ kind: 'sound', eventId:'audio', semantic:'sound_cue',edge:'point', phase: 0.02, name: sound }] };
      if(name==='attack') clip.userData.ashfoxCues.push({...clip.userData.ashfoxCues[0],eventId:'foot',semantic:'footstep',foot:'left'});
      return clip;
    };
    return {
      scene,
      animations: [mkClip('attack', 'sfx.hit'), mkClip('burn', 'sfx.fire'), mkClip('ambient', 'sfx.ambience')],
    };
  };
  const tpl = makeTemplate();
  const loader = { setMeshoptDecoder: () => loader, loadAsync: async () => tpl };

  const ctx = new OfflineAudioContext(1, RATE, RATE);
  // Keep the mono offline panner on equalpower: THREE.PositionalAudio selects HRTF
  // by default, which races with Chromium's async HRTFDatabaseLoader during
  // OfflineAudioContext rendering/resume under CPU load and can stall forever.
  const origCreatePanner = ctx.createPanner.bind(ctx);
  ctx.createPanner = () => {
    const panner = origCreatePanner();
    Object.defineProperty(panner, 'panningModel', {
      get: () => 'equalpower',
      set: () => {},
      configurable: true,
    });
    return panner;
  };
  const startedSources: { readonly ended: Promise<void> }[] = [];
  const origDecodeAudioData = ctx.decodeAudioData.bind(ctx);
  ctx.decodeAudioData = (raw: ArrayBuffer) => trackAudio(origDecodeAudioData(raw));
  const origCreateBufferSource = ctx.createBufferSource.bind(ctx);
  ctx.createBufferSource = () => {
    const source = origCreateBufferSource();
    const origStart = source.start.bind(source);
    source.start = (...args: Parameters<AudioBufferSourceNode['start']>) => {
      const ended = new Promise<void>((resolve) => {
        source.addEventListener('ended', () => resolve(), { once: true });
      });
      origStart(...args);
      startedSources.push({ ended });
    };
    return source;
  };

  THREE.AudioContext.setContext(ctx);
  const listener = new THREE.AudioListener();
  const scene = new THREE.Scene();
  const playedMedia: HTMLAudioElement[] = [];
  const createMediaElement = (url: string) => {
    const el = document.createElement('audio');
    el.src = url;
    el.play = () => {
      playedMedia.push(el);
      return Promise.resolve();
    };
    return el;
  };
  const runtime = createAshfoxRuntime({
    scene,
    manifest: manifest as never,
    loader: loader as never,
    audioListener: listener,
    fetchFn: fetchFn as typeof fetch,
    createMediaElement,
  });
  const drainBufferStart = async (label: string): Promise<{ readonly ended: Promise<void> }> => {
    await runtime.getManifest();
    await flushMicrotasks();
    while (inFlightAudio.size > 0) {
      await Promise.all([...inFlightAudio]);
      await flushMicrotasks();
    }
    if (audioLoadError !== null) {
      const err = audioLoadError;
      audioLoadError = null;
      throw err instanceof Error ? err : new Error(String(err));
    }
    const handle = startedSources.shift();
    if (!handle) {
      throw new Error(\`\${label}: expected AudioBufferSourceNode.start() to fire after decode\`);
    }
    return handle;
  };
  const expectEnded = async (
    shot: { readonly ended: Promise<void> },
    label: string,
  ): Promise<void> => {
    const ended = await Promise.race([
      shot.ended.then(() => true),
      nextMacrotask().then(() => false),
    ]);
    if (!ended) {
      throw new Error(\`\${label}: expected AudioBufferSourceNode ended event before suspend\`);
    }
  };
  const sounds = [{...policy, sound: 'hit', category: 'Impact'}];
  const bands = [{speed: 0, sounds, effect: 'vfx.burst', flash: null, shake: null, hitstopTicks: 0}];
  const bytes = new TextEncoder().encode(JSON.stringify({budgets: {Impact: 1}, bindings: [{weapon: hit.weapon, surface: hit.surface, bands}]}));
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2,'0')).join('');
  const prefixed = manifest.assets.find(a => a.id === 'sfx.hit');
  const exact = {...prefixed, id: 'hit', variants: [{...prefixed.variants[0], id:'direct'}]};
  const assets = [...manifest.assets, exact];
  for (const [entries, cue, expected] of [
    [assets, 'hit', 'hit/direct'], [[...assets].reverse(), 'hit', 'hit/direct'],
    [[prefixed], 'hit', 'sfx.hit/a'], [[{...prefixed,id:'sound.hit'}], 'hit', 'sound.hit/a'],
    [[prefixed, {...prefixed,id:'sound.hit'}], 'hit', ''],
    [assets, 'sfx.hit', 'sfx.hit/a'], [assets, 'missing', ''], [[{...prefixed,id:'sfx.sfx.hit'}], 'sfx.hit', ''],
  ]) {
    const seen = [];
    const game = createAshfoxRuntime({
      scene, manifest:{...manifest, assets:entries},
      onSoundPlay: ({id,assetId,variant}) => seen.push([id,assetId,variant.id].join('/')),
    });
    await game.getManifest();
    game.feedback.play({sound:cue},new THREE.Group());
    await flushMicrotasks();
    if (seen.join() !== (expected ? cue+'/'+expected : '') || game.getStats().sounds.failed !== Number(!expected)) throw Error(cue+' '+seen);
    game.dispose();
  }
  const replays = [];
  for (const end of ['resume', 'extend', 'intervening', 'late', 'cancel', 'seek']) {
    const gate = Promise.withResolvers<void>();
    let loads = 0, visuals = 0, selected = '';
    const game = createAshfoxRuntime({
      scene, audioListener: listener, manifest: {...manifest, assets: end === 'resume' ? assets : [...assets].reverse(), impacts: {path:'impacts.json', sha256, byteLength: bytes.length}},
      loader: {...loader, loadAsync: async () => { loads++; await gate.promise; return makeTemplate(); }},
      fetchFn: async () => new Response(bytes),
      decodeAudio: async () => { loads++; await gate.promise; return ctx.createBuffer(1, 64, RATE); },
      onVfxSpawn: () => visuals++,
      onSoundPlay: ({id,assetId,variant}) => selected = [id,assetId,variant.id].join('/'),
    });
    await game.loadImpacts();
    game.impacts.advance(hit.tick);
    const handle = game.playImpact(hit);
    for (let i = 0; i < 50 && loads < 2; i++) await nextMacrotask();
    if (loads !== 2 || selected !== 'hit/hit/direct') throw Error(JSON.stringify({loads, handle, stats:game.getStats()}));
    game.impacts.advance(hit.tick,120,true);
    gate.resolve();
    await nextMacrotask();
    if (handle.late || visuals || startedSources.length) throw Error('Completion during pause');
    if (end === 'cancel') handle.stop();
    if (end === 'seek') game.impacts.advance(hit.tick-1,120,true);
    game.impacts.advance(hit.deadline + Number(end === 'late'));
    await nextMacrotask();
    const count = Number(['resume', 'extend', 'intervening'].includes(end));
    if (handle.late !== (end === 'late') || visuals !== count || startedSources.length !== count) throw Error(end);
    handle.stop();
    game.impacts.advance(13);
    if (end === 'intervening') {
      const other = game.playImpact({...hit, tick:13, deadline:15});
      await nextMacrotask();
      other.stop();
    }
    if (end !== 'extend') game.impacts.advance(10);
    const retry = game.playImpact(end === 'extend' ? {...hit,deadline:15} : hit);
    await nextMacrotask();
    const starts = count + Number(end === 'intervening');
    if (retry.status !== 'duplicate' || visuals !== starts || startedSources.length !== starts)
      replays.push([end, retry.status, visuals, startedSources.length]);
    startedSources.length = 0;
    game.dispose();
  }
  if (replays.length) throw Error(JSON.stringify(replays));
  const basis = [[1,0,0],[0,1,0],[0,0,1]];
  const ground = new SpatialWorld({ world: 'w', baseDigest: 'a'.repeat(64), generation: 0, revision: 0 }, 1, 64);
  ground.publish(0, 0, [{ id: 'floor', root: { pos: [0,0,0], basis }, body: {
    ports: [], frames: {}, solids: [], sockets: [], boxes: [['terrain','oak',0,-16,0,512,0,512],['terrain','ice',512,-16,0,1024,0,512]] } }]);
  const stepBytes = new TextEncoder().encode(JSON.stringify({ budgets: { Impact: 24 },
    footsteps: { action: 'boot', water: 'oak', seed: 5, intensity: .7, slack: 8, reach: .06 },
    bindings: [{ weapon: 'boot', surface: 'oak', bands: [{ ...bands[0], sounds: [{ ...sounds[0], concurrency: 4 }] }] }] }));
  const stepHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', stepBytes)), n => n.toString(16).padStart(2,'0')).join('');
  const walk = async (ground, dt, at = [1,0,1], before = (actor) => {}) => {
    const tpl = makeTemplate(), foot = new THREE.Group(), steps = [];
    let heard = 0;
    foot.userData.ashfox = { hook: { kind: 'anchor', id: 'foot' } };
    tpl.scene.add(foot);
    const cue = tpl.animations[0].userData.ashfoxCues[1];
    tpl.animations[0].userData.ashfoxCues = [.25,.5,.75].map((phase, i) => ({ ...cue, eventId: 'f' + i, phase, anchor: 'foot' }));
    const game = createAshfoxRuntime({ scene, audioListener: listener, fetchFn: async (url) => url.endsWith('.wasm') ? fetchFn(url) : new Response(stepBytes),
      manifest: { ...manifest, assets, impacts: { path: 'impacts.json', sha256: stepHash, byteLength: stepBytes.length } },
      loader: { ...loader, loadAsync: async () => tpl }, decodeAudio: async () => ctx.createBuffer(1, 64, RATE), onSoundPlay: () => heard++ });
    await game.loadImpacts();
    const actor = await game.spawn('crowd.knight', { world: { ...dryWorld, ground }, position: at });
    game.impacts.onFootstep = (e, status, hit) => steps.push([e.eventId, status, hit && Math.round(hit.speed * 1e6) / 1e6, hit?.seed].join());
    game.update(0);
    actor.play('attack', { layer: 'full', loop: false });
    before(actor, game);
    for (let t = 0; t < .99; t += dt) { actor.root.position.x += 2 * dt; game.update(dt); for (let i = 0; i < 8; i++) await nextMacrotask(); }
    const voices = game.getStats().sounds.active;
    actor.dispose();
    if (game.getStats().sounds.active) throw Error('Steps outlive their actor');
    game.dispose();
    startedSources.length = 0;
    return [...steps, heard, voices].join(' ');
  };
  const contact = 'f0,contact,2,35 f1,contact,2,65 f2,contact,2,95 3 3';
  const silent = (status) => ['f0','f1','f2'].map(f => f + ',' + status + ',,').join(' ') + ' 0 0';
  const away = (actor) => { actor.root.position.x += 20; };
  for (const [name, seen, expected] of [
    ...await Promise.all([1/64, 1/16, 1/4].map(async dt => ['rate ' + dt, await walk(ground, dt), contact])),
    // Three steps in one update are three results. The cooldown of the sound admits one voice.
    ['one update', await walk(ground, 1), contact.replace('3 3', '1 1')],
    ['airborne', await walk(ground, 1/16, [1,1,1]), silent('airborne')],
    ['no row', await walk(ground, 1/16, [40,0,1]), silent('unbound')],
    ['no cell', await walk(ground, 1/16, [-9,0,1]), silent('unknown')],
    ['no ground', await walk(undefined, 1/16), silent('unknown')],
    ['placed', await walk(ground, 1/4, [1,0,1], (actor, game) => { away(actor); game.update(0); }), contact],
    ['seek', await walk(ground, 1/4, [1,0,1], actor => { away(actor); actor.seekLayer('full', 0); }), contact.replace('contact,2', 'contact,0')],
    ['parent', await walk(ground, 1/4, [1,0,1], actor => { const cart = new THREE.Group(); cart.position.x = 20; scene.add(cart); cart.add(actor.root); }), contact.replace('contact,2', 'contact,0')],
  ]) if (seen !== expected) throw Error(name + ': ' + seen);
  const root = new THREE.Group(), camera = new THREE.PerspectiveCamera();
  const lights = createWorldLighting(root, {
    defaultStage: 'night', timeStages: [], weatherPresets: [], nightLights: [],
  }, { quality: 'high', reserve: true, maxLights: 16 });
  const checkFlash = (expected: number) => {
    lights.update(camera, expected ? .25 : 0);
    let power = 0;
    root.traverse(p => { if (p.isPointLight) power += p.power; });
    if (Math.abs(power - expected) > .001) throw Error('Unexpected flash ' + power);
  };
  const flash = { color: [1, .4, .1], lumens: 120, ticks: 2 };
  runtime.feedback.bindings.set('sound:sfx.hit', { sound: 'sfx.hit', flash });
  const world = { ...dryWorld, impacts: lights.impacts };
  const a0 = await runtime.spawn('crowd.knight', { world });

  // Schedule: t=0.05 oneshot #1 (0.25s), silent gap [0.33..0.42], t=0.45 oneshot #2 (reuses pool).
  const s1 = ctx.suspend(0.05);
  const s2 = ctx.suspend(0.45);
  const s3 = ctx.suspend(0.85);
  const rendering = ctx.startRendering();

  let delivered = 0, unbound = 0;
  runtime.impacts.onFootstep = (_, status) => { if(status === 'unbound') unbound++ };
  a0.onCue('*', () => delivered++);
  a0.onCue('*', () => delivered++);
  const shoot = () => {
    a0.play('attack', { layer: 'full', phaseMatch: false });
    a0.update(0.05);
    a0.update(0);
  };
  await s1;
  shoot();
  await runtime.getManifest();
  checkFlash(120);
  if (runtime.getStats().sounds.active !== 1) throw new Error('One voice per shot');
  a0.stop();
  checkFlash(0);
  if (runtime.getStats().sounds.active) throw new Error('Cancelled shot still reserved');
  shoot();
  runtime.update(0.05);
  const shot1 = await drainBufferStart('oneshot #1');
  await ctx.resume();

  await s2;
  await expectEnded(shot1, 'oneshot #1');
  a0.seekLayer('full', 0);
  checkFlash(0);
  shoot();
  runtime.update(0.05);
  const shot2 = await drainBufferStart('oneshot #2');
  a0.dispose();
  await ctx.resume();

  await s3;
  checkFlash(120);
  lights.dispose();
  await expectEnded(shot2, 'oneshot #2');
  if (delivered !== 12 || unbound !== 3 || startedSources.length) throw new Error('Duplicate or missing shot');
  const soundStatsAfterOneshot = { ...runtime.getStats().sounds };
  await ctx.resume();

  const buffer = await rendering;
  const pcm = buffer.getChannelData(0);
  runtime.dispose();

  // Streamed loops & media elements run on a real AudioContext (OfflineAudioContext has no MediaElementSource).
  const liveCtx = new AudioContext();
  THREE.AudioContext.setContext(liveCtx);
  const liveListener = new THREE.AudioListener();
  let soundPlayCount = 0;
  const liveRuntime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: manifest as never,
    loader: loader as never,
    audioListener: liveListener,
    fetchFn: fetchFn as typeof fetch,
    createMediaElement,
    onSoundPlay: () => {
      soundPlayCount += 1;
    },
  });
  const drainMediaPlay = async (label: string): Promise<HTMLAudioElement> => {
    await liveRuntime.getManifest();
    await flushMicrotasks();
    const el = playedMedia.shift();
    if (!el) throw new Error(\`\${label}: expected HTMLAudioElement.play() to fire\`);
    return el;
  };
  const l1 = await liveRuntime.spawn('crowd.knight', { world: dryWorld });
  const l2 = await liveRuntime.spawn('crowd.knight', { world: dryWorld });
  const l3 = await liveRuntime.spawn('crowd.knight', { world: dryWorld });

  l1.play('burn');
  liveRuntime.update(0.05);
  const fireEl = await drainMediaPlay('sfx.fire');
  const loopStartedActive = liveRuntime.getStats().sounds.active;
  l1.dispose();
  const loopPausedOnDispose = fireEl.paused;
  const activeAfterActorDispose = liveRuntime.getStats().sounds.active;

  const playsBeforeLate = soundPlayCount;
  l2.play('burn');
  liveRuntime.update(0.05);
  l2.dispose();
  await liveRuntime.getManifest();
  await flushMicrotasks();
  if (soundPlayCount <= playsBeforeLate) {
    throw new Error('late-dispose sfx.fire: expected onSoundPlay to fire');
  }
  const activeAfterLateDispose = liveRuntime.getStats().sounds.active;

  // Streamed OGG uses media element without fetching into buffer cache.
  l3.play('ambient');
  liveRuntime.update(0.05);
  const streamEl = await drainMediaPlay('sfx.ambience');
  const streamElementLoop = streamEl.loop;
  const streamDidNotFetchBuffer = (fetches.get('audio/amb.ogg') ?? 0) === 0;

  liveRuntime.dispose();
  await liveCtx.close();

  // Delayed looping & one-shot VFX lifecycle matrix across die/dispose in both orders + live control.
  type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
  const deferred = <T>(): Deferred<T> => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const countVfxChildren = (root: THREE.Object3D): number => {
    let count = 0;
    root.traverse((obj) => {
      if (obj.name === 'vfx_marker') count += 1;
    });
    return count;
  };
  const makeTrackedTemplate = (name: string, animations: THREE.AnimationClip[]) => {
    const scene = new THREE.Group();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial();
    let disposed = 0;
    const origDispose = geom.dispose.bind(geom);
    geom.dispose = () => {
      disposed += 1;
      origDispose();
    };
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = name;
    scene.add(mesh);
    return { scene, animations, getDisposed: () => disposed };
  };
  const makeClip = (name: string, cues: readonly Record<string, unknown>[]) => {
    const clip = new THREE.AnimationClip(name, 1, []);
    clip.userData = { ashfoxActions:[name],ashfoxCues: cues };
    return clip;
  };
  let hrRev = 0;
  const makeHrFetch = (inner: typeof fetch): typeof fetch =>
    ((url: string, init?: RequestInit) => {
      if (url.endsWith('/events/latest.json')) {
        hrRev += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ type: 'asset_updated', assetId: 'vfx.aura', hash: String(hrRev) }),
            { status: 200 },
          ),
        );
      }
      return inner(url, init);
    }) as typeof fetch;

  class TestEvents extends EventTarget { close() {} }
  const cues: string[] = [];
  const reloadManifest = (ids: string[]) => {
    const copy = structuredClone(manifest);
    const hit = copy.assets.find(a => a.id === 'sfx.hit');
    hit.variants = ids.map(id => ({ ...hit.variants[0], id }));
    return copy;
  };
  const meta = createAshfoxRuntime({
    scene: new THREE.Scene(), loader, manifest: reloadManifest(['a', 'b']), manifestUrl: 'http://test.local/manifest.json',
    fetchFn: makeHrFetch(async () => Response.json(reloadManifest(['c']))),
    onSoundPlay: ({variant}) => cues.push(variant.id),
  });
  const survivor = await meta.spawn('crowd.knight', { world: dryWorld });
  const reload = meta.enableHotReload({ EventSourceCtor: TestEvents });
  for (let i = 0; i < 2; i++) {
    if (i) await reload.refresh();
    await meta.getManifest();
    survivor.play('attack'); survivor.update(0.05);
    await flushMicrotasks();
  }
  if (cues.join() !== 'b,c') throw new Error('Stale cue after reload: ' + cues);
  meta.dispose();

  const vfxMatrix = [];
  for (const id of ['vfx.aura', 'vfx.burst'] as const) {
    const controlId = id === 'vfx.aura' ? 'vfx.burst' : 'vfx.aura';
    const targetUrl = id === 'vfx.aura' ? 'vfx/aura.glb' : 'vfx/burst.glb';
    const controlUrl = controlId === 'vfx.aura' ? 'vfx/aura.glb' : 'vfx/burst.glb';
    for (const action of ['die', 'dispose'] as const) {
      for (const order of ['before', 'after'] as const) {
        const actorTpl = makeTrackedTemplate('actor_mesh', [
          makeClip('cast', [{ kind: 'vfx',eventId:'fx', semantic:'vfx_trigger',edge:'point', phase: 0.02, name: id }]),
          makeClip('ctrl', [{ kind: 'vfx',eventId:'fx', semantic:'vfx_trigger',edge:'point', phase: 0.02, name: controlId }]),
          makeClip('death', []),
        ]);
        const targetTpl = makeTrackedTemplate('vfx_marker', []);
        const controlTpl = makeTrackedTemplate('vfx_marker', []);
        const gate = deferred<void>();
        const spawnedIds: string[] = [];
        const mLoader = {
          setMeshoptDecoder: () => mLoader,
          loadAsync: async (url: string) => {
            if (url === targetUrl) {
              await gate.promise;
              return targetTpl;
            }
            if (url === controlUrl) return controlTpl;
            return actorTpl;
          },
        };
        const rt = createAshfoxRuntime({
          scene: new THREE.Scene(),
          manifest: manifest as never,
          loader: mLoader as never,
          fetchFn: makeHrFetch(fetchFn as typeof fetch),
          onVfxSpawn: (ev) => {
            spawnedIds.push(ev.id);
          },
        });
        const hr = rt.enableHotReload({
          devServerUrl: 'http://test.local',
          EventSourceCtor: TestEvents,
        });
        const target = await rt.spawn('crowd.knight', { world: dryWorld });
        const control = await rt.spawn('crowd.knight', { world: dryWorld });
        const placed = action === 'dispose' ? rt.feedback.play({ effect: id }, target.root, target) : null;
        target.play('cast');
        control.play('ctrl');
        rt.update(0.05);
        await flushMicrotasks();
        if (order === 'after') {
          gate.resolve();
          await flushMicrotasks();
          await flushMicrotasks();
        }
        if (action === 'die') target.die('death');
        else target.dispose();
        if (order === 'before') {
          gate.resolve();
          await flushMicrotasks();
          await flushMicrotasks();
        }
        const targetChildren = countVfxChildren(target.root);
        const controlChildren = countVfxChildren(control.root);
        const activeAfter = rt.getStats().vfx.active;
        const pooledAfter = rt.getStats().vfx.pooled;
        if (placed) {
          const detached = order === 'after' && id === 'vfx.burst';
          if (order === 'after' && !detached) {
            const reused = await rt.spawnVfx(id, control.root);
            placed.stop();
            if (rt.getStats().vfx.active !== 2) throw new Error('Stale world handle stopped reuse');
            reused!.stop();
          }
          if (detached) {
            rt.update(0.6);
            if (rt.getStats().vfx.active !== 1) throw new Error('Detached burst did not finish');
          }
        }
        // Repeated disposal must clean up once.
        target.dispose();
        target.dispose();
        await hr.refresh();
        const targetTplDisposed = targetTpl.getDisposed();
        const controlTplDisposedBefore = controlTpl.getDisposed();
        const actorTplDisposedBefore = actorTpl.getDisposed();
        control.dispose();
        await hr.refresh();
        const controlTplDisposedAfter = controlTpl.getDisposed();
        const actorTplDisposedAfter = actorTpl.getDisposed();
        hr.close();
        rt.dispose();
        vfxMatrix.push({
          key: \`\${id}:\${action}:\${order}\`,
          targetChildren,
          controlChildren,
          activeAfter,
          pooledAfter,
          targetSpawned: spawnedIds.includes(id),
          targetTplDisposed,
          controlTplDisposedBefore,
          controlTplDisposedAfter,
          actorTplDisposedBefore,
          actorTplDisposedAfter,
        });
      }
    }
  }

  for (const count of [0, STOCK_QUALITY.mobile.ambientParticlesMax]) {
    const scene = new THREE.Scene(), tpl = makeTrackedTemplate('vfx_marker', []);
    if (count) {
      const start = 4 + 2 * count;
      const runs = Array(count).fill([start, start + 1, start + 2, 0, 1, 0, 0, 0]).flat();
      tpl.scene.children[0].material.userData.ashfoxEffect = {
        count, width: 2, min: [0,0,0], max: [1,1,1],
        pixels: [1,1,1,1, 0,0,0,1, 1,1,1,1, 0,1,0,0, ...runs, 0,0,0,0, 1,1,1,1],
      };
    }
    const loader = { setMeshoptDecoder: () => loader, loadAsync: async () => tpl };
    const failures: string[] = [];
    let mode = 'throw';
    const rt = createAshfoxRuntime({
      scene, manifest, loader,
      onDiagnostic: d => failures.push([d.code, rt.getStats().vfx.active, scene.children.length].join(':')),
      onVfxSpawn: ({ loop }) => {
        if (!loop) rt.update(1);
        if (mode === 'dispose') rt.dispose();
        if (mode !== 'live') throw new Error('observer');
      },
    });
    const spawn = () => rt.spawnVfx('aura', scene, { attach: 'world' });
    for (let i = 1; i <= 2; i++) {
      const failed = await spawn();
      rt.update(60);
      if (failed !== null || failures.length !== i || failures.at(-1) !== 'vfx.load_failed:0:0' ||
          rt.getStats().vfx.active || scene.children.length) throw new Error('Leaked loop: ' + failures);
    }
    mode = 'live';
    const live = await spawn();
    if (!live) throw new Error('Lost VFX capacity');
    if (!count) {
      mode = 'throw';
      if (await rt.spawnVfx('burst', scene) || live.object.parent !== scene || rt.getStats().vfx.active !== 1)
        throw new Error('Retired unrelated loop');
    }
    live.stop();
    if (scene.children.length || rt.getStats().vfx.active) throw new Error('Failed stop');
    mode = 'dispose';
    if (await spawn() || scene.children.length || rt.getStats().vfx.active || failures.length !== (count ? 2 : 3))
      throw new Error('Reentrant VFX disposal');
  }

  // Pooled VFX stop handles must stay isolated to a single activation.
  let poolBurstLoads = 0;
  const poolBurstTpl = makeTrackedTemplate('vfx_marker', []);
  const poolLoader = {
    setMeshoptDecoder: () => poolLoader,
    loadAsync: async () => {
      poolBurstLoads += 1;
      return poolBurstTpl;
    },
  };
  const impactScene = new THREE.Scene();
  const poolRt = createAshfoxRuntime({
    scene: impactScene,
    manifest: manifest as never,
    loader: poolLoader as never,
    fetchFn: fetchFn as typeof fetch,
  });
  for (const fps of [20, 144]) {
    const tip = new THREE.Group(), heel = new THREE.Group();
    impactScene.add(tip, heel);
    tip.position.y = 1;
    const blade = { tip, heel, color: new THREE.Color(), cut: 0 };
    const trail = await poolRt.spawnVfx('burst', heel, { attach: 'world', blade });
    for (const reset of [() => blade.cut++, () => tip.position.x += 4, () => tip.removeFromParent()]) {
      tip.position.x += 0.1;
      heel.position.x -= 0.1;
      poolRt.update(1 / fps);
      const sweep = impactScene.children.find(o => o.isMesh);
      if (!sweep) throw new Error('Missing blade sweep');
      if (!blade.cut) {
        const ray = new THREE.Raycaster(new THREE.Vector3(-0.01, 0.75, 1), new THREE.Vector3(0, 0, -1));
        const hits = [];
        THREE.Mesh.prototype.raycast.call(sweep, ray, hits);
        if (hits.length !== 1) throw new Error('Expected single coverage at blade pivot');
      }
      reset();
      poolRt.update(1 / fps);
      if (impactScene.children.some(o => o.isMesh)) throw new Error('Bridge across cut');
    }
    trail.stop();
    poolRt.update(0);
    heel.removeFromParent();
  }
  const face = new THREE.Group();
  impactScene.add(face);
  const receiver = { object: face, min: new THREE.Vector3(-1,-1,-1), max: new THREE.Vector3(1,0,1) };
  for (const steps of [[0.0625, 0.0625, 0.375, 0.125], [0.5, 0.125]]) {
    await poolRt.spawnVfx('burst', face, { attach: 'world', receiver });
    let elapsed = 0;
    for (const dt of steps) {
      elapsed += dt;
      poolRt.update(dt);
      const mark = impactScene.children.find(o => o.isMesh);
      if (!!mark !== (elapsed >= 0.125 && elapsed < 0.625)) throw new Error('Receiver timing at ' + elapsed);
      if (elapsed === 0.5 && Math.abs(mark.geometry.attributes.color.getW(0) - 0.66) > 1e-5)
        throw new Error('Receiver fade must use mark age');
    }
  }
  const anchorA = new THREE.Group();
  const anchorB = new THREE.Group();
  const anchorC = new THREE.Group();
  const anchorD = new THREE.Group();
  const h1 = await poolRt.spawnVfx('vfx.burst', anchorA);
  poolRt.update(0.6);
  const anchorAAfterNatural = countVfxChildren(anchorA);
  const statsAfterNatural = { ...poolRt.getStats().vfx };
  const h2 = await poolRt.spawnVfx('vfx.burst', anchorB);
  const reusedOnB = h1 !== null && h2 !== null && h1.object === h2.object;
  h1?.stop();
  h1?.stop();
  poolRt.update(0.05);
  const anchorBAfterStale = countVfxChildren(anchorB);
  const activeAfterStale = poolRt.getStats().vfx.active;
  const pooledAfterStale = poolRt.getStats().vfx.pooled;
  h2?.stop();
  poolRt.update(0.05);
  const anchorBAfterCurrent = countVfxChildren(anchorB);
  const statsAfterCurrent = { ...poolRt.getStats().vfx };
  const h3 = await poolRt.spawnVfx('vfx.burst', anchorC);
  const reusedOnC = h2 !== null && h3 !== null && h2.object === h3.object;
  h2?.stop();
  h2?.stop();
  h1?.stop();
  poolRt.update(0.05);
  const anchorCAfterRepeatStale = countVfxChildren(anchorC);
  const activeAfterRepeatStale = poolRt.getStats().vfx.active;
  h3?.stop();
  h3?.stop();
  poolRt.update(0.05);
  const anchorCAfterRepeatCurrent = countVfxChildren(anchorC);
  const statsAfterRepeatCurrent = { ...poolRt.getStats().vfx };
  const h4 = await poolRt.spawnVfx('vfx.burst', anchorD);
  const reusedOnD = h3 !== null && h4 !== null && h3.object === h4.object;
  h3?.stop();
  poolRt.update(0.05);
  const anchorDAfterStale = countVfxChildren(anchorD);
  const activeAfterStaleOnD = poolRt.getStats().vfx.active;
  const burstTplDisposedBeforeDispose = poolBurstTpl.getDisposed();
  poolRt.dispose();
  const anchorDAfterDispose = countVfxChildren(anchorD);
  const statsAfterDispose = { ...poolRt.getStats().vfx };
  h4?.stop();
  poolRt.update(0.05);
  const statsAfterPostDisposeStop = { ...poolRt.getStats().vfx };
  const burstTplDisposedAfterDispose = poolBurstTpl.getDisposed();
  const vfxStopIsolation = {
    burstLoads: poolBurstLoads,
    anchorAAfterNatural,
    statsAfterNatural,
    reusedOnB,
    anchorBAfterStale,
    activeAfterStale,
    pooledAfterStale,
    anchorBAfterCurrent,
    statsAfterCurrent,
    reusedOnC,
    anchorCAfterRepeatStale,
    activeAfterRepeatStale,
    anchorCAfterRepeatCurrent,
    statsAfterRepeatCurrent,
    reusedOnD,
    anchorDAfterStale,
    activeAfterStaleOnD,
    anchorDAfterDispose,
    statsAfterDispose,
    statsAfterPostDisposeStop,
    burstTplDisposedBeforeDispose,
    burstTplDisposedAfterDispose,
  };

  // Death clip preserves its own audio (real scheduling + RMS) and VFX while stale pre-death work stays retired.
  const deathCtx = new OfflineAudioContext(1, RATE, RATE);
  const origDeathPanner = deathCtx.createPanner.bind(deathCtx);
  deathCtx.createPanner = () => {
    const panner = origDeathPanner();
    Object.defineProperty(panner, 'panningModel', {
      get: () => 'equalpower',
      set: () => {},
      configurable: true,
    });
    return panner;
  };
  let deathStarts = 0;
  let delayedPreStarts = 0;
  let currentPhase: 'death' | 'pre' = 'death';
  const origDeathDecode = deathCtx.decodeAudioData.bind(deathCtx);
  const deathInFlight = new Set<Promise<unknown>>();
  const trackDeath = <T>(p: Promise<T>): Promise<T> => {
    const s = p.then(
      () => undefined,
      () => undefined,
    );
    deathInFlight.add(s);
    void s.finally(() => deathInFlight.delete(s));
    return p;
  };
  deathCtx.decodeAudioData = (raw: ArrayBuffer) => trackDeath(origDeathDecode(raw));
  const drainDeathAudio = async (): Promise<void> => {
    await flushMicrotasks();
    while (deathInFlight.size > 0) {
      await Promise.all([...deathInFlight]);
      await flushMicrotasks();
    }
  };
  const origDeathCreateSource = deathCtx.createBufferSource.bind(deathCtx);
  deathCtx.createBufferSource = () => {
    const source = origDeathCreateSource();
    const origStart = source.start.bind(source);
    source.start = (...args: Parameters<AudioBufferSourceNode['start']>) => {
      if (currentPhase === 'death') deathStarts += 1;
      else delayedPreStarts += 1;
      origStart(...args);
    };
    return source;
  };
  THREE.AudioContext.setContext(deathCtx);
  const deathListener = new THREE.AudioListener();
  const deathFetches = new Map<string, number>();
  const preFetchGate = deferred<void>();
  const deathFetchFn = (url: string) => {
    if (url.endsWith('/events/latest.json')) {
      hrRev += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({ type: 'asset_updated', assetId: 'crowd.knight', hash: String(hrRev) }),
          { status: 200 },
        ),
      );
    }
    deathFetches.set(url, (deathFetches.get(url) ?? 0) + 1);
    const makeRes = () => {
      const res = new Response(hitWav.slice().buffer, { status: 200 });
      const origArrayBuffer = res.arrayBuffer.bind(res);
      res.arrayBuffer = () => trackDeath(origArrayBuffer());
      return res;
    };
    if (url === 'audio/pre.wav') return trackDeath(preFetchGate.promise.then(makeRes));
    return trackDeath(Promise.resolve().then(makeRes));
  };
  const deathActorTpl = makeTrackedTemplate('actor_mesh', [
    makeClip('walk', [
      { kind: 'sound', eventId:'audio', semantic:'sound_cue',edge:'point', phase: 0.02, name: 'sfx.hit' },
      { kind: 'vfx',eventId:'fx', semantic:'vfx_trigger',edge:'point', phase: 0.02, name: 'vfx.aura' },
    ]),
    makeClip('pre_fetch', [{ kind: 'sound', eventId:'audio', semantic:'sound_cue',edge:'point', phase: 0.02, name: 'sfx.pre' }]),
    makeClip('death', [
      { kind: 'sound', eventId:'audio', semantic:'sound_cue',edge:'point', phase: 0.02, name: 'sfx.death' },
      { kind: 'vfx',eventId:'fx', semantic:'vfx_trigger',edge:'point', phase: 0.02, name: 'vfx.burst' },
    ]),
  ]);
  const deathAuraTpl = makeTrackedTemplate('vfx_marker', []);
  const deathBurstTpl = makeTrackedTemplate('vfx_marker', []);
  const deathLoader = {
    setMeshoptDecoder: () => deathLoader,
    loadAsync: async (url: string) => {
      if (url === 'vfx/aura.glb') return deathAuraTpl;
      if (url === 'vfx/burst.glb') return deathBurstTpl;
      return deathActorTpl;
    },
  };
  const deathVfxIds: string[] = [];
  const deathRt = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: manifest as never,
    loader: deathLoader as never,
    audioListener: deathListener,
    fetchFn: deathFetchFn as typeof fetch,
    onVfxSpawn: (ev) => {
      deathVfxIds.push(ev.id);
    },
  });
  const deathHr = deathRt.enableHotReload({
    devServerUrl: 'http://test.local',
    EventSourceCtor: TestEvents,
  });
  const d1 = await deathRt.spawn('crowd.knight', { world: dryWorld });
  const d2 = await deathRt.spawn('crowd.knight', { world: dryWorld });

  const ds1 = deathCtx.suspend(0.05);
  const ds2 = deathCtx.suspend(0.5);
  const deathRendering = deathCtx.startRendering();

  await ds1;
  // Manifest-microtask pre-death cues retired synchronously before die emits death cues.
  d1.play('walk');
  d1.update(0.05);
  d1.die('death');
  d1.update(0.1);
  deathRt.update(0);
  await drainDeathAudio();
  const deathVfxActive = deathRt.getStats().vfx.active;
  d1.dispose();
  d1.dispose();
  const dyingChildrenAfterDispose = countVfxChildren(d1.root);
  const dyingActiveAfterDispose = deathRt.getStats().vfx.active;
  await deathCtx.resume();

  await ds2;
  // Fetch-delayed pre-death sound must not schedule after die().
  currentPhase = 'pre';
  d2.play('pre_fetch');
  d2.update(0.05);
  await flushMicrotasks();
  d2.die('death');
  preFetchGate.resolve();
  await drainDeathAudio();
  const delayedPreActiveAfter = deathRt.getStats().sounds.active;
  d2.dispose();
  await deathHr.refresh();
  const dyingActorTplDisposed = deathActorTpl.getDisposed();
  await deathCtx.resume();

  const deathBuf = await deathRendering;
  const deathPcm = deathBuf.getChannelData(0);
  deathHr.close();
  deathRt.dispose();

  const giRenderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas') });
  const giScene = new THREE.Scene();
  const giPass = createThreeVoxelGiPass(giRenderer, 'balanced');
  const giCtrl = createPhase2FrameController({ root: giScene, renderer: giRenderer, tier: 'balanced' });
  giCtrl.registerVoxelGi(giPass);
  const giPath = 'chunks/c_0_0.gi.bin';
  const giBytes = encodeVoxelGiPayload(0, 0, [createVoxelGiBrick(0, 0, 0, 1)]);
  let giReads = 0;
  const giCases: readonly [string, string | undefined, number | undefined, boolean][] = [
    ['absent:empty', undefined, undefined, false],
    ['mismatch:2v1', giPath, 2, false],
    ['missing:sidecar', undefined, 1, false],
    ['invalid:0', giPath, 0, false],
    ['invalid:-1', giPath, -1, false],
    ['invalid:1.5', giPath, 1.5, false],
    ['invalid:NaN', giPath, Number.NaN, false],
    ['invalid:Inf', giPath, Number.POSITIVE_INFINITY, false],
    ['recover:1', giPath, 1, false],
    ['absent:1', giPath, undefined, true],
    ['match:1', giPath, 1, true],
  ];
  const giBrickCounts: [string, boolean, number, number, number, boolean, boolean, number][] = [];
  for (const [key, binPath, count, reset] of giCases) {
    if (reset) {
      giCtrl.onChunkUnload('0_0');
      await giCtrl.whenGiSettled(giScene);
    }
    giReads = 0;
    const base = { cx: 0, cz: 0, boundsMin: [0, 0, 0] as const, boundsMax: [8, 8, 8] as const };
    const p = binPath !== undefined ? { giBinPath: binPath } : {};
    const c = count !== undefined ? { giBrickCount: count } : {};
    giCtrl.onChunkCommit({ key: '0_0', ...base, root: giScene, meta: { ...base, ...p, ...c }, worldMatrix: new THREE.Matrix4(), ...p, readBytes: async () => ((giReads += 1), giBytes) });
    let rejected = false;
    try { await giCtrl.whenGiSettled(giScene); } catch { rejected = true; }
    giBrickCounts.push([key, rejected, giPass.activeBrickCount(), giCtrl.giUniforms.uAshfoxGiReady.value, giCtrl.giUniforms.uAshfoxGiOrigin.value.w, giCtrl.giUniforms.uAshfoxGiPacked.value !== null, giPass.getBrickSlot(0, 0, 0) !== undefined, giReads]);
  }
  // Real WebGL2 3D cone-trace probe: half-float vs forced RGBA8 fallback (bounces, wall, sweep, eviction).
  const gl3 = giRenderer.getContext(), origExt = gl3.getExtension.bind(gl3);
  const cb = createVoxelGiBrick(0, 0, 0, 1, true);
  for (let z = 1; z <= 8; z += 1) for (let x = 1; x <= 8; x += 1) {
    const f = voxelGiCellIndex(x, 1, z); cb.opacity[f] = 1; cb.albedo.set([0.8, 0.78, 0.74], f * 3);
    if (z === 4 && x <= 4) for (let y = 2; y <= 6; y += 1) { const w = voxelGiCellIndex(x, y, z); cb.opacity[w] = 1; cb.albedo.set([0.75, 0.72, 0.7], w * 3); }
    if (x === 8) for (let y = 2; y <= 6; y += 1) { const w = voxelGiCellIndex(x, y, z); cb.opacity[w] = 1; cb.albedo.set([0.82, 0.78, 0.74], w * 3); }
  }
  const em = voxelGiCellIndex(2, 3, 2);
  cb.opacity[em] = 0.25; cb.shR[em * 4] = 16; cb.shG[em * 4] = 4.5; cb.shB[em * 4] = 0.6;
  const qGeo = new THREE.PlaneGeometry(2, 2), qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const qRt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RGBAFormat });
  const rGeo = new THREE.PlaneGeometry(4, 4), rCam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
  rCam.position.set(1.5, 2.5, 4); rCam.lookAt(1.5, 2.5, 1.0); rCam.updateMatrixWorld(true);
  const giPairs = [false, true].map((force8) => {
    gl3.getExtension = (n: string) => (force8 && (n === 'EXT_color_buffer_float' || n === 'EXT_color_buffer_half_float') ? null : origExt(n));
    const pass = createThreeVoxelGiPass(giRenderer, 'high'); gl3.getExtension = origExt;
    const sc = new THREE.Scene(), mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
    const mesh = new THREE.Mesh(rGeo, mat); mesh.position.set(1.5, 2.5, 1.0); sc.add(mesh);
    const ctrl = createPhase2FrameController({ root: sc, renderer: giRenderer, tier: 'high' }); ctrl.registerVoxelGi(pass);
    return { pass, slot: pass.uploadBrick(cb), diag: pass.getVolumeDiagnostics(), sc, mat, ctrl, p: [] as Float32Array[], evicted: false };
  });
  const g3 = giPairs[0]!, g8 = giPairs[1]!;
  const sampleSlot = (g: typeof g3, px: number, py: number, pz: number, seed = false) => {
    const o = g.pass.getVolumeDiagnostics().originBrick, uUv = new THREE.Vector2(((g.slot % 8) * 100 + py * 10 + px + 0.5) / 800, (Math.floor(g.slot / 8) * 10 + pz + 0.5) / 80);
    const m = new THREE.ShaderMaterial({
      ...(seed ? { glslVersion: THREE.GLSL3 } : {}),
      uniforms: { uTex: { value: seed ? g.pass.getTextures().shR : g.pass.getPackedTexture() }, uUv: { value: uUv }, uP: { value: new THREE.Vector3(-o[0]! * 8 + px - 1, -o[1]! * 8 + py - 1, -o[2]! * 8 + pz - 1) }, uDec: { value: g.pass.getPackedRadianceDecode?.() ?? 1 } },
      vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
      fragmentShader: seed ? 'precision highp float; precision highp sampler3D; uniform sampler3D uTex; uniform vec3 uP; uniform float uDec; out vec4 o; void main(){vec4 c=texelFetch(uTex,ivec3(uP),0);o=vec4(c.rgb*uDec,c.a);}' : 'precision highp float; uniform sampler2D uTex; uniform vec2 uUv; uniform float uDec; void main(){vec4 c=texture2D(uTex,uUv);gl_FragColor=vec4(c.rgb*uDec,c.a);}',
    });
    const s = new THREE.Scene(); s.add(new THREE.Mesh(qGeo, m));
    giRenderer.setRenderTarget(qRt); giRenderer.render(s, qCam);
    const pxOut = new Float32Array(4); giRenderer.readRenderTargetPixels(qRt, 0, 0, 1, 1, pxOut);
    giRenderer.setRenderTarget(null); m.dispose(); return pxOut;
  };
  const bounceProbes: readonly [number, number, number, number][] = [[0, 3, 3, 6], [1, 3, 3, 6], [1, 6, 3, 2], [2, 3, 3, 6], [2, 2, 3, 4], [3, 3, 3, 6]];
  for (const g of giPairs) {
    let lastB = -1;
    for (const [b, x, y, z] of bounceProbes) { if (b !== lastB) { g.pass.setBounceCount(lastB = b); g.pass.propagate(); } g.p.push(sampleSlot(g, x, y, z)); }
    g.evicted = g.pass.evictBrick(0, 0, 0) && g.pass.activeBrickCount() === 0; g.pass.setBounceCount(0);
  }
  const qTol = VOXEL_GI_MAX_RADIANCE / 255 / 2 + 0.05;
  const sweep: number[][] = [];
  for (const v of [0, 1, 4, 16, 64]) {
    const rb = createVoxelGiBrick(0, 0, 0, 1, true); rb.shR[em * 4] = v / LPV_COS_C0;
    const buf = encodeVoxelGiPayload(0, 0, [rb]), row: number[] = [v];
    for (const g of giPairs) {
      g.ctrl.onChunkCommit({ key: '0_0', cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], root: g.sc, meta: { cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], giBinPath: giPath, giBrickCount: 1 }, worldMatrix: new THREE.Matrix4(), giBinPath: giPath, readBytes: async () => buf });
      await g.ctrl.whenGiSettled(g.sc);
      const sd = sampleSlot(g, 2, 3, 2, true)[0]!;
      giRenderer.setRenderTarget(qRt); giRenderer.render(g.sc, rCam);
      const px = new Float32Array(4); giRenderer.readRenderTargetPixels(qRt, 0, 0, 1, 1, px);
      giRenderer.setRenderTarget(null); row.push(sd, px[0]!);
    }
    sweep.push(row);
  }
  const [p3, p8] = [g3.p, g8.p];
  const gi3dCheck = {
    glErr: giRenderer.getContext().getError(),
    withinCeiling: giPairs.every((g) => g.diag.estimatedBytes > 0 && g.diag.estimatedBytes <= g.diag.byteCeiling) && g8.diag.estimatedBytes < g3.diag.estimatedBytes,
    b0Zero: p3[0]![0]! < 1e-4 && p3[0]![1]! < 1e-4 && p3[0]![2]! < 1e-4 && p8[0]![0]! < 1e-4,
    b1Blocked: p3[1]![0]! < 1e-4 && p3[1]![1]! < 1e-4 && p3[1]![2]! < 1e-4 && p8[1]![0]! < 1e-4,
    b1CorridorLit: [p3[2]!, p8[2]!].every((p) => p[0]! > 0.1 && p[0]! > p[2]!),
    b2CornerLit: p3[3]![0]! > 0 && p3[3]![0]! > p3[3]![2]!,
    b3Grows: p3[5]![0]! > p3[3]![0]! && p8[5]![0]! >= p8[3]![0]!,
    wallZero: [p3[4]!, p8[4]!].every((p) => p[0]! < 1e-5 && p[3]! < 1e-5),
    finite: [...p3, ...p8].every((p, i) => [...p].every((v) => Number.isFinite(v) && v >= 0) && (i < p3.length || Math.abs(p[0]! - p3[i - p3.length]![0]!) <= qTol)),
    evicted: g3.evicted && g8.evicted,
    rgba8Format: g8.diag.format,
    rgba8SweepOk: sweep.every(([v, s3, x3, s8, x8]) => Math.abs(s8! - s3!) <= qTol && Math.abs(x8! - x3!) <= qTol && Math.abs(s3! - v!) <= 0.1 && Math.abs(x3! - v!) <= 0.1),
    rgba8SweepDeltas: sweep.map((r) => r.map((n) => Number(n.toFixed(4)))),
  };
  qRt.dispose(); qGeo.dispose(); rGeo.dispose();
  for (const g of giPairs) { g.mat.dispose(); g.ctrl.dispose(); g.pass.dispose(); }
  giCtrl.dispose();
  giPass.dispose();
  giRenderer.dispose();

  return {
    oneshotRms: rms(pcm, Math.floor(0.08 * RATE), Math.floor(0.26 * RATE)),
    gapRms: rms(pcm, Math.floor(0.33 * RATE), Math.floor(0.42 * RATE)),
    secondShotRms: rms(pcm, Math.floor(0.48 * RATE), Math.floor(0.66 * RATE)),
    hitFetches: fetches.get('audio/hit.wav') ?? 0,
    soundStatsAfterOneshot,
    loopStartedActive,
    loopPausedOnDispose,
    activeAfterActorDispose,
    activeAfterLateDispose,
    streamElementLoop,
    streamDidNotFetchBuffer,
    activeAfterRuntimeDispose: liveRuntime.getStats().sounds.active,
    streamClearedAfterDispose: streamEl.getAttribute('src') === null,
    vfxMatrix,
    vfxStopIsolation,
    deathCues: {
      preHitFetches: deathFetches.get('audio/hit.wav') ?? 0,
      deathFetches: deathFetches.get('audio/death.wav') ?? 0,
      preAuraSpawned: deathVfxIds.includes('vfx.aura'),
      deathVfxSpawned: deathVfxIds.includes('vfx.burst'),
      deathVfxActive,
      deathStarts,
      deathRms: rms(deathPcm, Math.floor(0.08 * RATE), Math.floor(0.26 * RATE)),
      delayedPreStarts,
      delayedPreActiveAfter,
      dyingChildrenAfterDispose,
      dyingActiveAfterDispose,
      dyingActorTplDisposed,
    },
    giBrickCounts,
    gi3dCheck,
  };
}
`;

const runAll = async (): Promise<void> => {
  const audio = await runBrowserModule<RuntimeAudioReport, Record<string, unknown>>(
    AUDIO_BROWSER_SCRIPT,
    gameWireFixture(MANIFEST.assets) as unknown as Record<string, unknown>,
  );
  assert.ok(audio.oneshotRms > 0.1, `first oneshot audible: ${audio.oneshotRms}`);
  assert.ok(audio.gapRms < 1e-4, `silent between oneshots: ${audio.gapRms}`);
  assert.ok(audio.secondShotRms > 0.1, `pooled second oneshot audible: ${audio.secondShotRms}`);
  assert.equal(audio.hitFetches, 1, 'oneshot fetched & decoded once');
  assert.deepEqual(audio.soundStatsAfterOneshot, {
    created: 1,
    active: 0,
    pooled: 1,
    refused: 0,
    cooldown: 0,
    stolen: 0,
    failed: 0,
  });
  assert.equal(audio.loopStartedActive, 1);
  assert.equal(audio.loopPausedOnDispose, true);
  assert.equal(audio.activeAfterActorDispose, 0);
  assert.equal(audio.activeAfterLateDispose, 0);
  assert.equal(audio.streamElementLoop, true);
  assert.equal(audio.streamDidNotFetchBuffer, true);
  assert.equal(audio.activeAfterRuntimeDispose, 0);
  assert.equal(audio.streamClearedAfterDispose, true);
  assert.equal(audio.vfxMatrix.length, 8);
  for (const row of audio.vfxMatrix) {
    const after = row.key.endsWith(':after');
    assert.equal(row.targetChildren, 0, `${row.key}: target VFX child detached`);
    assert.equal(row.controlChildren, 1, `${row.key}: live control VFX kept`);
    assert.equal(
      row.activeAfter,
      row.key === 'vfx.burst:dispose:after' ? 2 : 1,
      `${row.key}: only live control and detached one-shot remain`,
    );
    assert.equal(
      row.pooledAfter,
      row.key === 'vfx.aura:dispose:after' ? 2 : Number(after),
      `${row.key}: pool state matches order`,
    );
    assert.equal(row.targetSpawned, after, `${row.key}: spawn callback matches order`);
    assert.equal(row.targetTplDisposed, 1, `${row.key}: target VFX template ref released`);
    assert.equal(row.controlTplDisposedBefore, 0, `${row.key}: live control template retained`);
    assert.equal(
      row.controlTplDisposedAfter,
      1,
      `${row.key}: control template released on dispose`,
    );
    assert.equal(row.actorTplDisposedBefore, 0, `${row.key}: actor template held by live control`);
    assert.equal(row.actorTplDisposedAfter, 1, `${row.key}: actor template released once`);
  }
  const vs = audio.vfxStopIsolation;
  assert.equal(vs.burstLoads, 1, 'pooled VFX template loaded once');
  assert.equal(vs.anchorAAfterNatural, 0, 'natural retirement detached VFX child');
  assert.deepEqual(vs.statsAfterNatural, { active: 0, pooled: 1 }, 'natural retirement pooled');
  assert.equal(vs.reusedOnB, true, 'second activation reused pooled instance');
  assert.equal(vs.anchorBAfterStale, 1, 'stale stop left second activation attached');
  assert.equal(vs.activeAfterStale, 1, 'stale stop kept second activation active');
  assert.equal(vs.pooledAfterStale, 0, 'stale stop did not re-pool second activation');
  assert.equal(vs.anchorBAfterCurrent, 0, 'current handle detached second activation');
  assert.deepEqual(vs.statsAfterCurrent, { active: 0, pooled: 1 }, 'current stop pooled once');
  assert.equal(vs.reusedOnC, true, 'third activation reused pooled instance');
  assert.equal(vs.anchorCAfterRepeatStale, 1, 'repeated stale stops left third activation alive');
  assert.equal(vs.activeAfterRepeatStale, 1, 'repeated stale stops kept third activation active');
  assert.equal(vs.anchorCAfterRepeatCurrent, 0, 'repeated current stop detached third activation');
  assert.deepEqual(
    vs.statsAfterRepeatCurrent,
    { active: 0, pooled: 1 },
    'repeated current stop pooled exactly once',
  );
  assert.equal(vs.reusedOnD, true, 'fourth activation reused pooled instance');
  assert.equal(vs.anchorDAfterStale, 1, 'stale stop after repeat left fourth activation alive');
  assert.equal(vs.activeAfterStaleOnD, 1, 'stale stop after repeat kept fourth activation active');
  assert.equal(vs.burstTplDisposedBeforeDispose, 0, 'template retained while active');
  assert.equal(vs.anchorDAfterDispose, 0, 'dispose detached active VFX child');
  assert.deepEqual(vs.statsAfterDispose, { active: 0, pooled: 0 }, 'dispose cleared VFX state');
  assert.deepEqual(
    vs.statsAfterPostDisposeStop,
    { active: 0, pooled: 0 },
    'stop after dispose is a no-op',
  );
  assert.equal(vs.burstTplDisposedAfterDispose, 1, 'template released once on dispose');
  const dc = audio.deathCues;
  assert.equal(dc.preHitFetches, 0, 'retired pre-death sound skipped fetch');
  assert.equal(dc.deathFetches, 1, 'death sound fetched once');
  assert.equal(dc.preAuraSpawned, false, 'retired pre-death VFX did not spawn');
  assert.equal(dc.deathVfxSpawned, true, 'death VFX spawned on fresh owner');
  assert.equal(dc.deathVfxActive, 1, 'death VFX active while dying');
  assert.equal(dc.deathStarts, 1, 'death AudioBufferSourceNode scheduled once');
  assert.ok(dc.deathRms > 0.1, `death sound audible: ${dc.deathRms}`);
  assert.equal(dc.delayedPreStarts, 0, 'fetch-delayed pre-death sound did not schedule');
  assert.equal(dc.delayedPreActiveAfter, 0, 'no active sound after delayed pre-death resolves');
  assert.equal(dc.dyingChildrenAfterDispose, 0, 'dying VFX detached on dispose');
  assert.equal(dc.dyingActiveAfterDispose, 0, 'dying VFX retired on dispose');
  assert.equal(dc.dyingActorTplDisposed, 1, 'actor template released once on repeated dispose');
  assert.deepEqual(audio.giBrickCounts, [
    ['absent:empty', false, 0, 0, 0, false, false, 0],
    ['mismatch:2v1', true, 0, 0, 0, false, false, 1],
    ['missing:sidecar', true, 0, 0, 0, false, false, 0],
    ['invalid:0', true, 0, 0, 0, false, false, 0],
    ['invalid:-1', true, 0, 0, 0, false, false, 0],
    ['invalid:1.5', true, 0, 0, 0, false, false, 0],
    ['invalid:NaN', true, 0, 0, 0, false, false, 0],
    ['invalid:Inf', true, 0, 0, 0, false, false, 0],
    ['recover:1', false, 1, 1, 1, true, true, 1],
    ['absent:1', false, 1, 1, 1, true, true, 1],
    ['match:1', false, 1, 1, 1, true, true, 1],
  ]);
  const { rgba8SweepDeltas, ...gi3d } = audio.gi3dCheck;
  assert.equal(gi3d.rgba8SweepOk, true, JSON.stringify(rgba8SweepDeltas));
  assert.deepEqual(gi3d, {
    glErr: 0,
    withinCeiling: true,
    b0Zero: true,
    b1Blocked: true,
    b1CorridorLit: true,
    b2CornerLit: true,
    b3Grows: true,
    wallZero: true,
    finite: true,
    evicted: true,
    rgba8Format: 'rgba8-3d-fallback',
    rgba8SweepOk: true,
  });
  console.log('sdkruntime: templates, hitzones, crowds, and 48kHz OfflineAudioContext verified');
};

registerTest(runAll());
