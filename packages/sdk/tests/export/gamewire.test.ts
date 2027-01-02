import { VoxelRuntime } from '../../../library/sdk/three/core/voxel/runtime';
import { VOXEL_BUDGET } from '../../../library/sdk/three/core/voxel/operations';
import { voxelInput } from '../../../library/sdk/spec/voxelRecords';
import { skyValue } from '../../../engine-core/src/compiler/structure/mesh/lighting';
import { testStructureCatalog } from '../../../engine-core/tests/support/look';
import { installedSimulationModule } from '../../../library/sdk/spec/simulation';
import { installTestPoseModule } from '../support/pose';
import { Combat, impactControls } from '../../../library/sdk/three/examples/gameplay/combat';
import { GameplayView } from '../../../library/sdk/three/examples/gameplay/view';
import { PlayerInput } from '../../../library/sdk/three/examples/gameplay/view/input';
import { CapsuleMotor, CapsuleMotion } from '../../../library/sdk/three/examples/gameplay/control';
import {
  Navigation,
  NavigationCrowd,
} from '../../../library/sdk/three/examples/gameplay/navigation';
import { Mounts } from '../../../library/sdk/three/examples/gameplay/mount';
import type { MountBody, MountPort } from '../../../library/sdk/three/examples/spec/gameplay/mount';
import { InputFocus } from '../../../library/sdk/three/examples/ux/focus';
import { type GridFrame } from '../../../library/sdk/three/examples/ux/grid';
import { Feedback } from '../../../library/sdk/three/examples/ux/feedback';
import {
  ContainerPair,
  CraftQueue,
  HoldSelector,
} from '../../../library/sdk/three/examples/ux/workflows';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  generateRuntimeSdk,
  compileStructureUnits,
  parseStructureSource,
} from '../../../engine-core/src';
import { readGameAssetsManifest, readSpriteAtlas } from '../../../engine-core/src/sdk/gameManifest';
import { readGameAssetManifest, packGameSpriteAtlas } from '@ashfox/asset-build';
import { encodePackPng } from '../../../asset-build/src/packs/game/raster';
import { createAshfoxRuntime } from '../../../library/sdk/three/adapters/v185';
import { SpatialWorld } from '../../../library/sdk/three/core/spatial/world';
import * as regionalSpec from '../../../library/sdk/spec/regionalIndex';
import { answerRegionalCase } from '../../../library/sdk/spec/regionalMovement';
import {
  querySpatial,
  readSpatial,
  spatialSockets,
  type SpatialHit,
  type SpatialInstance,
} from '../../../library/sdk/spec/spatial';
import { regionalEnvironment } from '../../../library/sdk/three/core/spatial/regional';
import {
  measureAcousticRoom,
  roomObstruction,
  surfaceLight,
} from '../../../library/sdk/spec/acoustics';
import { worldClock } from '../../../library/sdk/spec/timeStages';
import vectors from '../../../library/sdk/spec/regionalVectors.json';
import { propagateBlockLight } from '../../../engine-core/src/lighting/voxelLight';
import { layerMips } from '../../../engine-core/src/export/targets/gltf/world/regional';
import { resolveImpact } from '../../../library/sdk/spec/impact';
import { worldModelBinding } from '../../../library/sdk/spec/lifeModels';
import { impactEventFixture } from '../../../engine-core/tests/support/impact/replay';
import {
  VALID,
  manifestCases,
  type ManifestCase,
} from '../../../engine-core/tests/support/gamecases';
import { gameWireFixture } from '../support/gamewire';
import { compiledManifests } from '../../../engine-core/tests/support/compiledwire';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { checkThreeWaterCompile } from '../../../engine-core/tests/support/nativewire/native';
import { GAME_WIRE_LIMITS, isStreamedSoundVariant } from '../../../library/sdk/spec/gameManifest';
import {
  decodeAshfoxSubSpans,
  pickAshfoxSubSpan,
} from '../../../library/sdk/three/core/worldSubQuery';

type Doc = Record<string, unknown>;
const MANIFEST_URL = 'https://fixture.invalid/manifest.json';

const withRuntime = async (
  fetchFn: typeof fetch,
  run: (runtime: ReturnType<typeof createAshfoxRuntime>, loads: () => number) => Promise<void>,
): Promise<void> => {
  let textureLoads = 0;
  const textureLoader = { loadAsync: async () => (textureLoads++, new THREE.Texture()) };
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn,
    textureLoader,
  });
  try {
    await run(runtime, () => textureLoads);
  } finally {
    runtime.dispose();
  }
};

const checkManifest = (doc: unknown, expected: unknown, label: string): void => {
  for (const [name, fn] of [
    ['spec', readGameAssetsManifest],
    ['pack', readGameAssetManifest],
  ] as const) {
    if (expected instanceof RegExp) assert.throws(() => fn(doc), expected, `${name}: ${label}`);
    else assert.deepEqual(fn(doc), expected, `${name}: ${label}`);
  }
};

{
  const walk = { id: 'stride', actions: ['walk'] };
  const lids = { id: 'blink', actions: ['ambient'] };
  const bind = (...clips: (typeof walk)[]) =>
    worldModelBinding('resident', ['walk'], [walk, ...clips], ['ambient']).actions;
  assert.deepEqual(bind(lids), { walk: 'stride', ambient: 'blink' });
  assert.deepEqual(bind(), { walk: 'stride' });
  assert.throws(() => bind(lids, lids), /ambiguous action ambient/);
}

const ATLAS = packGameSpriteAtlas([
  {
    id: 'ui.panel',
    sprite: 'ui.panel',
    width: 16,
    height: 16,
    sockets: {},
    hitboxes: [],
    png: encodePackPng(16, 16, new Uint8Array(16 * 16 * 4)),
    pivot: { x: 7.5, y: 9 },
    nineSlice: { left: 2, right: 2, top: 2, bottom: 2 },
  },
]).manifest!;
const atlasWith = (patch: Doc): Doc => ({ ...structuredClone(ATLAS), ...patch });
const frameWith = (patch: Doc): Doc =>
  atlasWith({ sprites: { 'ui.panel': { ...ATLAS.sprites['ui.panel'], ...patch } } });
const BAD_ATLASES: readonly (readonly [string, Doc, RegExp])[] = [
  ['format', atlasWith({ format: 'texture-packer' }), /atlas\.format is not a valid const/],
  ['version', atlasWith({ version: 2 }), /atlas\.version is not a valid const/],
  ['uvOrigin', atlasWith({ uvOrigin: 'bottom-left' }), /atlas\.uvOrigin is not a valid const/],
  ['unknown key', atlasWith({ trim: true }), /atlas has unknown field 'trim'/],
  ['out of bounds', frameWith({ packed: { x: 20, y: 0, w: 16, h: 16 } }), /outside the atlas/],
  ['nonfinite pivot', frameWith({ pivot: { x: Infinity, y: 0 } }), /pivot.x/],
  ['foreign reference', frameWith({ sprite: 'other' }), /foreign frame/],
  ['frame key', frameWith({ packed: { x: 0, y: 0, w: 16 } }), /missing required field 'h'/],
  [
    'nine-slice zero center',
    frameWith({ nineSlice: { left: 8, right: 8, top: 2, bottom: 2 } }),
    /nineSlice margins exceed sprite dimensions/,
  ],
  [
    'nine-slice negative',
    frameWith({ nineSlice: { left: -1, right: 2, top: 2, bottom: 2 } }),
    /nineSlice\.left is not a valid index/,
  ],
  [
    'nine-slice unknown field',
    frameWith({ nineSlice: { left: 2, right: 2, top: 2, bottom: 2, extra: 1 } }),
    /nineSlice has unknown field 'extra'/,
  ],
];

