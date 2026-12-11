import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk, type GameSoundVariant } from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

// Behavioural checks for the generated web runtime SDK: shared templates,
// pooled audio, allocation-free hit tests, VFX pooling and instancing.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
type Vec3 = readonly [number, number, number];

const variant = (id: string, file: string, loop: boolean, stream: boolean): GameSoundVariant => ({
  id,
  file,
  durationSeconds: loop ? 8 : 0.5,
  sampleRate: 48000,
  channels: 2,
  frames: loop ? 384000 : 24000,
  playback: loop ? { kind: 'loop', startFrame: 0, endFrame: 384000 } : { kind: 'oneshot' },
  stream,
});

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    {
      id: 'crowd.knight',
      kind: 'model',
      model: 'models/knight.glb',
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
    { id: 'vfx.burst', kind: 'vfx', model: 'vfx/burst.glb', loop: 'once', durationSeconds: 0.5 },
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
const fnBody = (name: string): string => {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start));
};

// 1. Source-level guarantees for the hot paths.
{
  assert.match(source, /const HIT_SCRATCH = new THREE\.Vector3\(\);/);
  assert.match(source, /HITZONES_BY_PRIORITY = new WeakMap/);
  const hit = fnBody('matchHitZone');
  assert.doesNotMatch(hit, /new THREE\.Vector3|\[\.\.\.hitzones\]|\.sort\(|\.filter\(/);
  const vfx = fnBody('createVfxService');
  assert.doesNotMatch(vfx, /splice/);
  assert.match(vfx, /activeVfx\.pop\(\)!;\s+if \(last !== inst\) activeVfx\[index\] = last;/);
  assert.match(fnBody('cloneAshfoxScene'), /dst\.bind\(skeleton, src\.bindMatrix\)/);
  assert.match(source, /readonly stream: boolean;\s+readonly codec\?: 'ogg';/);
  assert.match(source, /setMediaElementSource\(el\)/);
  assert.match(source, /loadBuffer\(url, !variant\.stream\)/);
  assert.doesNotMatch(source, /new THREE\.PositionalAudio\(opts\.audioListener\)/);
}

const loadSdk = (): { createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime } => {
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
  return mod.exports as { createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime };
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
  spawn(id: string, opts?: Record<string, unknown>): Promise<Actor>;
  spawnInstanced(id: string, count: number): Promise<Instanced>;
  update(dt: number): void;
  getStats(): Stats;
  dispose(): void;
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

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
  attack.userData = { ashfoxCues: [{ kind: 'sound', time: 0.05, name: 'sfx.hit' }] };
  const burn = new THREE.AnimationClip('burn', 1, []);
  burn.userData = { ashfoxCues: [{ kind: 'sound', time: 0.05, name: 'sfx.fire' }] };
  const ambient = new THREE.AnimationClip('ambient', 1, []);
  ambient.userData = { ashfoxCues: [{ kind: 'sound', time: 0.05, name: 'sfx.ambience' }] };
  return { scene, animations: [attack, burn, ambient], skinned, spine, shield };
};

const makeBurst = () => {
  const scene = new THREE.Group();
  const chunk = new THREE.SkinnedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  const bone = new THREE.Bone();
  chunk.add(bone);
  chunk.bind(new THREE.Skeleton([bone]));
  chunk.userData = { ashfoxKind: 'vfx_burst_skin' };
  scene.add(chunk);
  const frames = chunk.clone();
  frames.userData = { ashfoxKind: 'vfx_frame_skin' };
  scene.add(frames);
  return { scene, animations: [new THREE.AnimationClip('burst', 0.3, [])] };
};

const createFakeAudio = () => {
  const counters = {
    gains: 0,
    sources: [] as FakeSource[],
    media: 0,
    decodes: 0,
    fetches: new Map<string, number>(),
  };
  const param = () => ({
    value: 0,
    setTargetAtTime() {},
    setValueAtTime() {},
    linearRampToValueAtTime() {},
  });
  const node = () => {
    const links = new Set<unknown>();
    return {
      links,
      connect: (n: unknown) => (links.add(n), n),
      disconnect: (n?: unknown) => (n === undefined ? links.clear() : links.delete(n), undefined),
    };
  };
  type FakeSource = ReturnType<typeof node> & { onended: (() => void) | null; stopped: boolean };
  const gains: ReturnType<typeof node>[] = [];
  const context = {
    currentTime: 0,
    createGain: () => {
      counters.gains += 1;
      const g = { ...node(), gain: param() };
      gains.push(g);
      return g;
    },
    createPanner: () => ({
      ...node(),
      positionX: param(),
      positionY: param(),
      positionZ: param(),
      orientationX: param(),
      orientationY: param(),
      orientationZ: param(),
    }),
    createBufferSource: () => {
      const s: FakeSource & Record<string, unknown> = {
        ...node(),
        onended: null,
        stopped: false,
        start() {},
        stop() {
          s.stopped = true;
        },
        detune: param(),
        playbackRate: param(),
      };
      counters.sources.push(s);
      return s;
    },
    createMediaElementSource: () => ((counters.media += 1), node()),
  };
  const listener = { context, getInput: () => node(), timeDelta: 0 };
  const fetchFn = async (url: string) => {
    counters.fetches.set(url, (counters.fetches.get(url) ?? 0) + 1);
    return new Response(new Uint8Array(8), { status: 200 });
  };
  const decodeAudio = async () => ((counters.decodes += 1), { duration: 1 });
  const elements: Array<{ src: string; paused: boolean; loop: boolean; fire(type: string): void }> =
    [];
  const createMediaElement = (url: string) => {
    const handlers = new Map<string, Array<() => void>>();
    const el = {
      src: url,
      paused: true,
      loop: false,
      currentTime: 0,
      play: () => ((el.paused = false), Promise.resolve()),
      pause: () => void (el.paused = true),
      load() {},
      removeAttribute: (name: string) => void (name === 'src' && (el.src = '')),
      addEventListener: (type: string, cb: () => void) =>
        handlers.set(type, [...(handlers.get(type) ?? []), cb]),
      fire: (type: string) => (handlers.get(type) ?? []).forEach((cb) => cb()),
    };
    elements.push(el);
    return el;
  };
  return { counters, gains, listener, fetchFn, decodeAudio, createMediaElement, elements };
};

const countAudio = (root: THREE.Object3D): number => {
  let n = 0;
  root.traverse((o) => {
    if (o.type === 'Audio') n += 1;
  });
  return n;
};

const runRuntimeChecks = async (): Promise<void> => {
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
  const audio = createFakeAudio();
  const scene = new THREE.Scene();
  const runtime = sdk.createAshfoxRuntime({
    scene,
    manifest: gameWireFixture(MANIFEST.assets),
    loader,
    audioListener: audio.listener,
    fetchFn: audio.fetchFn,
    decodeAudio: audio.decodeAudio,
    createMediaElement: audio.createMediaElement,
  });
  // 2. A failed template load is not cached; the next spawn retries.
  await assert.rejects(runtime.spawn('crowd.knight', { world: dryWorld }), /transient/);
  const actors = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      runtime.spawn('crowd.knight', { world: dryWorld, position: [i, 0, 0] }),
    ),
  );
  assert.equal(
    loads.get('models/knight.glb'),
    2,
    '1 failed + 1 shared load for 8 concurrent spawns',
  );
  assert.equal(runtime.getStats().templates, 1);
  const bodies = actors.map((a) => a.root.getObjectByName('body') as THREE.SkinnedMesh);
  assert.equal(new Set(actors.map((a) => a.root)).size, 8);
  for (const body of bodies) {
    assert.notEqual(body, knight.skinned);
    assert.equal(body.geometry, knight.skinned.geometry, 'geometry shared across spawns');
    assert.equal(body.material, knight.skinned.material, 'material (and its textures) shared');
    const bone = body.skeleton.bones[0]!;
    assert.notEqual(bone, knight.spine, 'skeleton rebound to the cloned bones');
    let inside = false;
    body.traverseAncestors((o) => (inside ||= o === actors[bodies.indexOf(body)]!.root));
    assert.ok(inside);
    assert.equal(body.skeleton.boneInverses, knight.skinned.skeleton.boneInverses);
  }
  assert.equal(
    actors[0]!.play('attack')?.getClip(),
    knight.animations[0],
    'clips come from the template',
  );

  // 3. Hit tests are allocation-free, prioritised, and stable across calls.
  const point = new THREE.Vector3(0, 1.5, 0);
  const hitTarget = actors[0]!;
  hitTarget.root.updateWorldMatrix(true, true);
  for (let i = 0; i < 3; i += 1) assert.equal(hitTarget.getHitZone({ point })?.id, 'head');
  assert.equal(hitTarget.getHitZone({ point: [0, 0.3, 0] })?.id, 'body');
  assert.equal(hitTarget.getHitZone({ point: [9, 9, 9] }), undefined);

  // 4. One-shots decode once and return to the pool on end.
  runtime.update(0.1);
  await flush();
  assert.equal(audio.counters.decodes, 1);
  assert.equal(runtime.getStats().sounds.active, 1);
  audio.counters.sources.at(-1)!.onended!();
  assert.deepEqual(runtime.getStats().sounds, { created: 1, active: 0, pooled: 1 });
  for (let i = 0; i < 4; i += 1) {
    actors[0]!.play('attack');
    runtime.update(0.1);
    await flush();
    audio.counters.sources.at(-1)!.onended!();
  }
  assert.deepEqual(
    runtime.getStats().sounds,
    { created: 1, active: 0, pooled: 1 },
    '5 plays reuse 1 node',
  );
  assert.equal(audio.counters.decodes, 1);
  assert.equal(audio.counters.fetches.get('audio/hit.wav'), 1);
  assert.equal(countAudio(scene), 0, 'finished one-shots are detached');

  // 5. Owned loops stop and detach on actor dispose; late loads after dispose never start.
  actors[1]!.play('burn');
  runtime.update(0.1);
  await flush();
  assert.equal(runtime.getStats().sounds.active, 1);
  const loopEl = audio.elements.at(-1)!;
  actors[1]!.dispose();
  assert.ok(loopEl.paused);
  assert.equal(runtime.getStats().sounds.active, 0);
  actors[2]!.play('burn');
  runtime.update(0.1);
  actors[2]!.dispose();
  await flush();
  assert.equal(runtime.getStats().sounds.active, 0, 'loop requested before dispose never leaks');

  // 6. Streamed variants use a media element source (no decode, no cache).
  const decodesBeforeStream = audio.counters.decodes;
  const mediaBeforeStream = audio.counters.media;
  actors[3]!.play('ambient');
  runtime.update(0.1);
  await flush();
  assert.equal(audio.counters.media, mediaBeforeStream + 1);
  assert.equal(audio.counters.decodes, decodesBeforeStream, 'streamed never decoded');
  assert.ok(audio.elements.at(-1)!.loop && !audio.elements.at(-1)!.paused);

  // 7. Damage swaps and VFX reuse cached templates; burst skins are never culled.
  await actors[4]!.setDamageState('damaged');
  await actors[5]!.setDamageState('damaged');
  assert.equal(loads.get('models/knight_damaged.glb'), 1);
  const swappedBody = actors[4]!.root.getObjectByName('body') as THREE.SkinnedMesh;
  assert.equal(swappedBody.geometry, damaged.skinned.geometry);
  assert.notEqual(swappedBody, damaged.skinned);
  const vfxCue = new THREE.AnimationClip('vfx', 1, []);
  vfxCue.userData = { ashfoxCues: [{ kind: 'vfx', time: 0.05, name: 'vfx.burst' }] };
  knight.animations.push(vfxCue);
  for (const a of [actors[0]!, actors[6]!, actors[7]!]) a.play('vfx');
  runtime.update(0.1);
  await flush();
  assert.equal(loads.get('vfx/burst.glb'), 1, '3 concurrent VFX spawns share 1 load');
  assert.equal(runtime.getStats().vfx.active, 3);
  let [culled, skinnedVfx] = [0, 0];
  scene.traverse((o) => {
    const kind = o.userData.ashfoxKind;
    if (!(o as THREE.SkinnedMesh).isSkinnedMesh || !String(kind).startsWith('vfx_')) return;
    skinnedVfx += 1;
    if (o.frustumCulled) culled += 1;
  });
  assert.equal(skinnedVfx, 6, 'burst and frame skins of 3 spawns are present');
  assert.equal(culled, 0);
  runtime.update(0.5);
  assert.deepEqual(runtime.getStats().vfx, { active: 0, pooled: 3 });

  // 8. Instanced crowds: one draw per template mesh, shared resources, LOD tiers > 0 skipped.
  // Skinned meshes are instanced in their bind pose so animated models render whole.
  const crowd = await runtime.spawnInstanced('crowd.knight', 500);
  assert.equal(crowd.drawCalls, 2, 'skinned body and static shield; secondary LOD tiers skipped');
  assert.equal(crowd.meshes[0]!.geometry, knight.skinned.geometry);
  assert.equal((crowd.meshes[0] as unknown as THREE.SkinnedMesh).isSkinnedMesh, undefined);
  assert.equal(crowd.meshes[1]!.geometry, knight.shield.geometry);
  assert.equal(crowd.meshes[1]!.count, 500);
  crowd.setTransform(7, [3, 0, 4], [0, Math.PI, 0]);
  crowd.commit();
  const m = new THREE.Matrix4();
  crowd.meshes[1]!.getMatrixAt(7, m);
  const pos = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(
    Math.abs(pos.x - 2.5) < 1e-6 && Math.abs(pos.y - 1) < 1e-6 && Math.abs(pos.z - 4) < 1e-6,
  );
  assert.equal(loads.get('models/knight.glb'), 2, 'instancing reuses the cached template');
  crowd.dispose();
  assert.equal(crowd.root.parent, null);

  // 9. Runtime dispose releases every audio node, instanced crowd, and GPU resource.
  const crowd2 = await runtime.spawnInstanced('crowd.knight', 8);
  let disposedGeometries = 0;
  knight.skinned.geometry.addEventListener('dispose', () => (disposedGeometries += 1));
  runtime.dispose();
  assert.equal(crowd2.root.parent, null);
  assert.equal(crowd2.meshes.length, 0);
  assert.equal(runtime.getStats().sounds.active, 0);
  assert.equal(runtime.getStats().templates, 0);
  assert.equal(countAudio(scene), 0);
  assert.equal(audio.elements[0]!.paused, true);
  assert.equal(audio.elements[0]!.src, '');
  assert.ok(
    audio.gains.every((g) => g.links.size === 0),
    'audio detached',
  );
  assert.equal(disposedGeometries, 1);
};

const pending = runRuntimeChecks();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
