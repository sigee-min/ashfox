import { impactControls } from '../../../library/sdk/three/examples/gameplay/combat';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { readGameAssetsManifest, readSpriteAtlas } from '../../src/sdk/gameManifest';
import { readGameAssetManifest, packGameSpriteAtlas } from '@ashfox/asset-build';
import { encodePackPng } from '../../../asset-build/src/packs/game/raster';
import { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { resolveImpact } from '../../../library/sdk/spec/impact';
import { worldModelBinding } from '../../../library/sdk/spec/lifeModels';
import { impactEventFixture } from '../support/impact/replay';
import { VALID, manifestCases, type ManifestCase } from '../support/gamecases';
import { compiledManifests } from '../support/compiledwire';
import { registerTest } from '../support/pending';
import { checkThreeWaterCompile } from '../support/nativewire/native';
import {
  GAME_WIRE_LIMITS,
  isStreamedSoundVariant,
} from '../../../../packages/library/sdk/spec/gameManifest';
import { readAsubSubData } from '../../../../packages/library/sdk/spec/worldWire';
import {
  createEmptyElevationGrid,
  resolveCameraWaterSample,
  stampWaterTriCells,
} from '../../../../packages/library/sdk/three/core/worldWaterMath';
import {
  decodeAshfoxSubSpans,
  pickAshfoxSubSpan,
} from '../../../../packages/library/sdk/three/core/worldSubQuery';

type Doc = Record<string, unknown>;
const MANIFEST_URL = 'https://fixture.invalid/manifest.json';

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
const frameWith = (patch: Doc): Doc => {
  const sprites = ATLAS.sprites;
  return atlasWith({ sprites: { 'ui.panel': { ...sprites['ui.panel'], ...patch } } });
};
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
  const wire = JSON.parse(JSON.stringify(VALID)) as unknown;
  const manifest = readGameAssetsManifest(wire);
  assert.equal(manifest, wire);
  assert.equal(readGameAssetManifest(wire), wire);
  assert.throws(
    () =>
      readGameAssetsManifest(null, (m) => {
        throw new Error(`custom: ${m}`);
      }),
    /^Error: custom: manifest must/,
  );

  const doc = readSpriteAtlas(JSON.parse(JSON.stringify(ATLAS)) as unknown);
  assert.equal(doc.sprites['ui.panel']?.pivot.x, 7.5);
  for (const [label, bad, pattern] of BAD_ATLASES) {
    assert.throws(() => readSpriteAtlas(bad), pattern, label);
  }
}

const testThreeRejectsBeforeLoading = async (): Promise<void> => {
  let textureLoads = 0;
  const textureLoader = {
    loadAsync: async () => {
      textureLoads += 1;
      return new THREE.Texture();
    },
  };
  for (const [label, bad, pattern] of BAD_ATLASES) {
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifestUrl: MANIFEST_URL,
      textureLoader,
      fetchFn: async (url) =>
        new Response(JSON.stringify(String(url) === MANIFEST_URL ? VALID : bad)),
    });
    await assert.rejects(runtime.loadSpriteAtlas(), pattern, label);
    runtime.dispose();
  }
  const broken = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn: async () => new Response(JSON.stringify({ ...VALID, version: 2 })),
    textureLoader,
  });
  await assert.rejects(broken.loadSprite('ui.panel'), /manifest\.version is not a valid const/);
  broken.dispose();
  assert.equal(textureLoads, 0);
};