// 1. Public target contract rejects retired engines before emitting files.
{
  assert.throws(() => generateRuntimeSdk('unity'), /Unsupported SDK target "unity"/);
  assert.throws(() => generateRuntimeSdk('godot'), /Unsupported SDK target "godot"/);
  assert.throws(
    () =>
      readGameAssetsManifest(null, (m) => {
        throw new Error(`custom: ${m}`);
      }),
    /^Error: custom: manifest must/,
  );
  const doc = readSpriteAtlas(JSON.parse(JSON.stringify(ATLAS)) as unknown);
  assert.equal(doc.sprites['ui.panel']?.pivot.x, 7.5);
}

const testThreeRejectsBeforeLoading = async (): Promise<void> => {
  for (const [label, bad, pattern] of BAD_ATLASES) {
    await withRuntime(
      async (url) => new Response(JSON.stringify(String(url) === MANIFEST_URL ? VALID : bad)),
      async (runtime, loads) => {
        await assert.rejects(runtime.loadSpriteAtlas(), pattern, label);
        assert.equal(loads(), 0);
      },
    );
  }
};

const checkCompiledPack = async (
  runtime: ReturnType<typeof createAshfoxRuntime>,
  impactReads: () => number,
): Promise<void> => {
  const matrix = await runtime.loadImpacts();
  assert.equal(await runtime.loadImpacts(), matrix);
  assert.equal(impactReads(), 1);
  const hit = impactEventFixture({ speed: 4 });
  runtime.impacts.advance(10, 120, true);
  assert.equal(runtime.playImpact({ ...hit, attachment: 'root' }).status, 'unavailable');
  const once = runtime.playImpact(hit);
  assert.equal(once.status, 'wait');
  assert.equal(runtime.playImpact(hit).status, 'duplicate');
  runtime.impacts.advance(10);
  assert.ok('event' in once);
  const settings = { hitstop: true, shake: 1 };
  assert.equal(impactControls(once, settings).simulationScale, 0);
  assert.ok(impactControls(once, settings).offset.length() > 0);
  assert.equal(impactControls(once, { ...settings, reducedMotion: true }).offset.length(), 0);
  once.stop();
  assert.equal(impactControls(once, settings).simulationScale, 1);
  assert.equal(runtime.playImpact(hit).status, 'duplicate');
  const next = runtime.playImpact({ ...hit, generation: hit.generation + 1 });
  assert.equal(next.status, 'play');
  assert.equal(runtime.playImpact(hit).status, 'replaced');
  if ('stop' in next) next.stop();
  const burst = { ...hit, instance: 'burst', speed: 0 };
  for (let occurrence = 0; occurrence < 1024; occurrence++) {
    const handle = runtime.playImpact({ ...burst, occurrence });
    assert.ok('stop' in handle);
    if (occurrence !== 1) handle.stop();
  }
  assert.equal(runtime.playImpact({ ...burst, occurrence: 1024 }).status, 'unavailable');
  assert.equal(runtime.playImpact({ ...burst, occurrence: 0 }).status, 'duplicate');
  runtime.impacts.advance(13);
  assert.equal(runtime.playImpact({ ...burst, occurrence: 0 }).status, 'expired');
  assert.equal(
    runtime.playImpact({ ...hit, generation: hit.generation + 1, occurrence: 1 }).status,
    'expired',
  );
  for (let tick = 13; tick < 1038; tick++) {
    runtime.impacts.advance(tick + 2);
    const fresh = runtime.playImpact({ ...burst, tick, deadline: tick + 2 });
    assert.ok('stop' in fresh && fresh.status === 'play');
    fresh.stop();
  }
  assert.equal(runtime.playImpact({ ...burst, occurrence: 1, deadline: 1040 }).status, 'duplicate');
  runtime.impacts.advance(10);
  assert.equal(runtime.playImpact(burst).status, 'unavailable');
  for (const [surface, speed, gain] of [
    ['stone', 0, 0],
    ['stone', 2, 0.25],
    ['stone', 4, 0.5],
    ['wood', 7, 0],
  ] as const) {
    const { response } = resolveImpact(
      impactEventFixture({ surface, speed }),
      matrix.bindings,
      () => true,
    );
    assert.equal(response.sounds?.[0]?.gain ?? 0, gain);
    assert.equal(response.effect, gain ? 'fx.pulse' : null);
  }
  const atlas = await runtime.loadSpriteAtlas();
  const batch = atlas.createBatch(1);
  const start = batch.play(0, 'ui.panel#pulse');
  assert.equal(atlas.doc.sprites[start.frame]?.nineSlice?.left, 2);
  const step = batch.advance(0, 1.25);
  assert.equal(step.frame, 'ui.panel#lift');
  assert.equal(batch.advance(0, 1, 0).tick, 3);
  const seam = batch.advance(0, 0.25);
  assert.equal(seam.tick, 0);
  assert.equal(
    [...start.events, ...step.events, ...seam.events].map((e) => e.name).join(''),
    'abcdabcdabcda',
  );
  assert.deepEqual([...batch.seek(0, 2).events], []);
  const entry = atlas.doc.clips['ui.panel#entry']!;
  const events = [...entry.events, { name: 'end', offset: 3 }];
  for (const loop of ['loop', 'once'] as const) {
    Object.assign(atlas.doc.clips, { [loop]: { ...entry, events, loop } });
    readSpriteAtlas(atlas.doc);
    batch.play(0, loop);
    const names = (seconds: number) =>
      [...batch.advance(0, seconds).events].map((e) => e.name).join('');
    assert.equal(names(0.25), loop === 'loop' ? 'endstart' : 'end');
    assert.equal(names(0.5), loop === 'loop' ? 'endstartendstart' : '');
    assert.deepEqual([...batch.seek(0, 3).events], []);
    Reflect.deleteProperty(atlas.doc.clips, loop);
  }
  batch.dispose();
  const screen = atlas.createScreen(1);
  const panel = screen.put(0, 'ui.panel', { x: 3, y: 5, w: 37, h: 21, scale: 2 });
  assert.deepEqual(panel.content, { x: 10, y: 14, w: 66, h: 34 });
  assert.equal(panel.hit(79, 51), true);
  assert.equal(panel.hit(80, 51), false);
  const hot = { hover: true, selected: true };
  const lift = 'ui.panel#lift';
  panel.onMarker = () => assert.fail('unexpected marker');
  panel.input(hot);
  assert.equal(panel.frame('hover'), start.frame);
  assert.equal(panel.frame('selected'), lift);
  panel.input({ enabled: false });
  panel.input(hot);
  assert.equal(panel.frame('hover'), start.frame);
  panel.input({});
  delete panel.onMarker;
  panel.input(hot);
  assert.equal(panel.frame('hover'), lift);
  panel.input({ ...hot, reducedMotion: true });
  screen.advance(0.2);
  assert.equal(panel.frame('hover'), start.frame);
  assert.equal(panel.frame('selected'), lift);
  panel.input(hot);
  screen.advance(0.2);
  assert.equal(panel.frame('hover'), lift);
  const touch = { inside: true };
  assert.equal(panel.input(touch, 'press').captured, true);
  assert.equal(panel.input(touch, 'release').action, 'activate');
  assert.equal(panel.input(touch, 'release').action, undefined);
  for (const edge of ['cancel', undefined] as const) {
    panel.input(touch, 'press');
    assert.equal(panel.input({ enabled: !!edge }, edge).action, 'cancel');
    assert.equal(panel.frame(edge ? 'idle' : 'disabled'), lift);
  }
  panel.place({ x: 0, y: 0, w: 23, h: 31, clip: { x: 1, y: 2, w: 5, h: 6 } });
  assert.equal(panel.hit(6, 2), false);
  assert.equal(panel.hit(5, 2), true);
  panel.input(touch, 'press');
  panel.hide();
  assert.equal(panel.hit(5, 2), false);
  panel.place({ x: 0, y: 0, w: 23, h: 31 });
  panel.input({ enabled: false });
  assert.equal(panel.frame('disabled'), lift);
  assert.equal(panel.input(touch, 'release').action, undefined);
  Object.assign(atlas.doc.sprites[start.frame]!.sockets, {
    'bar:start': { x: 0, y: 1 },
    'bar:end': { x: 5, y: 1 },
    'bar:edge': { x: 6, y: 1 },
  });
  Object.assign(atlas.doc.sprites[lift]!.sockets, { 'bar:edge': { x: 3, y: 1 } });
  const gaugeClips = Object.fromEntries(
    ['value', 'trail', 'loss', 'gain'].map((state) => [
      state,
      {
        ...atlas.doc.clips['ui.panel#home'],
        bind: { state },
        frames: [
          { frame: start.frame, duration: 1 },
          { frame: lift, duration: 2 },
        ],
      },
    ]),
  );
  Object.assign(atlas.doc.clips, gaugeClips);
  const { width: w, height: h } = atlas.doc.sprites[start.frame]!;
  const gauge = screen.gauge(0, 'ui.panel', { x: 0, y: 0, w, h });
  for (const [value, max, live, trail] of [
    [104, 116, 5, 5],
    [66, 116, 3, 4],
    [21, 116, 1, 3],
    [49, 116, 3, 3],
    [19, 116, 1, 2],
    [88, 116, 5, 5],
    [88, 88, 6, 6],
    [0, 88, 0, 0],
  ] as const) {
    gauge.update(value, max, false, value === 0);
    screen.advance(0.125);
    assert.deepEqual([gauge.live, gauge.trail], [live, trail]);
  }
  screen.dispose();
  const origin = { x: 0, y: 0, w, h };
  for (const invalid of [{ x: 0.5 }, { scale: 0 }, { clip: { ...origin, w: -1 } }]) {
    const screens = [atlas.createScreen(1), atlas.createScreen(1)];
    const bars = screens.map((s) => s.gauge(0, 'ui.panel', origin));
    const compare = () => {
      const [actual, control] = screens.map(({ mesh: { geometry } }, i) => [
        bars[i]!.live,
        bars[i]!.trail,
        geometry.instanceCount,
        geometry.getAttribute('bounds').array,
      ]);
      assert.deepEqual(actual, control);
    };
    for (const value of [104, 66]) {
      for (const bar of bars) bar.update(value, 116);
      assert.throws(() => bars[0]!.update(21, 116, true), /one gauge binding for warning/);
      compare();
      for (const s of screens) s.advance(0.125);
      compare();
    }
    assert.deepEqual([bars[0]!.live, bars[0]!.trail], [3, 4]);
    for (const s of screens) s.advance(0.25);
    compare();
    for (const value of [6, 2]) {
      for (const bar of bars) bar.update(value, 6);
      compare();
      assert.throws(() => bars[0]!.place({ ...origin, ...invalid }), /Invalid screen rectangle/);
      compare();
    }
    for (const s of screens) s.advance(2 / 12);
    assert.equal(bars[0]!.trail, 4);
    compare();
    for (const bar of bars) bar.place({ ...origin, x: 12 });
    compare();
    for (const s of screens) s.dispose();
  }
  assert.equal(panel.hit(5, 2), false);
  const pulse = atlas.doc.clips['ui.panel#pulse'];
  Object.assign(atlas.doc.clips, { warning: { ...pulse, bind: { state: 'warning' } } });
  const warned = atlas.createScreen(1);
  const meter = warned.gauge(0, 'ui.panel', origin);
  meter.update(66, 116, true);
  warned.advance(0.125);
  assert.equal(warned.mesh.geometry.instanceCount, 4);
  warned.dispose();
  const clips = {
    ...gaugeClips,
    ...Object.fromEntries(
      ['hover', 'focused'].map((state) => [state, { ...pulse, bind: { state } }]),
    ),
  };
  const bound = { ...atlas, doc: readSpriteAtlas({ ...atlas.doc, clips }) };
  const box = { x: 0, y: 0, w: 23, h: 31 };
  for (const reverse of [false, true]) {
    const pair = bound.createScreen(3);
    const bar = pair.gauge(2, 'ui.panel', { x: 0, y: 0, w, h });
    const a = pair.put(0, 'ui.panel', box);
    const b = pair.put(1, 'ui.panel', box);
    const markers: string[] = [];
    a.onMarker = (_, name) => {
      if (name !== 'b') return;
      b.place({ ...box, x: 12 });
      bar.place({ x: 12, y: 0, w, h });
    };
    b.onMarker = (_, name) => markers.push(name);
    for (const sprite of reverse ? [b, a] : [a, b]) {
      sprite.input({});
      sprite.input({ hover: true });
    }
    bar.update(6, 6);
    bar.update(2, 6);
    pair.advance(2 / 12);
    assert.equal(bar.trail, 4);
    assert.equal(b.frame('hover'), step.frame);
    assert.equal(b.hit(5, 2), false);
    pair.advance(4 / 12);
    assert.equal(markers.join(''), 'abcda');
    pair.dispose();
  }
  for (const mode of ['zero', 'remove', 'hide', 'dispose', 'input', 'replace', 'play']) {
    const hud = bound.createScreen(1);
    const control = hud.put(0, 'ui.panel', box);
    control.input({}); // The first input settles a mounted control without markers.
    let current = control;
    const events: string[] = [];
    control.onMarker = (state, name) => {
      events.push(state[0] + name);
      if (mode === 'zero') return hud.remove(0);
      if (name !== 'b') return;
      if (mode === 'hide') control.hide();
      if (mode === 'dispose') hud.dispose();
      if (mode === 'remove') hud.remove(0);
      if (mode === 'input') control.input({});
      if (mode === 'replace') {
        current = hud.put(0, 'ui.panel', box);
        current.input({});
        current.input({ hover: true });
      }
    };
    control.input({ hover: true, focused: true });
    hud.advance(0.25);
    if (mode === 'replace') assert.equal(current.frame('hover'), start.frame);
    hud.advance(0.25);
    const ordinary = 'ha fa fb fc hb hc fd fa hd ha';
    const expected = mode === 'zero' ? 'ha' : mode === 'play' ? ordinary : 'ha fa fb';
    assert.equal(events.join(' '), expected, mode);
    assert.equal(current.hit(5, 2), ['input', 'replace', 'play'].includes(mode));
    if (mode === 'replace') assert.equal(current.frame('hover'), step.frame);
    hud.dispose();
  }
};

