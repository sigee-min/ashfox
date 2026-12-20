import assert from 'node:assert/strict';
import path from 'node:path';
import { generateRuntimeSdk } from '../../src';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { soundVariant as variant } from './harness';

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
    readonly rgba8WithinCeiling: boolean;
    readonly rgba8BudgetUnchanged: boolean;
    readonly rgba8BounceOk: boolean;
    readonly rgba8Evicted: boolean;
    readonly rgba8SweepOk: boolean;
    readonly rgba8SweepDeltas: readonly (readonly [number, number, number, number, number])[];
  };
}

const AUDIO_BROWSER_SCRIPT = `
import * as THREE from 'three';
import { encodeWav } from '../../../audio-core/src/wav';
import { LPV_COS_C0, VOXEL_GI_MAX_RADIANCE, createVoxelGiBrick, encodeVoxelGiPayload, voxelGiCellIndex } from '../../../library/sdk/spec/voxelGi';
import { worldChunkFile } from '../../../library/sdk/spec/worldManifest';
import { createPhase2FrameController } from '../../../library/sdk/three/core/temporalCamera/frameBindings';
import { createThreeVoxelGiPass } from '../../../library/sdk/three/core/voxelGi';
import { dryWorld } from './gamewire';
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
      clip.userData = { ashfoxCues: [{ kind: 'sound', time: 0.02, name: sound }] };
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
  const a0 = await runtime.spawn('crowd.knight', { world: dryWorld });

  // Schedule: t=0.05 oneshot #1 (0.25s), silent gap [0.33..0.42], t=0.45 oneshot #2 (reuses pool).
  const s1 = ctx.suspend(0.05);
  const s2 = ctx.suspend(0.45);
  const s3 = ctx.suspend(0.85);
  const rendering = ctx.startRendering();

  await s1;
  a0.play('attack');
  runtime.update(0.05);
  const shot1 = await drainBufferStart('oneshot #1');
  await ctx.resume();

  await s2;
  await expectEnded(shot1, 'oneshot #1');
  a0.play('attack');
  runtime.update(0.05);
  const shot2 = await drainBufferStart('oneshot #2');
  await ctx.resume();

  await s3;
  await expectEnded(shot2, 'oneshot #2');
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
    clip.userData = { ashfoxCues: cues };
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

  const vfxMatrix = [];
  for (const id of ['vfx.aura', 'vfx.burst'] as const) {
    const controlId = id === 'vfx.aura' ? 'vfx.burst' : 'vfx.aura';
    const targetUrl = id === 'vfx.aura' ? 'vfx/aura.glb' : 'vfx/burst.glb';
    const controlUrl = controlId === 'vfx.aura' ? 'vfx/aura.glb' : 'vfx/burst.glb';
    for (const action of ['die', 'dispose'] as const) {
      for (const order of ['before', 'after'] as const) {
        const actorTpl = makeTrackedTemplate('actor_mesh', [
          makeClip('cast', [{ kind: 'vfx', time: 0.02, name: id }]),
          makeClip('ctrl', [{ kind: 'vfx', time: 0.02, name: controlId }]),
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
          EventSourceCtor: class {
            addEventListener() {}
            removeEventListener() {}
            close() {}
          } as never,
        });
        const target = await rt.spawn('crowd.knight', { world: dryWorld });
        const control = await rt.spawn('crowd.knight', { world: dryWorld });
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
  const poolRt = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: manifest as never,
    loader: poolLoader as never,
    fetchFn: fetchFn as typeof fetch,
  });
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
      { kind: 'sound', time: 0.02, name: 'sfx.hit' },
      { kind: 'vfx', time: 0.02, name: 'vfx.aura' },
    ]),
    makeClip('pre_fetch', [{ kind: 'sound', time: 0.02, name: 'sfx.pre' }]),
    makeClip('death', [
      { kind: 'sound', time: 0.02, name: 'sfx.death' },
      { kind: 'vfx', time: 0.02, name: 'vfx.burst' },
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
    EventSourceCtor: class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    } as never,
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
  const giPath = worldChunkFile(0, 0, 'gi');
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
  // Real WebGL2 3D cone-trace probe: half-float vs forced RGBA8 capability fallback.
  const g3 = createThreeVoxelGiPass(giRenderer, 'high');
  const gl3 = giRenderer.getContext();
  const origGetExt = gl3.getExtension.bind(gl3);
  gl3.getExtension = (n: string) => (n === 'EXT_color_buffer_float' || n === 'EXT_color_buffer_half_float' ? null : origGetExt(n));
  const g8 = createThreeVoxelGiPass(giRenderer, 'high');
  gl3.getExtension = origGetExt;
  const cb = createVoxelGiBrick(0, 0, 0, 1, true);
  for (let z = 1; z <= 8; z += 1) for (let x = 1; x <= 8; x += 1) {
    const f = voxelGiCellIndex(x, 1, z); cb.opacity[f] = 1; cb.albedo.set([0.8, 0.78, 0.74], f * 3);
    if (z === 4 && x <= 4) for (let y = 2; y <= 6; y += 1) { const w = voxelGiCellIndex(x, y, z); cb.opacity[w] = 1; cb.albedo.set([0.75, 0.72, 0.7], w * 3); }
    if (x === 8) for (let y = 2; y <= 6; y += 1) { const w = voxelGiCellIndex(x, y, z); cb.opacity[w] = 1; cb.albedo.set([0.82, 0.78, 0.74], w * 3); }
  }
  const em = voxelGiCellIndex(2, 3, 2);
  cb.opacity[em] = 0.25; cb.shR[em * 4] = 16; cb.shG[em * 4] = 4.5; cb.shB[em * 4] = 0.6;
  const g3Slot = g3.uploadBrick(cb);
  const g8Slot = g8.uploadBrick(cb);
  const qGeo = new THREE.PlaneGeometry(2, 2);
  const qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const qRt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RGBAFormat });
  const samplePx = (m: THREE.ShaderMaterial, s: THREE.Scene) => {
    giRenderer.setRenderTarget(qRt); giRenderer.render(s, qCam);
    const out = new Float32Array(4); giRenderer.readRenderTargetPixels(qRt, 0, 0, 1, 1, out);
    giRenderer.setRenderTarget(null); m.dispose(); return out;
  };
  const sampleSlot = (pass: typeof g3, slot: number, px: number, py: number, pz: number) => {
    const uUv = new THREE.Vector2(((slot % 8) * 100 + py * 10 + px + 0.5) / 800, (Math.floor(slot / 8) * 10 + pz + 0.5) / 80);
    const m = new THREE.ShaderMaterial({
      uniforms: { uTex: { value: pass.getPackedTexture() }, uUv: { value: uUv }, uDec: { value: pass.getPackedRadianceDecode?.() ?? 1 } },
      vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
      fragmentShader: 'precision highp float; uniform sampler2D uTex; uniform vec2 uUv; uniform float uDec; void main(){vec4 c=texture2D(uTex,uUv);gl_FragColor=vec4(c.rgb*uDec,c.a);}',
    });
    return samplePx(m, new THREE.Scene().add(new THREE.Mesh(qGeo, m)));
  };
  const sampleSeed = (pass: typeof g3, px: number, py: number, pz: number) => {
    const o = pass.getVolumeDiagnostics().originBrick;
    const m = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { uTex: { value: pass.getTextures().shR }, uP: { value: new THREE.Vector3(-o[0]! * 8 + px - 1, -o[1]! * 8 + py - 1, -o[2]! * 8 + pz - 1) }, uDec: { value: pass.getPackedRadianceDecode?.() ?? 1 } },
      vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
      fragmentShader: 'precision highp float; precision highp sampler3D; uniform sampler3D uTex; uniform vec3 uP; uniform float uDec; out vec4 o; void main(){vec4 c=texelFetch(uTex,ivec3(uP),0);o=vec4(c.rgb*uDec,c.a);}',
    });
    return samplePx(m, new THREE.Scene().add(new THREE.Mesh(qGeo, m)));
  };
  const probeBounces = (pass: typeof g3, slot: number) => {
    pass.setBounceCount(0); pass.propagate(); const pB0 = sampleSlot(pass, slot, 3, 3, 6);
    pass.setBounceCount(1); pass.propagate(); const pB1 = sampleSlot(pass, slot, 3, 3, 6), pB1c = sampleSlot(pass, slot, 6, 3, 2);
    pass.setBounceCount(2); pass.propagate(); const pB2 = sampleSlot(pass, slot, 3, 3, 6), pWall = sampleSlot(pass, slot, 2, 3, 4);
    pass.setBounceCount(3); pass.propagate(); const pB3 = sampleSlot(pass, slot, 3, 3, 6);
    return { pB0, pB1, pB1c, pB2, pWall, pB3 };
  };
  const r3 = probeBounces(g3, g3Slot);
  const r8 = probeBounces(g8, g8Slot);
  const diag3 = g3.getVolumeDiagnostics();
  const diag8 = g8.getVolumeDiagnostics();
  const evicted3 = g3.evictBrick(0, 0, 0) && g3.activeBrickCount() === 0;
  const evicted8 = g8.evictBrick(0, 0, 0) && g8.activeBrickCount() === 0;
  // Controlled radiance sweep: [0, 1, 4, 16, 64] linear through seed and real MeshStandardMaterial receiver.
  const qTol = VOXEL_GI_MAX_RADIANCE / 255 / 2 + 0.05;
  const rGeo = new THREE.PlaneGeometry(4, 4);
  const rCam = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
  rCam.position.set(1.5, 2.5, 4); rCam.lookAt(1.5, 2.5, 1.0); rCam.updateMatrixWorld(true);
  const mkReceiver = (pass: typeof g3) => {
    const sc = new THREE.Scene();
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
    const mesh = new THREE.Mesh(rGeo, mat); mesh.position.set(1.5, 2.5, 1.0); sc.add(mesh);
    const ctrl = createPhase2FrameController({ root: sc, renderer: giRenderer, tier: 'high' });
    ctrl.registerVoxelGi(pass); pass.setBounceCount(0);
    return { sc, mat, ctrl };
  };
  const rv3 = mkReceiver(g3), rv8 = mkReceiver(g8);
  const rgba8SweepDeltas: [number, number, number, number, number][] = [];
  let rgba8SweepOk = true;
  const runRx = async (rv: typeof rv3, pass: typeof g3, buf: Uint8Array) => {
    rv.ctrl.onChunkCommit({ key: '0_0', cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], root: rv.sc, meta: { cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [8, 8, 8], giBinPath: giPath, giBrickCount: 1 }, worldMatrix: new THREE.Matrix4(), giBinPath: giPath, readBytes: async () => buf });
    await rv.ctrl.whenGiSettled(rv.sc);
    const sd = sampleSeed(pass, 2, 3, 2)[0]!;
    giRenderer.setRenderTarget(qRt); giRenderer.render(rv.sc, rCam);
    const px = new Float32Array(4); giRenderer.readRenderTargetPixels(qRt, 0, 0, 1, 1, px);
    giRenderer.setRenderTarget(null); return [sd, px[0]!] as const;
  };
  for (const v of [0, 1, 4, 16, 64]) {
    const rb = createVoxelGiBrick(0, 0, 0, 1, true);
    rb.shR[em * 4] = v / LPV_COS_C0;
    const buf = encodeVoxelGiPayload(0, 0, [rb]);
    const [s3, x3] = await runRx(rv3, g3, buf);
    const [s8, x8] = await runRx(rv8, g8, buf);
    rgba8SweepDeltas.push([v, Number(s3.toFixed(4)), Number(s8.toFixed(4)), Number(x3.toFixed(4)), Number(x8.toFixed(4))]);
    if (Math.abs(s8 - s3) > qTol || Math.abs(x8 - x3) > qTol || Math.abs(s3 - v) > 0.1 || Math.abs(x3 - v) > 0.1) rgba8SweepOk = false;
  }
  qRt.dispose(); qGeo.dispose(); rGeo.dispose(); rv3.mat.dispose(); rv8.mat.dispose(); rv3.ctrl.dispose(); rv8.ctrl.dispose();
  const gi3dCheck = {
    glErr: giRenderer.getContext().getError(),
    withinCeiling: diag3.estimatedBytes > 0 && diag3.estimatedBytes <= diag3.byteCeiling,
    b0Zero: r3.pB0[0]! < 1e-4 && r3.pB0[1]! < 1e-4 && r3.pB0[2]! < 1e-4,
    b1Blocked: r3.pB1[0]! < 1e-4 && r3.pB1[1]! < 1e-4 && r3.pB1[2]! < 1e-4,
    b1CorridorLit: r3.pB1c[0]! > 0.1 && r3.pB1c[0]! > r3.pB1c[2]!,
    b2CornerLit: r3.pB2[0]! > 0 && r3.pB2[0]! > r3.pB2[2]!,
    b3Grows: r3.pB3[0]! > r3.pB2[0]!,
    wallZero: r3.pWall[0]! < 1e-5 && r3.pWall[3]! < 1e-5,
    finite: [...r3.pB0, ...r3.pB1, ...r3.pB1c, ...r3.pB2, ...r3.pB3, ...r3.pWall, ...r8.pB0, ...r8.pB1, ...r8.pB1c, ...r8.pB2, ...r8.pB3, ...r8.pWall].every((v) => Number.isFinite(v) && v >= 0),
    evicted: evicted3,
    rgba8Format: diag8.format,
    rgba8WithinCeiling: diag8.estimatedBytes > 0 && diag8.estimatedBytes <= diag8.byteCeiling,
    rgba8BudgetUnchanged: diag8.estimatedBytes < diag3.estimatedBytes,
    rgba8BounceOk: r8.pB0[0]! < 1e-4 && r8.pB1[0]! < 1e-4 && r8.pB1c[0]! > 0.1 && r8.pB1c[0]! > r8.pB1c[2]! && r8.pB3[0]! >= r8.pB2[0]! && r8.pWall[0]! < 1e-5 && r8.pWall[3]! < 1e-5 && [r8.pB0, r8.pB1, r8.pB1c, r8.pB2, r8.pB3, r8.pWall].every((p, i) => Math.abs(p[0]! - [r3.pB0, r3.pB1, r3.pB1c, r3.pB2, r3.pB3, r3.pWall][i]![0]!) <= qTol),
    rgba8Evicted: evicted8,
    rgba8SweepOk,
    rgba8SweepDeltas,
  };
  g3.dispose();
  g8.dispose();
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
    path.resolve(__dirname, '../support'),
  );
  assert.ok(audio.oneshotRms > 0.1, `first oneshot audible: ${audio.oneshotRms}`);
  assert.ok(audio.gapRms < 1e-4, `silent between oneshots: ${audio.gapRms}`);
  assert.ok(audio.secondShotRms > 0.1, `pooled second oneshot audible: ${audio.secondShotRms}`);
  assert.equal(audio.hitFetches, 1, 'oneshot fetched & decoded once');
  assert.deepEqual(audio.soundStatsAfterOneshot, {
    created: 1,
    active: 0,
    pooled: 1,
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
    assert.equal(row.activeAfter, 1, `${row.key}: only live control active`);
    assert.equal(row.pooledAfter, after ? 1 : 0, `${row.key}: pool state matches order`);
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
  assert.equal(
    audio.gi3dCheck.rgba8SweepOk,
    true,
    JSON.stringify(audio.gi3dCheck.rgba8SweepDeltas),
  );
  assert.deepEqual(
    { ...audio.gi3dCheck, rgba8SweepDeltas: undefined },
    {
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
      rgba8WithinCeiling: true,
      rgba8BudgetUnchanged: true,
      rgba8BounceOk: true,
      rgba8Evicted: true,
      rgba8SweepOk: true,
      rgba8SweepDeltas: undefined,
    },
  );
  console.log('sdkruntime: templates, hitzones, crowds, and 48kHz OfflineAudioContext verified');
};

registerTest(runAll());