const checkManifestCase = async ({
  label,
  json,
  diagnostic,
  read,
}: ManifestCase): Promise<void> => {
  const doc: unknown = JSON.parse(json);
  if (diagnostic) {
    assert.throws(() => readGameAssetsManifest(doc), diagnostic, `spec: ${label}`);
    assert.throws(() => readGameAssetManifest(doc), diagnostic, `pack: ${label}`);
  } else {
    assert.equal(readGameAssetsManifest(doc), doc, `spec: ${label}`);
    assert.equal(readGameAssetManifest(doc), doc, `pack: ${label}`);
  }
  let impactReads = 0;
  let textureLoads = 0;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn: async (url) => {
      if (String(url).endsWith('impacts.json')) impactReads++;
      return new Response(
        read && String(url) !== MANIFEST_URL
          ? new Uint8Array(read(new URL(String(url)).pathname.slice(1)))
          : json,
      );
    },
    textureLoader: {
      loadAsync: async () => {
        textureLoads++;
        return new THREE.Texture();
      },
    },
  });
  try {
    if (diagnostic)
      await assert.rejects(runtime.loadSprite('ui.panel'), diagnostic, `three: ${label}`);
    else if (read) {
      const manifest = await runtime.getManifest();
      assert.equal(impactReads, 0);
      assert.equal(Boolean(manifest.impacts), label.includes('wav'));
      if (manifest.impacts) {
        const matrix = await runtime.loadImpacts();
        assert.equal(await runtime.loadImpacts(), matrix);
        assert.equal(impactReads, 1);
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
        assert.equal(
          runtime.playImpact({ ...burst, occurrence: 1, deadline: 1040 }).status,
          'duplicate',
        );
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
      for (const state of ['value', 'trail', 'loss', 'gain'])
        Object.assign(atlas.doc.clips, {
          [state]: {
            ...atlas.doc.clips['ui.panel#home'],
            bind: { state },
            frames: [
              { frame: start.frame, duration: 1 },
              { frame: lift, duration: 2 },
            ],
          },
        });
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
        for (const value of [6, 2]) {
          for (const bar of bars) bar.update(value, 6);
          compare();
          assert.throws(
            () => bars[0]!.place({ ...origin, ...invalid }),
            /Invalid screen rectangle/,
          );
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
      const clips = Object.fromEntries(
        ['hover', 'focused'].map((state) => [state, { ...pulse, bind: { state } }]),
      );
      for (const state of ['value', 'trail', 'loss', 'gain'])
        Object.assign(clips, { [state]: atlas.doc.clips[state] });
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
    } else {
      const sprite = await runtime.loadSprite('ui.panel');
      assert.equal(sprite.id, 'ui.panel', `three: ${label}`);
      assert.deepEqual(sprite.worldSize, label === 'dense sprite' ? [0.5, 0.5] : [1, 1]);
    }
    assert.equal(textureLoads, diagnostic ? 0 : 1, `three texture loads: ${label}`);
  } finally {
    runtime.dispose();
  }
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
  return {
    format: 'ashfox-game-assets' as const,
    version: 1 as const,
    assets: [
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
    ],
  };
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
  assert.deepEqual(readGameAssetsManifest(doc), expected);
  assert.equal(JSON.stringify(doc), json);
  assert.deepEqual(readGameAssetManifest(doc), expected);

  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: MANIFEST_URL,
    fetchFn: async () => new Response(json),
  });
  try {
    assert.deepEqual(
      (await runtime.getManifest()).assets[0]!.variants,
      expected.assets[0]!.variants,
    );
  } finally {
    runtime.dispose();
  }

  const mismatch = durationManifest([[24000, 23999.5 / RATE]]);
  mismatch.assets[0]!.files[0]!.byteLength += 2;
  const mismatchJson = JSON.stringify(mismatch);
  assert.throws(() => readGameAssetManifest(mismatch), /WAV frame count mismatch/);
  assert.equal(JSON.stringify(mismatch), mismatchJson);

  for (const [f, seconds] of [
    [24000, 0.75],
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
    assert.throws(() => readGameAssetsManifest(bad), /durationSeconds must equal frames \/ 48000$/);
    assert.throws(() => readGameAssetManifest(bad), /durationSeconds must equal frames \/ 48000$/);
    assert.equal(JSON.stringify(bad), badJson);
  }
};