const checkManifestCase = async ({
  label,
  json,
  diagnostic,
  read,
}: ManifestCase): Promise<void> => {
  const doc: unknown = JSON.parse(json);
  checkManifest(doc, diagnostic ?? doc, label);
  let impactReads = 0;
  await withRuntime(
    async (url) => {
      if (String(url).endsWith('impacts.json')) impactReads++;
      return new Response(
        read && String(url) !== MANIFEST_URL
          ? new Uint8Array(read(new URL(String(url)).pathname.slice(1)))
          : json,
      );
    },
    async (runtime, loads) => {
      if (diagnostic)
        await assert.rejects(runtime.loadSprite('ui.panel'), diagnostic, `three: ${label}`);
      else if (read) {
        const manifest = await runtime.getManifest();
        assert.equal(impactReads, 0);
        assert.equal(Boolean(manifest.impacts), label.includes('wav'));
        if (manifest.impacts) await checkCompiledPack(runtime, () => impactReads);
        else await runtime.loadSpriteAtlas();
      } else {
        const sprite = await runtime.loadSprite('ui.panel');
        assert.equal(sprite.id, 'ui.panel', `three: ${label}`);
        assert.deepEqual(sprite.worldSize, label === 'dense sprite' ? [0.5, 0.5] : [1, 1]);
      }
      assert.equal(loads(), diagnostic ? 0 : 1, `three texture loads: ${label}`);
    },
  );
};

