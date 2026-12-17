import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { AshfoxCrowdHandle, AshfoxCrowdOptions } from '../../../library/sdk/three/core/types';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk, type GameSoundVariant } from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
type Vec3 = readonly [number, number, number];

const variant = (id: string, file: string, loop: boolean, stream: boolean): GameSoundVariant => ({
  id,
  file,
  durationSeconds: loop ? 8 : 0.25,
  sampleRate: 48000,
  channels: 1,
  frames: loop ? 384000 : 12000,
  playback: loop ? { kind: 'loop', startFrame: 0, endFrame: 384000 } : { kind: 'oneshot' },
  stream,
});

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

const loadSdk = (): {
  createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime;
} => {
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(
    mod.exports,
    createRequire(path.join(REPO_ROOT, 'package.json')),
    mod,
  );
  return mod.exports as {
    createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime;
  };
};

interface Actor {
  root: THREE.Object3D;
  getHitZone(c: unknown): { id: string } | undefined;
  play(clip: string): THREE.AnimationAction | null;
  setDamageState(s: string): Promise<void>;
  dispose(): void;
}
interface Stats {
  templates: number;
  sounds: { created: number; active: number; pooled: number };
  vfx: { active: number; pooled: number };
}
interface Instanced {
  meshes: THREE.InstancedMesh[];
  drawCalls: number;
  root: THREE.Group;
  setTransform(i: number, p: Vec3, r?: Vec3, s?: Vec3): void;
  commit(): void;
  dispose(): void;
}
interface Runtime {
  createCrowd(id: string, count: number, opts: AshfoxCrowdOptions): Promise<AshfoxCrowdHandle>;
  spawn(id: string, opts?: Record<string, unknown>): Promise<Actor>;
  spawnInstanced(id: string, count: number): Promise<Instanced>;
  update(dt: number): void;
  getStats(): Stats;
  dispose(): void;
}

const makeKnight = () => {
  const scene = new THREE.Group();
  scene.name = 'knight';
  const spine = new THREE.Bone();
  spine.name = 'spine';
  spine.position.set(0, 1, 0);
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const count = geometry.attributes.position!.count;
  geometry.setAttribute(
    'skinIndex',
    new THREE.Uint16BufferAttribute(new Array(count * 4).fill(0), 4),
  );
  geometry.setAttribute(
    'skinWeight',
    new THREE.Float32BufferAttribute(
      new Array(count * 4).fill(0).map((_, i) => (i % 4 === 0 ? 1 : 0)),
      4,
    ),
  );
  const skinned = new THREE.SkinnedMesh(
    geometry,
    new THREE.MeshStandardMaterial({ map: new THREE.Texture() }),
  );
  skinned.name = 'body';
  skinned.add(spine);
  skinned.bind(new THREE.Skeleton([spine]));
  const shield = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 0.1), new THREE.MeshStandardMaterial());
  shield.name = 'shield_LOD0';
  shield.userData.ashfoxTier = 0;
  shield.position.set(0.5, 1, 0);
  const shieldFar = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 0.1),
    new THREE.MeshStandardMaterial(),
  );
  shieldFar.name = 'shield_LOD1';
  shieldFar.userData.ashfoxTier = 1;
  scene.add(skinned, shield, shieldFar);
  const attack = new THREE.AnimationClip('attack', 1, []);
  return { scene, animations: [attack], skinned, spine, shield };
};

const makeBurst = () => {
  const scene = new THREE.Group();
  for (const id of ['spark', 'flash']) {
    const material = new THREE.MeshBasicMaterial();
    material.userData = {
      ashfoxBlendMode: 'additive',
      ashfoxEffect: {
        count: 0,
        width: 4,
        pixels: [0, 0.3, 2, 0, 1, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0],
      },
    };
    const layer = new THREE.Mesh(new THREE.PlaneGeometry(), material);
    layer.name = id;
    scene.add(layer);
  }
  return { scene, animations: [new THREE.AnimationClip('burst', 0.3, [])] };
};

const checkCrowdDrawCalls = async (runtime: Runtime) => {
  const crowd = await runtime.createCrowd('crowd.knight', 4, {
    world: dryWorld,
    batBuffer: new Uint16Array(12),
  });
  const calls = crowd.drawCalls;
  assert.ok(calls > 0);
  crowd.setCount(0);
  assert.equal(crowd.count, 0);
  assert.equal(crowd.drawCalls, 0);
  crowd.setCount(2);
  assert.equal(crowd.drawCalls, calls);
  crowd.root.visible = false;
  assert.equal(crowd.drawCalls, 0);
  crowd.root.visible = true;
  const mesh = crowd.meshes[0]!;
  mesh.visible = false;
  assert.equal(crowd.drawCalls, calls - 1);
  mesh.visible = true;
  mesh.geometry.setDrawRange(0, 0);
  assert.equal(crowd.drawCalls, calls - 1);
  mesh.geometry.setDrawRange(0, Infinity);
  assert.equal(crowd.drawCalls, calls);
  crowd.dispose();
  assert.equal(crowd.drawCalls, 0);
  assert.equal(crowd.root.parent, null);
};

