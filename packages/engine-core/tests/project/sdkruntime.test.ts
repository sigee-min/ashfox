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
      id: 'sfx.hit',
      kind: 'sound',
      codec: 'wav',
      variants: [variant('a', 'audio/hit.wav', false, false)],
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
}

const AUDIO_BROWSER_SCRIPT = `
import * as THREE from 'three';
import { encodeWav } from '../../../audio-core/src/wav';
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
  console.log('sdkruntime: templates, hitzones, crowds, and 48kHz OfflineAudioContext verified');
};

registerTest(runAll());