const RATE = GAME_WIRE_LIMITS.soundSampleRate;
const durationManifest = (samples: readonly (readonly [number, number])[]) => {
  const variants = samples.map(([frames, durationSeconds], i) => ({
    id: `variant${i}`,
    file: `audio/ping${i}.wav`,
    durationSeconds,
    frames,
    sampleRate: RATE,
    channels: 1 as const,
    playback: { kind: 'oneshot' as const },
    stream: isStreamedSoundVariant('oneshot', frames, RATE),
  }));
  return gameWireFixture([
    {
      id: 'sfx.ping',
      kind: 'sound' as const,
      codec: 'wav' as const,
      variants,
      files: variants.map(({ file, frames }) => ({
        path: file,
        sha256: '0'.repeat(64),
        byteLength: 44 + frames * 2,
      })),
    },
  ]);
};

const testSoundDuration = async (): Promise<void> => {
  const valid: (readonly [number, number])[] = [
    ...[1, 2399, 24001, 288000, GAME_WIRE_LIMITS.soundMaxFrames].map((f) => [f, f / RATE] as const),
    ...[1, 2399, 24001].map((f) => [f, Number((f / RATE).toPrecision(14))] as const),
    [1, 0.5 / RATE],
    [24000, 23999.5 / RATE],
    [24001, 24000.5 / RATE],
    [24000, 24000.499999 / RATE],
    [1440000, 1440000.499999 / RATE],
  ];
  assert.deepEqual(
    [287999, 288000, 288001].map((f) => isStreamedSoundVariant('oneshot', f, RATE)),
    [false, true, true],
  );
  const doc = durationManifest(valid);
  const json = JSON.stringify(doc);
  const expected = durationManifest(valid.map(([f]) => [f, f / RATE]));
  checkManifest(doc, expected, 'sound duration');
  assert.equal(JSON.stringify(doc), json);

  await withRuntime(
    async () => new Response(json),
    async (runtime) => {
      assert.deepEqual(
        (await runtime.getManifest()).assets[0]!.variants,
        expected.assets[0]!.variants,
      );
    },
  );

  const mismatch = durationManifest([[24000, 23999.5 / RATE]]);
  mismatch.assets[0]!.files[0]!.byteLength += 2;
  const mismatchJson = JSON.stringify(mismatch);
  assert.throws(() => readGameAssetManifest(mismatch), /WAV frame count mismatch/);
  assert.equal(JSON.stringify(mismatch), mismatchJson);

  for (const [f, seconds] of [
    [1, 0.499999 / RATE],
    [24000, 23999.499999 / RATE],
    [24000, 24000.5 / RATE],
    [24001, 24001.500001 / RATE],
    [1440000, 1440000.5 / RATE],
    [1, Number.MAX_VALUE],
  ] as const) {
    const bad = durationManifest([
      [24001, 0.50002083333333],
      [f, seconds],
    ]);
    const badJson = JSON.stringify(bad);
    checkManifest(bad, /durationSeconds must equal frames \/ 48000$/, `${f}`);
    assert.equal(JSON.stringify(bad), badJson);
  }
};

const makeAsub = (
  subRes: number,
  records: readonly (readonly [number, number, number, number, number])[],
  patch?: {
    magic?: readonly number[];
    version?: number;
    count?: number;
    bytes?: number;
  },
): Uint8Array => {
  const count = patch?.count ?? records.length;
  const buf = new Uint8Array(patch?.bytes ?? 12 + records.length * 12);
  const view = new DataView(buf.buffer);
  buf.set(patch?.magic ?? [65, 83, 85, 66], 0);
  if (buf.byteLength >= 6) view.setUint16(4, patch?.version ?? 1, true);
  if (buf.byteLength >= 8) view.setUint16(6, subRes, true);
  if (buf.byteLength >= 12) view.setUint32(8, count, true);
  records.forEach(([cell, flags, sky, floorY, ceilY], i) => {
    const o = 12 + i * 12;
    if (o + 12 > buf.byteLength) return;
    view.setUint16(o, cell, true);
    view.setUint8(o + 2, flags);
    view.setUint8(o + 3, sky);
    view.setFloat32(o + 4, floorY, true);
    view.setFloat32(o + 8, ceilY, true);
  });
  return buf;
};

const testAsubConformance = async (): Promise<void> => {
  const records: readonly (readonly [number, number, number, number, number])[] = [
    [0, 3, 64, 1.3, 5.7],
    [0, 5, 191, -8.25, -3.1],
    [3, 0, 255, 2.5, 6.2],
  ];
  const valid = makeAsub(2, records);
  const empty = makeAsub(2, []);
  const invalid: readonly (readonly [string, Uint8Array])[] = [
    ...[0, 1, 11].map((n) => [`short ${n}`, new Uint8Array(n)] as const),
    ...[0, 1, 2, 3].map((i) => {
      const magic = [65, 83, 85, 66];
      magic[i]! += 1;
      return [`bad magic ${i}`, makeAsub(2, [], { magic })] as const;
    }),
    ...[0, 2].map((version) => [`version ${version}`, makeAsub(2, [], { version })] as const),
    ['subRes 0', makeAsub(0, [])],
    ['truncated count 1 at 12', makeAsub(2, [], { count: 1, bytes: 12 })],
    ['truncated count 1 at 23', makeAsub(2, [], { count: 1, bytes: 23 })],
    ['truncated count 3 at 47', makeAsub(2, records, { count: 3, bytes: 47 })],
    ['overflow count int32', makeAsub(2, [], { count: 0x15555556, bytes: 12 })],
    ['overflow count u32max', makeAsub(2, [], { count: 0xffffffff, bytes: 12 })],
  ];
  const f32 = Math.fround;
  assert.equal(decodeAshfoxSubSpans(undefined), undefined);
  for (const [label, bytes] of invalid)
    assert.equal(decodeAshfoxSubSpans(bytes), undefined, `three reject ${label}`);
  const emptyDecoded = decodeAshfoxSubSpans(empty);
  assert.equal(emptyDecoded?.subRes, 2);
  assert.equal(emptyDecoded?.byCell.size, 0);

  const padded = new Uint8Array(valid.byteLength + 7);
  padded.set(valid, 3);
  const subData = decodeAshfoxSubSpans(padded.subarray(3, 3 + valid.byteLength))!;
  assert.equal(subData.subRes, 2);
  const span = (
    cellIdx: number,
    walkable: boolean,
    portal: boolean,
    road: boolean,
    sky: number,
    floorY: number,
    ceilingY: number,
  ) => ({
    cellIdx,
    walkable,
    portal,
    road,
    skyAccess: sky / 255,
    floorY: f32(floorY),
    ceilingY: f32(ceilingY),
  });
  assert.deepEqual(subData.byCell.get(0), [
    span(0, true, true, false, 64, 1.3, 5.7),
    span(0, true, false, true, 191, -8.25, -3.1),
  ]);
  assert.deepEqual(subData.byCell.get(3), [span(3, false, false, false, 255, 2.5, 6.2)]);

  for (const [y, floor] of [
    [2.0, 1.3],
    [-6.0, -8.25],
  ] as const)
    assert.equal(pickAshfoxSubSpan(subData.byCell.get(0), undefined, y, false)?.floorY, f32(floor));
};