const makeAsub = (
  subRes: number,
  records: readonly (readonly [number, number, number, number, number])[],
  patch?: { magic?: readonly number[]; version?: number; count?: number; bytes?: number },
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
    ['empty', new Uint8Array(0)],
    ['short header 1', new Uint8Array(1)],
    ['short header 11', new Uint8Array(11)],
    ['bad magic 0', makeAsub(2, [], { magic: [66, 83, 85, 66] })],
    ['bad magic 1', makeAsub(2, [], { magic: [65, 84, 85, 66] })],
    ['bad magic 2', makeAsub(2, [], { magic: [65, 83, 86, 66] })],
    ['bad magic 3', makeAsub(2, [], { magic: [65, 83, 85, 67] })],
    ['version 0', makeAsub(2, [], { version: 0 })],
    ['version 2', makeAsub(2, [], { version: 2 })],
    ['subRes 0', makeAsub(0, [])],
    ['truncated count 1 at 12', makeAsub(2, [], { count: 1, bytes: 12 })],
    ['truncated count 1 at 23', makeAsub(2, [], { count: 1, bytes: 23 })],
    ['truncated count 3 at 47', makeAsub(2, records, { count: 3, bytes: 47 })],
    ['overflow count int32', makeAsub(2, [], { count: 0x15555556, bytes: 12 })],
    ['overflow count u32max', makeAsub(2, [], { count: 0xffffffff, bytes: 12 })],
  ];
  const f32 = Math.fround;
  assert.equal(
    readAsubSubData(undefined, () => 0),
    undefined,
  );
  assert.equal(decodeAshfoxSubSpans(undefined), undefined);
  for (const [label, bytes] of invalid) {
    assert.equal(
      readAsubSubData(bytes, () => 0),
      undefined,
      `spec reject ${label}`,
    );
    assert.equal(decodeAshfoxSubSpans(bytes), undefined, `three reject ${label}`);
  }
  const emptyDecoded = decodeAshfoxSubSpans(empty);
  assert.equal(emptyDecoded?.subRes, 2);
  assert.equal(emptyDecoded?.byCell.size, 0);

  const padded = new Uint8Array(valid.byteLength + 7);
  padded.set(valid, 3);
  const subData = decodeAshfoxSubSpans(padded.subarray(3, 3 + valid.byteLength))!;
  assert.equal(subData.subRes, 2);
  assert.deepEqual(subData.byCell.get(0), [
    {
      cellIdx: 0,
      walkable: true,
      portal: true,
      road: false,
      skyAccess: 64 / 255,
      floorY: f32(1.3),
      ceilingY: f32(5.7),
    },
    {
      cellIdx: 0,
      walkable: true,
      portal: false,
      road: true,
      skyAccess: 191 / 255,
      floorY: f32(-8.25),
      ceilingY: f32(-3.1),
    },
  ]);
  assert.deepEqual(subData.byCell.get(3), [
    {
      cellIdx: 3,
      walkable: false,
      portal: false,
      road: false,
      skyAccess: 1,
      floorY: f32(2.5),
      ceilingY: f32(6.2),
    },
  ]);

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
  {
    const grid = createEmptyElevationGrid(-32, -32, 32, 32);
    assert.equal(resolveCameraWaterSample(grid, { x: 0, y: -5, z: 0 }, 2).submerged, false);
    stampWaterTriCells(grid, 0, 0, 3.5, 0, 0, 3.5, 2, 0);
    assert.deepEqual(
      [
        [1, 1, 1],
        [1, 3, 1],
        [4.1, -5, 1],
      ].map(([x, y, z]) => resolveCameraWaterSample(grid, { x: x!, y: y!, z: z! }, 2).submerged),
      [true, false, false],
    );
  }
  await checkThreeWaterCompile();
};

registerTest(Promise.all([testThreeRejectsBeforeLoading(), testManifestParity()]));