// 1. Pure scene/template/hitzone/damage/VFX/instancing checks in Node.
const runSceneChecks = async (): Promise<void> => {
  const sdk = loadSdk();
  const knight = makeKnight();
  const damaged = makeKnight();
  const burst = makeBurst();
  const loads = new Map<string, number>();
  let failNext = true;
  const loader = {
    setMeshoptDecoder: () => loader,
    loadAsync: async (url: string) => {
      loads.set(url, (loads.get(url) ?? 0) + 1);
      if (url.includes('burst')) return burst;
      if (url.includes('damaged')) return damaged;
      if (failNext) {
        failNext = false;
        throw new Error('transient');
      }
      return knight;
    },
  };
  const scene = new THREE.Scene();
  let spawnedVfx = 0;
  let resolveVfxBatch!: () => void;
  const vfxBatchReady = new Promise<void>((resolve) => {
    resolveVfxBatch = resolve;
  });
  const runtime = sdk.createAshfoxRuntime({
    scene,
    manifest: gameWireFixture(MANIFEST.assets),
    loader,
    onVfxSpawn: () => {
      spawnedVfx += 1;
      if (spawnedVfx === 3) resolveVfxBatch();
    },
  });
  await assert.rejects(runtime.spawn('crowd.knight', { world: dryWorld }), /transient/);
  const actors = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      runtime.spawn('crowd.knight', { world: dryWorld, position: [i, 0, 0] }),
    ),
  );
  assert.equal(loads.get('models/knight.glb'), 2, '1 failed + 1 shared load for 8 spawns');
  assert.equal(runtime.getStats().templates, 1);
  const bodies = actors.map((a) => a.root.getObjectByName('body') as THREE.SkinnedMesh);
  for (const body of bodies) {
    assert.notEqual(body, knight.skinned);
    assert.equal(body.geometry, knight.skinned.geometry);
    assert.equal(body.material, knight.skinned.material);
    assert.notEqual(body.skeleton.bones[0]!, knight.spine);
    assert.equal(body.skeleton.boneInverses, knight.skinned.skeleton.boneInverses);
  }
  const hitTarget = actors[0]!;
  hitTarget.root.updateWorldMatrix(true, true);
  assert.equal(hitTarget.getHitZone({ point: new THREE.Vector3(0, 1.5, 0) })?.id, 'head');
  assert.equal(hitTarget.getHitZone({ point: [0, 0.3, 0] })?.id, 'body');
  assert.equal(hitTarget.getHitZone({ point: [9, 9, 9] }), undefined);

  await actors[4]!.setDamageState('damaged');
  await actors[5]!.setDamageState('damaged');
  assert.equal(loads.get('models/knight_damaged.glb'), 1);
  await actors[4]!.setDamageState('intact');
  assert.equal(
    (actors[4]!.root.getObjectByName('body') as THREE.SkinnedMesh).geometry,
    knight.skinned.geometry,
  );

  const vfxCue = new THREE.AnimationClip('vfx', 1, []);
  vfxCue.userData = {
    ashfoxCues: [{ kind: 'vfx', time: 0.05, name: 'vfx.burst' }],
  };
  knight.animations.push(vfxCue);
  for (const a of [actors[0]!, actors[6]!, actors[7]!]) a.play('vfx');
  runtime.update(0.1);
  const vfxSettled = await Promise.race([
    vfxBatchReady.then(() => true),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
  ]);
  assert.ok(vfxSettled, `Expected 3 VFX cues to spawn before next turn, got ${spawnedVfx}`);
  assert.equal(loads.get('vfx/burst.glb'), 1);
  assert.equal(runtime.getStats().vfx.active, 3);
  let effectLayers = 0;
  scene.traverse((o) => {
    if (
      o instanceof THREE.Mesh &&
      o.geometry instanceof THREE.InstancedBufferGeometry &&
      o.material.userData.ashfoxEffect
    ) {
      assert.equal(o.frustumCulled, false);
      effectLayers += 1;
    }
  });
  assert.equal(effectLayers, 6);
  runtime.update(0.5);
  assert.deepEqual(runtime.getStats().vfx, { active: 0, pooled: 3 });

  const crowd = await runtime.spawnInstanced('crowd.knight', 500);
  assert.equal(crowd.drawCalls, 2);
  assert.equal(crowd.meshes[1]!.count, 500);
  crowd.setTransform(7, [3, 0, 4], [0, Math.PI, 0]);
  crowd.commit();
  const m = new THREE.Matrix4();
  crowd.meshes[1]!.getMatrixAt(7, m);
  const pos = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(Math.abs(pos.x - 2.5) < 1e-6 && Math.abs(pos.y - 1) < 1e-6);
  crowd.dispose();
  await checkCrowdDrawCalls(runtime);

  let disposedGeometries = 0;
  knight.skinned.geometry.addEventListener('dispose', () => (disposedGeometries += 1));
  runtime.dispose();
  assert.equal(runtime.getStats().templates, 0);
  assert.equal(disposedGeometries, 1);
};

// 2. Real 48 kHz OfflineAudioContext execution of the generated runtime sound pool.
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
  await runSceneChecks();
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