const testManifestParity = async (): Promise<void> => {
  await testSoundDuration();
  const cases = [...manifestCases(), ...(await compiledManifests())];
  const dense = JSON.parse(JSON.stringify(VALID));
  dense.assets[0].pixelsPerUnit = 32;
  cases.push({ label: 'dense sprite', json: JSON.stringify(dense) });
  for (const entry of cases) await checkManifestCase(entry);
  await testAsubConformance();
  await checkThreeWaterCompile();
};

const testGameplayAndUxContracts = (): void => {
  const { selection, movement } = vectors;
  const tiles = new Map(selection.tiles.map((tile) => [tile.key, tile]));
  const index = {
    header: selection.header as unknown as regionalSpec.RegionalHeader,
    tiles,
  };
  for (const { eye, reach, shown, name, pixels } of selection.cases) {
    assert.deepEqual(
      regionalSpec.selectRegionalTiles(index, [eye[0]!, eye[1]!], reach, () => pixels ?? 1),
      shown,
      name,
    );
  }
  // One opaque texel in two quads of a cut-out: a plain average would cut both away.
  const leaf = new Uint8Array(64);
  const image = {
    slot: 'base' as const,
    width: 4,
    height: 4,
    layers: [leaf],
    cutoffs: [0.5],
  };
  for (const alpha of [200, 255]) {
    [leaf[3], leaf[11]] = [255, alpha];
    const passing = layerMips(image, 0).map(
      ({ data }) => data.filter((v, i) => i % 4 === 3 && v >= 128).length,
    );
    assert.deepEqual(passing, [2, 1, 0], 'cut-out coverage');
  }
  // A block of light reaches as far in half block rows as in whole blocks.
  const flood = (rows: number) => {
    const source = Array.from({ length: rows }, (_, row) => 84 * rows + row);
    return [...propagateBlockLight([9, 20 * rows, 1], new Uint8Array(180 * rows), source, 1, rows)];
  };
  assert.deepEqual(
    flood(2),
    flood(1).flatMap((level) => [level, level]),
    'reach in half rows',
  );
  for (const step of [...movement.ways, ...movement.poses]) {
    assert.deepEqual(answerRegionalCase(movement.actor, step), step.expect, step.name);
  }
  const { revision, root: frame, body, cases: queries } = vectors.spatial;
  const spatialOf = (patch: object = {}) =>
    readSpatial(Buffer.from(JSON.stringify({ ...body, ...patch })));
  const socket = { id: 'a', schema: 'b', position: [0, 0, 0] };
  for (const [surface, normal, valid] of [
    [0, 'north', true],
    [0xffffffff, 'south', true],
    ['oak', 'east', true],
    [1, 'west', true],
    [-1, 'north', false],
    [0x100000000, 'south', false],
    [1.5, 'west', false],
    ['', 'east', false],
    [0, undefined, false],
    [0, '', false],
    [0, 'up', false],
  ] as const) {
    const patch = {
      boxes: [['terrain', surface, 0, 0, 0, 16, 16, 16]],
      ports: [{ ...socket, normal }],
    };
    if (valid) assert.equal(spatialOf(patch).boxes[0]![1], surface);
    else assert.throws(() => spatialOf(patch));
  }
  const entity: SpatialInstance = {
    id: 'e',
    root: JSON.parse(JSON.stringify(frame)),
    body: spatialOf(),
  };
  const seat = {
    bone: 'shell',
    capacity: [1, 1, 1] as readonly [number, number, number],
    entry: [1, 0, 0] as readonly [number, number, number],
    exit: [0, 1, 0] as readonly [number, number, number],
    id: 's',
    lift: 0,
    load: [1, 1, 1] as readonly [number, number, number],
    mirror: false,
    origin: [1, 0, 0] as readonly [number, number, number],
    role: 'seat' as const,
    rotation: [0, 90, 0] as readonly [number, number, number],
    time: 0,
  };
  const cargo = { ...seat, id: 'c', role: 'cargo', clip: 'open', time: 1 };
  const active = { ...entity, body: spatialOf({ sockets: [seat, cargo] }) };
  for (const patch of [
    { load: [2, 1, 1] },
    { bone: 'missing' },
    { entry: [1, 1, 0] },
    { time: 1 },
    { role: 'other' },
    { clip: null },
  ])
    assert.throws(() => spatialOf({ sockets: [{ ...seat, ...patch }, cargo] }));
  assert.throws(() => spatialOf({ sockets: [{ bone: 'shell', origin: [0, 0, 0] }] }));
  const points = spatialSockets(active);
  assert.deepEqual(points[0]!.origin, [4, 0, -1]);
  assert.deepEqual(points[1]!.socket, cargo);
  const layerNames = new Set(vectors.spatial.authoredLayers);
  for (const row of queries) {
    const missing = 'missing' in row && row.missing;
    const chunk = (k: string) => {
      if (k === missing) return;
      return k === 'v/0/-1/0' || missing === 'v/0/0/0' ? [] : [entity];
    };
    const snapshot = { revision, blockMeters: 1, tileBlocks: 64, layerNames, chunk };
    const query = JSON.parse(JSON.stringify(row.query));
    if (!installedSimulationModule()) {
      assert.throws(() => querySpatial(snapshot, query), /installSimulationModule/);
      installTestPoseModule();
    }
    const result = querySpatial(snapshot, query);
    const native = new SpatialWorld(revision, 1, 64, undefined, layerNames);
    for (const x of [-1, 0])
      for (const z of [-1, 0]) {
        const data = chunk(regionalSpec.regionalChunkKey(revision.world, { level: 0, x, z }));
        if (data) native.publish(x, z, data);
      }
    if (row.name === 'unloaded') native.bind(entity)();
    if (row.name === 'ray' || row.name === 'seam') {
      const room = measureAcousticRoom(
        native,
        { profiles: {}, surfaces: {}, zones: [], impulses: {} },
        query.origin,
      );
      assert.equal(!!room.measuredAt, row.name === 'ray');
      if (!room.measuredAt) assert.equal(room.openness, 1);
      if (room.measuredAt) assert.equal(room.reflections[0], 2 / 343);
      // The eye's own air is dark; exposure reads the light at the surface it sees.
      const lit = surfaceLight(native, query.origin, ([x]) => ({
        sky: x > query.origin[0] + 0.5 ? 0.5 : 0,
        block: 0,
      }));
      if (room.measuredAt) assert((lit?.sky ?? 0) > 0);
      // A stale projection keeps the reading, true darkness passes.
      let now: { rain: number; sky: number; block: number } | undefined;
      const wall = { query: () => ({ status: 'hit', hits: [{ distance: 1, surface: 0 }] }) };
      const eye = regionalEnvironment(
        () => [0, 0, 0],
        { ...wall, observeEnvironment: () => undefined, epoch: 0, revision: 0 } as never,
        {
          soundscape: { rules: [], acoustics: { profiles: {}, surfaces: {}, zones: [] } },
        } as never,
        () => now,
      );
      const read = (next: typeof now, at: number) => ((now = next), eye.view([0, 0, 0], at, false));
      assert.equal(read(undefined, -1).inside, false);
      assert.equal(read({ rain: 0, sky: 0.5, block: 0 }, 0).lit.sky, 0.5);
      assert.equal(read(undefined, 1).lit.sky, 0.5);
      assert(read({ rain: 0, sky: 0, block: 0 }, 2).lit.sky < 0.01);
      read(undefined, 3);
      assert.equal(read({ rain: 1, sky: 1, block: 0 }, 3.01).inside, false);
      now = undefined;
      assert.equal(eye.view([9, 0, 0], 4, false).openness, 1);
      assert.equal(
        roomObstruction(native, query.origin, [1.5, 0.5, 0.5]),
        room.measuredAt ? 1 : undefined,
      );
    }
    if (row.name === 'water') {
      let previous: SpatialHit['medium'];
      for (const [y, state, event] of [
        [1.25, 'submerged', 'enter'],
        [1.5, 'surface', 'stay'],
        [2, 'dry', 'exit'],
        [5, 'submerged', 'enter'],
        [1.25, 'submerged', 'exit'],
      ] as const) {
        const hit = native.mediumAt([0.5, y, 0.5], 0, previous)!;
        assert.deepEqual([hit.state, hit.events[0]?.phase], [state, event]);
        previous = hit.medium;
      }
      assert.equal(native.mediumAt([0.5, 0.5, 0.5], 2)?.weight, 0.25);
    }
    const got = native.query(query);
    assert.equal(result.status, row.status, row.name);
    if (row.name === 'authored behind excluded')
      assert.deepEqual(got.hits[0]!.layer, { authored: 'ornament' });
    assert.equal(got.status, result.status, row.name);
    assert.equal(got.hits.length, result.hits.length, row.name);
    for (const [i, hit] of got.hits.entries()) {
      assert.equal(hit.id, result.hits[i]!.id, row.name);
      assert.ok(Math.abs(hit.distance - result.hits[i]!.distance) < 1e-10, row.name);
    }
    if ('distance' in row)
      assert.ok(Math.abs(result.hits[0]!.distance - row.distance!) < 1e-10, row.name);
  }
  const daylight = [226, 198, 172, 148, 124, 102, 80, 60, 42];
  for (const n of [13, 15, 17]) {
    const m = n >> 1,
      edge = n - 1;
    const world = new VoxelRuntime(installedSimulationModule()!, {
      ...revision,
      digest: revision.baseDigest,
      ...VOXEL_BUDGET,
    });
    const api = world.abi;
    const cube = new Uint8Array(44);
    cube[1] = cube[15] = cube[25] = 1;
    cube.fill(64, 29, 32);
    voxelInput(api, cube).palette(0, -1);
    world.block('stone', 0, 1, 1, 0, 255, 0, 0, 3, [0, 0, 0]);
    const tile = new Uint8Array(21 + 512 + 8192 + 2 + 1);
    tile[0] = tile[21] = tile[21 + 512] = tile[tile.length - 3] = 1;
    for (let x = 0; x < n; x += 16)
      for (let z = 0; z < n; z += 16) world.tile([x >> 4, 0, z >> 4], 0, tile, 1n, 3, 1, [n, 5, n]);
    world.open();
    assert.ok(api.project() > 0);
    for (const aperture of [-1, 0, 1, 3, 0, -1]) {
      const changes = [];
      let sides = '';
      for (let x = 0; x < n; x++)
        for (let z = 0; z < n; z++)
          for (let y = 0; y < 5; y++) {
            const wall =
              aperture >= 0 &&
              Math.min(x, z, edge - x, edge - z) === 0 &&
              !(x === edge && y === 1 && Math.abs(z - m) * 2 < aperture);
            const before = api.inspect(0, x, y, z),
              after = Number(!y || y === 4 || wall);
            if (wall && y > 0 && y < 4) sides += `set { at = (${x}b,${y}b,${z}b); block = rock; }`;
            if (before !== after) changes.push({ tile: 0, x, y, z, before, after });
          }
      assert.ok(world.edit(world.revision, changes, []));
      const text = `ashfox 1 structure porch { size = (${n}b,5b,${n}b); palette { rock = stone_bricks; }
      box { from = (0b,0b,0b); to = (${edge}b,0b,${edge}b); block = rock; }
      box { from = (0b,4b,0b); to = (${edge}b,4b,${edge}b); block = rock; } ${sides} }`;
      const units = new Map([['p', parseStructureSource(text, 'p')]]);
      const { lighting } = compileStructureUnits(testStructureCatalog, 'p', units, {}, (_, s) => s);
      const at = n * (m + n);
      const row = Array.from({ length: n }, (_, x) => skyValue(lighting.sky, at + x) & 254);
      if (aperture < 0) assert.deepEqual(row.slice(0, m + 1), daylight.slice(0, m + 1));
      else if (!aperture) assert.ok(row.every((v) => !v));
      else assert.equal(row[edge], aperture === 1 ? 210 : 224);
      const live = [];
      for (let i = api.project() - 1; i >= 0; i--) {
        const ptr = api.page(i);
        const page = new Uint32Array(api.memory.buffer, ptr, 16);
        if (page[12]) continue;
        const shade = new Uint8Array(api.memory.buffer, page[8], page[9]);
        for (let x = 0; x < 16; x++) live[page[10]! * 16 + x] = shade[2 * (3 * 4096 + m * 16 + x)];
      }
      assert.deepEqual(live.slice(0, n), row);
    }
    world.dispose();
  }
  const lane = new SpatialWorld(revision, 1, 64);
  const { boxes, trace } = vectors.control;
  const course = spatialOf({ boxes });
  lane.publish(0, 0, [{ ...entity, body: course }]);
  const named = (id: string, generation: number) => ({ id, generation });
  const instance = named('scout', 1);
  const combat = new Combat();
  const cue = {
    instance,
    generation: 1,
    cycle: 0,
    eventId: 'cut',
    startSeconds: 0,
    endSeconds: 1,
    semantic: 'hit_window',
  } as const;
  const posedAt = (x: number): SpatialInstance['root'] => ({ ...entity.root, pos: [x, 1, 0.5] });
  const blade = {
    previous: posedAt(0),
    current: posedAt(4),
    offset: [0, 0, 0],
    radius: 0.01,
  } as const;
  const zone = {
    ...blade,
    region: 'arm',
    surface: 'wood',
    previous: posedAt(3),
    current: posedAt(1),
  };
  const grip = posedAt(1);
  const turn = {
    ...grip,
    basis: [
      [0, 0, 1],
      [0, 1, 0],
      [-1, 0, 0],
    ],
  } as const;
  const edge = { ...blade, previous: grip, current: turn, offset: [1, 0, 0] } as const;
  const diagonal = { ...grip, pos: [1 + Math.SQRT1_2, 1, 0.5 + Math.SQRT1_2] } as const;
  const bodies = [
    { instance, attacks: [blade, edge], hurt: [zone] },
    { instance: named('dummy', 2), attacks: [], hurt: [zone, zone] },
    {
      instance: named('thin', 3),
      attacks: [],
      hurt: [{ ...zone, previous: diagonal, current: diagonal }],
    },
  ];
  const hits: number[] = [];
  for (const [cycle, time] of [0.4, 0.6].entries()) {
    combat.cue({ ...cue, cycle, edge: 'open', time: 0.2 }, 0);
    combat.cue({ ...cue, cycle, edge: 'close', time }, 0);
  }
  for (let replay = 0; replay < 2; replay++)
    assert.ok(combat.step(0, 1, bodies, lane, (h) => hits.push(h.time) > 0));
  assert.equal(hits.length, 2);
  assert.ok(Math.abs(hits[0]! - (0.5 - (4 * Math.asin(0.01)) / Math.PI)) < 0.0002);
  assert.ok(Math.abs(hits[1]! - 2.98 / 6) < 1e-10);
  const profile = {
    height: 1.75,
    radius: 0.25,
    stepHeight: 0.5,
    minGroundY: 0.7,
    gravity: 10,
    jumpSpeed: 4,
    waterDrag: 2,
    buoyancy: 1.5,
  };
  const min = [0.5, 0, 0.5] as const,
    goal = [2.5, 0, 0.5] as const;
  const upperSlab = ['terrain', 2, 0, 40, 0, 80, 48, 16];
  // The post misses the point ray but overlaps the starting capsule.
  const postBox = ['terrain', 2, 9, 0, 0, 10, 16, 16];
  for (const [obstacle, contacts, status] of [
    [upperSlab, 1, 'pending'],
    [upperSlab, 2, 'path'],
    [postBox, 1, 'pending'],
    [postBox, 2, 'unreachable'],
  ] as const) {
    const stacked = new SpatialWorld(revision, 1, 64, { call: 8192, frame: 4194304, contacts });
    stacked.publish(0, 0, [
      { ...entity, body: spatialOf({ boxes: [['terrain', 2, 0, -8, 0, 80, 0, 16], obstacle] }) },
    ]);
    const planner = new Navigation({ min, top: 6, width: 3, depth: 1, pitch: 1 }, profile);
    const path = planner.request(goal, min),
      reverse = planner.request(goal);
    planner.advance(stacked, 100);
    assert.equal(planner.route(path).status, status);
    assert.equal(planner.route(reverse, min).status, status);
  }
  const nav = new Navigation({ min, top: 4, width: 5, depth: 1, pitch: 1 }, profile);
  const field = nav.request(goal),
    single = nav.request(goal, min),
    beyond = nav.request([4.5, 0, 0.5], min);
  nav.advance(lane, 1);
  assert.equal(nav.route(single).status, 'pending');
  nav.advance(lane, 20);
  const route = nav.route(field, min);
  assert.equal(route.status, 'path');
  assert.deepEqual(route.points, [min, [1.5, 0.5, 0.5], goal]);
  assert.deepEqual(nav.route(single).points, route.points);
  assert.equal(nav.route(beyond).status, 'partial');
  const followers = new NavigationCrowd({ capacity: 1 }, profile);
  const moving = new CapsuleMotion([0.6, 0, 0.5]);
  followers.follow(0, route, 2);
  followers.sample(0, moving);
  followers.steer(0.02);
  assert.ok(followers.velocity(0)[0] > 0);
  lane.evict(0, 0);
  nav.advance(lane, 0);
  assert.equal(route.status, 'stale');
  followers.sample(0, moving);
  followers.steer(0.02);
  assert.equal(followers.velocity(0)[0], 0);
  lane.publish(0, 0, [{ ...entity, body: course }]);
  const motor = new CapsuleMotor(profile, instance);
  let previous: SpatialInstance['root'] = { ...entity.root, pos: [0.5, 0, 0.5] };
  for (const [dx = 0, x = 0, y = 0, id] of trace) {
    motor.velocity = [dx, 0, 0];
    lane.frame();
    const next = motor.move({ instance, previous, dt: 1, epoch: lane.epoch, world: lane });
    if (next) previous = structuredClone(next);
    const actor = motor.motion!;
    assert.deepEqual(previous.pos, actor.position);
    assert.ok(Math.hypot(actor.position[0] - x, actor.position[1] - y) < 1e-9);
    assert.equal(actor.groundId, JSON.stringify(['e', id]));
    assert.ok(Math.abs(actor.actual[0] + actor.rejected[0] - dx) < 1e-9);
    assert.equal(actor.status, dx === 100 ? 'unknown' : 'ok');
    if (!dx) assert.equal(lane.stats.calls, 0);
  }
  const carrier = named('e', 4);
  const size = [0.25, 0.25, 0.25] as const;
  const bone = { ...entity.root, pos: [0, 0, 0] as [number, number, number] };
  const port: MountPort = {
    carrier,
    bone,
    driver: true,
    space: {
      ...seat,
      id: 'ride',
      bone: 'root',
      origin: [1.5, 0.5, 0.5],
      rotation: [0, 0, 0],
      capacity: size,
      load: size,
      exit: [2, 0, 0],
    },
  };
  const rider: MountBody = {
    instance,
    role: 'seat',
    size,
    offset: [0, 0, 0],
    capsule: { radius: 0.125, height: 0.25 },
    probes: [{ center: [0, 0.125, 0], radius: 0.125, axis: [0, 0, 0] }],
  };
  let resident = true;
  const changes: string[] = [];
  const mounts = new Mounts({
    active: (a) => a.id !== carrier.id || resident,
    port: () => port,
    authorize: () => true,
    control: (_, c) => changes.push(c?.id ?? 'free'),
    recover: () => changes.push('held'),
  });
  const claim = () => mounts.reserve(rider, carrier, 'ride')!;
  assert.ok(mounts.cancel(claim()));
  const token = claim();
  assert.equal(
    mounts.reserve({ ...rider, instance: named('other', 5) }, carrier, 'ride'),
    undefined,
  );
  lane.frame();
  assert.deepEqual(
    mounts.board(lane, token, { ...entity.root, pos: [2.5, 0.5, 0.5] }, 0, 1)?.pos,
    port.space.origin,
  );
  assert.equal(
    mounts.dismount(lane, instance, [{ above: [4, 1, 0.5], drop: 2, water: false }]),
    undefined,
  );
  assert.equal(mounts.query(carrier, 'ride')?.status, 'occupied');
  bone.pos[1] = 0.125;
  const release = lane.bind({ ...entity, root: bone, body: course });
  lane.frame();
  assert.deepEqual(mounts.follow(lane, instance, 2, 0.5)?.pos, [1.5, 0.625, 0.5]);
  assert.equal(
    mounts.drive(instance, { steering: 0, brake: 1, propulsion: 0 }, (c) => changes.push(c.id)),
    true,
  );
  release();
  resident = false;
  mounts.maintain();
  mounts.maintain();
  assert.deepEqual(changes, ['e', 'e', 'free', 'held']);
  const controls = new PlayerInput();
  controls.bind([{ control: 'KeyW', action: 'jump' }], [{ control: 'KeyW', action: 'run' }]);
  controls.sample('KeyW', 1);
  controls.sample('KeyW', 1);
  assert.deepEqual(controls.drain(), [{ action: 'jump', pressed: true }]);
  assert.deepEqual(controls.drain(), []);
  controls.clear();
  assert.equal(controls.axis('jump'), 0);
  controls.bind(['PadSouth', 'KeyE'].map((control) => ({ control, action: 'use' })));
  controls.sample('PadSouth', 1);
  assert.equal(controls.usingPad, true);
  controls.sample('KeyE', 1);
  controls.sample('PadSouth', 1);
  assert.equal(controls.usingPad, false);
  controls.clear();
  const focus = new InputFocus('back', 'aim', 'toggle');
  const tap = (action: string, edge: number) =>
    focus.route({ kind: 'action', action, edge, phase: 'activate', device: 'pad' });
  controls.inject('walk', 1);
  controls.inject('aim', 1);
  focus.drain(controls, 'pad', () => {});
  assert.equal(focus.aiming, true);
  focus.push({ kind: 'modal', control: 'bag' });
  focus.push({ kind: 'radial', control: 'wheel' });
  focus.push({ kind: 'text', control: 'name' });
  focus.push({ kind: 'pause', control: 'pause' });
  assert.equal(tap('back', 1), undefined);
  assert.equal(tap('back', 3)?.effect, 'pop');
  focus.capture('touch');
  focus.composing = true;
  for (const [i, effect] of ['composition', 'gesture', 'pop', 'pop', 'pop'].entries()) {
    assert.equal(tap('back', i + 4)?.effect, effect);
    assert.equal(tap('back', i + 4), undefined);
  }
  assert.equal(focus.aiming, false);
  assert.equal(focus.axis(controls, 'walk'), 0);
  controls.clear();
  controls.inject('walk', 1);
  controls.impulse('wheel', 1);
  focus.drain(controls, 'pad', () => assert.fail('held pad repeated after unlock'));
  assert.deepEqual(focus.finishFrame(controls, ['wheel']), [0]);
  controls.inject('walk', 0);
  controls.inject('walk', 1);
  const routed: string[] = [];
  focus.drain(controls, 'pad', (r) => routed.push(r.owner));
  assert.deepEqual(routed, ['gameplay']);
  focus.push({ kind: 'hud', control: 'map', actions: ['drag'] });
  assert.equal(tap('fire', 12)?.owner, 'gameplay');
  focus.capture('pad', 'drag');
  assert.equal(tap('fire', 13)?.owner, 'map');
  assert.equal(tap('back', 14)?.effect, 'gesture');
  assert.equal(tap('fire', 15)?.owner, 'gameplay');
  const wheel = new HoldSelector('tools', 5, 0.2, 0.1);
  const sectors = ['pick', 'axe', 'bow', 'rod'].map((action) => ({
    action,
    enabled: action !== 'bow',
  }));
  for (const [time, x, y, expected] of [
    [1, 1, 0, 'tools'],
    [5, 1, -0.99, 'pick'],
    [6, 1, 0, 'axe'],
    [6, 0, 1, undefined],
    [6, 0, 0, undefined],
  ] as const) {
    controls.inject('tools', 1);
    focus.drain(controls, 'pad', (r) => wheel.update(focus, 0, [0, -1], sectors, r));
    wheel.update(focus, time, [0, -1], sectors);
    controls.inject('tools', 0);
    focus.drain(controls, 'pad', (r) =>
      assert.equal(wheel.update(focus, time, [x, y], sectors, r)?.action, expected),
    );
  }
  const { frame: gridFrame, slots } = JSON.parse(
    readFileSync('packages/library/sdk/bevy/examples/ux/grid/traces.json', 'utf8'),
  );
  const harbor: GridFrame = { ...gridFrame, snapshot: [slots['a-start'], slots['b-start']] };
  const chest = { resource: 'chest', generation: 1 };
  const stores = new ContainerPair('quay', { ...chest, resource: 'bag' }, chest);
  for (const [tick, control, action] of [
    [1, 'b', 'part'],
    [2, 'a', 'take'],
  ] as const) {
    const step = stores.step(
      {
        ...harbor,
        tick,
        viewport: { ...harbor.viewport, scale: tick },
        events: [
          { kind: 'focus', control },
          { kind: 'action', device: 'local', edge: tick, action, phase: 'activate' },
        ],
      },
      chest,
    );
    assert.deepEqual(step.consumed, [action]);
    assert.equal(step.presentation.focus, control);
    if (tick === 1) assert.equal(step.presentation.ghost?.quantity, 3);
    else
      assert.deepEqual(step.requests, [
        {
          ...chest,
          kind: 'commit',
          view: 'quay',
          requestId: 1,
          slot: 'b',
          expectedRevision: 1,
          command: {
            kind: 'transfer',
            legs: [{ endpoint: harbor.snapshot[0]!.endpoint, operation: 'merge', quantity: 3 }],
          },
        },
      ]);
  }
  const queue = new CraftQueue('forge');
  const station = {
    endpoint: { resource: 'kiln', generation: 1, slot: 'queue', revision: 3 },
    recipes: [],
    jobs: [{ id: 'j', recipe: 'pot', start: 10, finish: 30, cancellable: true }],
  };
  const cancel = { kind: 'cancel', job: 'j' } as const;
  assert.equal(queue.step(1, station, 20, 1, [], cancel).jobs[0].remaining, 10);
  const late = {
    kind: 'result',
    view: 'forge',
    requestId: 1,
    resource: 'kiln',
    generation: 1,
    status: 'refused',
  } as const;
  const done = queue.step(2, station, 40, 1, [late, late], cancel);
  assert.deepEqual([done.results.length, done.requests.length, done.jobs[0].remaining], [1, 0, 0]);
  const feedback = new Feedback(50);
  const viewport = { width: 320, height: 480, scale: 1, insets: [8, 12, 8, 16] as const };
  for (const id of [2, 1, 2]) feedback.pickup(id, 0, 'ore', 1);
  feedback.hit(3, 0, [-1, 1], 1);
  const alerts = [{ id: 'air', priority: 2, stack: 1, expires: 2 }];
  const hud = (tick: number, yaw = 0) =>
    feedback.present({ tick, viewport, yaw, status: alerts, health: 1, threshold: 0.2 });
  assert.equal(hud(1).pickups[0].stack, 2);
  assert.equal(hud(1).status.length, 1);
  assert.equal(hud(2).status.length, 0);
  assert.ok(hud(2).hits[0].x < 160 && hud(2, Math.PI).hits[0].x > 160);
  feedback.dispose();
  assert.equal(hud(3).pickups.length, 0);
  const rig = new GameplayView('scout', {
    minPitch: -1.5,
    maxPitch: 1.5,
    minDistance: 1,
    maxDistance: 8,
    headRadius: 0.5,
  });
  const lens = new THREE.PerspectiveCamera(60, 2, 0.1);
  // A wall on the arm stops the shoulder camera. Above, only its own place has to be clear.
  for (const [mode, cut, x] of [
    ['shoulder', true, 2.82],
    ['shoulder', false, 2.82],
    ['overhead', true, 5],
  ] as const) {
    const pose = rig.update(
      lane,
      lens,
      {
        mode,
        pivot: [1, 1, 0.5],
        yaw: Math.PI / 2,
        pitch: 0,
        distance: 4,
        shoulder: 0,
        aim: 0,
        fov: 60,
        aimFov: 40,
      },
      0.02,
    );
    assert.equal(pose?.cameraCut, cut);
    assert.equal(pose?.occluded, mode === 'overhead');
    assert.ok(Math.abs(lens.position.x - x) < 0.02);
  }
  motor.move.reset();
  assert.equal(motor.motion, undefined);
  for (const { count, trace } of vectors.timeline) {
    const clock = worldClock(
      Array.from({ length: count }, (_, i) => ({ stage: 'k' + i, durationS: i + 1 })),
    );
    for (const [seconds, expected] of trace)
      assert.equal(clock.at(Number(seconds)).key.stage, expected);
  }
  const { rule, cases } = vectors.sound;
  for (const { name, heard, plays } of cases) {
    assert.equal(
      regionalSpec.regionalSoundHolds(rule as regionalSpec.RegionalSoundRule, heard),
      plays,
      name,
    );
  }
};

registerTest(
  Promise.all([
    testThreeRejectsBeforeLoading(),
    testManifestParity(),
    Promise.resolve().then(testGameplayAndUxContracts),
  ]),
);
