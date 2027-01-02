import * as chrome from '../../../engine-core/tests/support/chromeHarness';
import { REGIONAL_PAGE } from '../../../sdk/tests/support/regionalworld';
import { compileActors } from '../../../engine-core/tests/support/actors';
import { loadStdLibsCached } from '../../../engine-core/tests/support/stdlibs';
import path from 'node:path';
import { compileTestModels } from '../../../engine-core/tests/support/propmodel';
import { exportModelProductToGlb } from '../../../engine-core/tests/project/harness';
import { glbDecoderReady, parseGlb, readAccessor } from '../../../engine-core/tests/support/glb';
import { BUNDLE_MAX_FILES } from '../../../library/sdk/spec/worldDelivery';
import { readImpactMatrix, resolveImpact, type PlayImpact } from '../../../library/sdk/spec/impact';
import { source } from '../../../engine-core/tests/support/impact/vectors.json';
import assert from 'node:assert/strict';
import {
  compileGamePack,
  compileNodeBundle,
  readSnapshot,
  createVorbisEncoder,
  readGameAssetManifest,
  readVorbisComments,
} from '@ashfox/asset-build';
import { encodeWav, measure } from '@ashfox/audio-core';
import type { GameAssetPack } from '@ashfox/engine-core';
import type {
  Artifact,
  CatalogAsset,
  PackEncoder,
} from '../../../../packages/asset-build/src/bundle/contract';
import {
  readCatalogCrowdMeta as rc,
  type SoundVariantMeta,
} from '../../../../packages/asset-build/src/packs/runtimeProjector';
import { digest } from '../../../../packages/asset-build/src/shared/digest';

const gameAudioFixture = () => {
  const artifacts: Artifact[] = [];
  const assets = ['first', 'second'].map((id, index) => {
    const channels = index === 0 ? 1 : 2;
    const variants = [
      { id: 'z_loop', frames: 4800, playback: { kind: 'loop', startFrame: 0, endFrame: 4800 } },
      { id: 'a_short', frames: 287999, playback: { kind: 'oneshot' } },
      { id: 'm_long', frames: 288000, playback: { kind: 'oneshot' } },
    ] as const;
    const prepared = variants.map((variant) => {
      const pcm = new Float64Array(variant.frames * channels).fill((index + 1) / 32);
      const bytes = encodeWav(pcm, 48000, channels);
      const path = `assets/${id}/${variant.id}.wav`;
      artifacts.push({ path, bytes });
      return {
        file: { path, sha256: digest(bytes), byteLength: bytes.length },
        meta: {
          ...variant,
          sampleRate: 48000,
          channels,
          ...measure(pcm, channels),
        } satisfies SoundVariantMeta,
      };
    });
    return {
      id,
      kind: 'sound',
      directory: id,
      files: prepared.map((p) => p.file),
      metadata: { variants: prepared.map((p) => p.meta) },
    } satisfies CatalogAsset;
  });
  const pack: GameAssetPack = {
    name: 'mixed',
    format: 'game_assets',
    directory: 'pack',
    archive: true,
    audio: 'wav',
    unitsPerMeter: 1,
    pixelsPerUnit: 16,
    spriteFilter: 'nearest',
    assets: ['second', 'first', 'first'].map((source, index) => ({
      source,
      id: `sound.${2 - index}`,
      path: `audio/${2 - index}`,
    })),
  };
  return { pack, assets, artifacts };
};

const main = async () => {
  const workspace = readSnapshot(
    path.resolve(__dirname, '../../../library/impacts/.ashfoxworkspace.mjs'),
  );
  const output = await compileNodeBundle(workspace, 'hits', undefined, { noCache: true });
  const read = (file: string) => {
    const artifact = output.artifacts.find((a) => a.path.endsWith('/game-assets/' + file))!;
    return JSON.parse(Buffer.from(artifact.bytes).toString());
  };
  const catalog = readGameAssetManifest(read('manifest.json'));
  const { bindings } = readImpactMatrix(read(catalog.impacts!.path), catalog.assets);
  const all = ['plate', 'leather', 'stone', 'wood', 'flesh', 'earth'];
  const origin: PlayImpact = {
    ...source,
    point: [0, 0, 0],
    normal: [0, 1, 0],
    attachment: 'world',
  };
  for (const [weapons, surfaces, speeds] of [
    [['blade', 'blunt', 'fist', 'shield', 'fall'], all, [1, 4, 9]],
    [['arrow'], all, [5, 20, 45]],
    [['footstep'], [...all, 'grass', 'cork', 'snow', 'shallow_water'], [1, 2, 4]],
    [['equipment', 'pickup'], all.slice(0, 2), [1, 2, 4]],
  ] as const)
    for (const weapon of weapons)
      for (const surface of surfaces) {
        const event = { ...origin, weapon, surface };
        const hit = (speed: number) =>
          resolveImpact({ ...event, speed }, bindings, () => true).response.sounds;
        assert.equal(hit(0), null);
        const gain = (speed: number) => hit(speed)!.reduce((sum, s) => sum + s.gain, 0);
        for (const speed of speeds) {
          const ids = hit(speed)?.map((s) => s.sound);
          const material = surface === 'cork' ? 'leather' : surface === 'grass' ? 'earth' : surface;
          assert.deepEqual(
            ids,
            weapon === 'footstep' && !['flesh', 'leather'].includes(material)
              ? ['sfx.sole_' + material]
              : ['sfx.' + weapon, 'sfx.' + material],
          );
          assert.ok(Math.abs(gain(speed + 0.001) - gain(speed - 0.001)) < 0.001);
        }
        assert.ok(hit(speeds[0])!.at(-1)!.cents > hit(speeds[2])!.at(-1)!.cents);
      }
  const { pack, assets, artifacts } = gameAudioFixture();
  const real = await createVorbisEncoder();
  let active = 0,
    peak = 0,
    calls = 0;
  const encoder: PackEncoder = {
    fingerprint: real.fingerprint,
    encode: async (wav, loop) => {
      calls++;
      peak = Math.max(peak, ++active);
      try {
        return await real.encode(wav, loop);
      } finally {
        active--;
      }
    },
  };
  const compiled = await compileGamePack(pack, assets, artifacts, encoder);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(calls, 4);
  const files = new Map(compiled.map(({ path, bytes }) => [path, bytes]));
  const manifest = readGameAssetManifest(
    JSON.parse(Buffer.from(files.get('game-assets/manifest.json')!).toString()),
  );
  assert.deepEqual(
    manifest.assets.map((a) => a.id),
    ['sound.0', 'sound.1', 'sound.2'],
  );
  for (const asset of manifest.assets) {
    assert.equal(asset.kind, 'sound');
    const loopVar = asset.variants.find((v) => v.id === 'z_loop')!;
    const tags = readVorbisComments(files.get(`game-assets/${loopVar.file}`)!);
    assert.equal(tags.LOOPSTART, '0');
    assert.equal(tags.LOOPLENGTH, '4800');
  }
  const repeated = await compileGamePack(
    { ...pack, assets: [...pack.assets].reverse() },
    assets,
    artifacts,
    encoder,
  );
  assert.deepEqual(
    repeated.map((a) => [a.path, digest(a.bytes)]),
    compiled.map((a) => [a.path, digest(a.bytes)]),
  );

  // Codec modes + fail-closed budgets, missing source, and collision preflight.
  const single = { ...pack, archive: false, assets: [pack.assets[0]!] };
  await assert.rejects(compileGamePack({ ...single, audio: 'ogg' }, assets, artifacts), {
    code: 'pack.encoder',
  });
  const failEnc: PackEncoder = {
    fingerprint: 'fail',
    encode: async () => {
      throw new Error('must not run');
    },
  };
  const tooMany = {
    ...pack,
    audio: 'ogg' as const,
    assets: Array.from({ length: BUNDLE_MAX_FILES }, (_, i) => ({
      id: `sound.${i}`,
      source: 'first',
      path: `audio/${i}`,
    })),
  };
  await assert.rejects(compileGamePack(tooMany, assets, artifacts, failEnc), {
    code: 'output.budget',
  });
  await assert.rejects(
    compileGamePack(
      {
        ...pack,
        assets: [...pack.assets, { id: 'z.missing', source: 'missing', path: 'missing' }],
      },
      assets,
      artifacts,
      failEnc,
    ),
    { code: 'pack.source' },
  );
  await assert.rejects(
    compileGamePack(
      {
        ...pack,
        assets: [...pack.assets, { id: 'z.collision', source: 'first', path: 'audio/0' }],
      },
      assets,
      artifacts,
      failEnc,
    ),
    { code: 'pack.collision' },
  );
  const raw =
    '{"schemaVersion":2,"boneCount":1,"texelsPerBone":3,"width":3,"height":1,"fps":15,"format":"rgba16f","clips":{"idle":{"id":0,"clipId":"i","startRow":0,"frameCount":1,"durationSeconds":1,"loop":"loop"}}}';
  const [b, p, e] = [new Uint8Array(24), { batBinPath: 'b', batJsonPath: 'j' }, [] as string[]];
  const j = Buffer.from(raw);
  const em = (_: string | undefined, t: string) => (e.push(t), t);
  const bat = (f: Partial<typeof p>, r: Record<string, Uint8Array>) =>
    rc('h', { ...f, wavPaths: new Map() }, (k) => r[k], em);
  assert.ok(bat({}, {}) === undefined && bat(p, { b, j }) && e.join() === 'h.bat.bin,h.bat.json');
  const ck = (x: { code?: string }) => x.code === 'pack.source' && !e.length;
  for (const [f, r] of [
    [{ batBinPath: 'b' }, { b }],
    [p, { b, j: Buffer.from('{bad') }],
    [p, { b, j: Buffer.from(raw.replace(':2', ':1')) }],
    [p, { b: new Uint8Array(8), j }],
  ] as const)
    assert.throws(() => ((e.length = 0), bat(f, r)), ck);
  const names = ['village_wall', 'wall_lantern'] as const;
  for (const field of [
    'uv_scroll = ("shader", 0);',
    'uv_scroll = (1, 0); uv_scroll = (2, 0);',
    'hit_flash = (0, 0, 0, 2);',
    'outline = ((0, 0, 0, 0), (1, 2, 0, 0, 0), (1, 3, 0, 0, 0));',
  ])
    assert.throws(
      () => compileTestModels(names, 'material opaque { ' + field + ' }'),
      /Model compile failed/,
    );
  const horse = loadStdLibsCached().get('std/asset/creature/classic/bay_courser')!;
  const [actor] = compileActors({
    bay_courser: horse.replace(
      'motion listen : rig.QuadrupedRig {',
      `motion listen : rig.QuadrupedRig { set = ears; cue 1s event "notice" id notice;
        expression face { at 0.5s..1s = blink; at 1s..1.5s = half; }`,
    ),
  });
  const { rigContract, rigSockets } = actor!.telemetry!;
  const motion = await exportModelProductToGlb(actor!, {
    exportOptions: { includeLods: false, hooks: actor!.hooks, rigContract, rigSockets },
  });
  const set = motion.files.find((f) => f.path === 'motions/ears.motion.glb');
  assert.ok(set?.kind === 'binary');
  const { doc } = parseGlb(set.data);
  assert.equal(doc.meshes, undefined);
  assert.doesNotMatch(JSON.stringify(doc.nodes), /ashfoxPatch|lowered|slit/);
  assert.equal(doc.animations?.length, 1);
  assert.ok(
    !parseGlb(motion.bytes).doc.animations?.some((a) => a.name === doc.animations![0]!.name),
  );
  assert.match(JSON.stringify(doc.animations), /notice/);
  const models = compileTestModels(names, 'material opaque { uv_scroll = (1, 0); }');
  const parts = await Promise.all(
    [...names, 'courser', 'courser_damaged'].map(async (id) => {
      const model = models.get(id) ?? actor!;
      const { bytes } = model === actor ? motion : await exportModelProductToGlb(model);
      const artifacts = [
        ...(id === 'courser' ? [{ path: 'models/' + set.path, bytes: set.data }] : []),
        { path: `models/${id}.glb`, bytes },
        { path: `models/${id}.hooks.json`, bytes: Buffer.from(JSON.stringify(model.hooks)) },
      ];
      return {
        id,
        kind: 'model' as const,
        directory: 'models',
        metadata: { clips: [] },
        files: artifacts.map(({ path, bytes }) => ({
          path,
          sha256: digest(bytes),
          byteLength: bytes.length,
        })),
        artifacts,
      };
    }),
  );
  const packed = await compileGamePack(
    {
      ...single,
      assets: [...names, 'courser', 'pony', 'courser_damaged'].map((id) => ({
        id,
        source: id === 'pony' ? 'courser' : id,
        path: 'models/' + id,
      })),
    },
    parts,
    parts.flatMap((part) => part.artifacts),
  );
  assert.ok(packed.some((file) => file.path.endsWith('world_props_atlas.png')));
  const shipped = packed.filter((f) => f.path.endsWith('/motions/ears.glb'));
  assert.deepEqual(
    shipped.map((f) => digest(f.bytes)),
    [digest(set.data)],
  );
  const catalogFile = packed.find((f) => f.path === 'game-assets/manifest.json')!;
  const wire = JSON.parse(Buffer.from(catalogFile.bytes).toString());
  const record = readGameAssetManifest(wire).motions![0]!;
  assert.deepEqual(record.models, ['courser', 'pony']);
  assert.equal(record.clips[0]!.clipId, doc.animations![0]!.name);
  const playback = await chrome
    .runBrowserModule(
      `${REGIONAL_PAGE}
    import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    export async function run({manifest, model, motion, wasm}) {
      const loader = new GLTFLoader(), renderer = new THREE.WebGLRenderer(), scene = new THREE.Scene();
      loader.loadAsync = async () => loader.parseAsync(await (await fetch(model)).arrayBuffer(), '');
      manifest.assets.find(a => a.id === 'courser').damageState = {state:'intact', baseId:'courser'};
      let reads = 0, cues = 0;
      const game = createAshfoxRuntime({scene, renderer, loader, manifest,
        fetchFn: url => fetch(url.endsWith('.wasm') ? wasm : (++reads, motion))});
      const set = await game.loadMotionSet('ears');
      for (const id of ['pony', 'courser', 'courser_damaged']) {
        const actor = await game.spawn(id, {world:{bindDynamicEntity:()=>()=>{}}});
        actor.onCue('notice', () => cues++);
        for (const state of id === 'pony' ? ['intact'] : ['damaged', 'intact']) {
          await actor.setDamageState(state);
          if (actor.id !== id || !actor.play('walk')) throw Error(id);
          if (state === 'damaged') {
            try { set.attach(actor); throw Error(id); } catch (e) { if (!/Invalid motion/.test(e)) throw e; }
            continue;
          }
          const detach = set.attach(actor);
          if (!actor.play('idle')) throw Error('idle');
          const face = expected => actor.root.traverse(m => {
            if (m.isMesh && m.userData.ashfoxChoice !== expected) throw Error('face ' + expected);
          });
          actor.update(.75);
          face(9);
          try { set.attach(actor); throw Error(id); } catch (e) { if (!/Duplicate motion/.test(e)) throw e; }
          face(9);
          actor.update(.5);
          face(18);
          renderer.render(scene, new THREE.PerspectiveCamera());
          actor.update(.75);
          face(0);
          actor.stop(); detach();
        }
        actor.dispose();
        actor.dispose();
        try { set.attach(actor); throw Error(id); } catch (e) { if (!/Invalid motion/.test(e)) throw e; }
      }
      set.release(); (await game.loadMotionSet('ears')).release();
      game.dispose(); renderer.dispose();
      return {reads,cues};
    }`,
      {
        manifest: wire,
        model: 'data:model/gltf-binary;base64,' + Buffer.from(motion.bytes).toString('base64'),
        motion: 'data:model/gltf-binary;base64,' + Buffer.from(set.data).toString('base64'),
        wasm: chrome.voxelModuleUrl(),
      },
    )
    .finally(chrome.closeSharedChrome);
  assert.deepEqual(playback, { reads: 2, cues: 3 });
  await glbDecoderReady;
  for (const file of packed.filter((f) => names.some((n) => f.path.endsWith('/' + n + '.glb')))) {
    const { doc, bin } = parseGlb(file.bytes);
    const bindings = doc.materials!.map((m) => m.extras?.ashfoxMaterialEffects);
    const material = bindings.findIndex(Boolean);
    const { rects, slots } = bindings[material]!;
    assert.deepEqual(slots.uv_scroll, [[1, 0]]);
    const face = doc.meshes.flatMap((m) => m.primitives).find((p) => p.material === material)!;
    const uv = readAccessor(doc, bin, face.attributes.TEXCOORD_0!).slice(0, 8);
    const [u, v] = [0, 1].map((axis) => uv.filter((_, i) => i % 2 === axis));
    const x = Math.min(...u),
      y = Math.min(...v);
    const rect = rects.find(([a, b]) => a === x && b === y);
    assert.ok(rect);
    assert.ok(Math.abs(x + rect[2] - Math.max(...u)) < 1e-9);
    assert.ok(Math.abs(y + rect[3] - Math.max(...v)) < 1e-9);
  }
  const gj = Buffer.from('{"asset":{"version":"2.0"}} ');
  const glb = Buffer.alloc(20 + gj.length);
  [0x46546c67, 2, glb.length, gj.length, 0x4e4f534a].forEach((v, i) => glb.writeUInt32LE(v, i * 4));
  gj.copy(glb, 20);
  const sha = '0'.repeat(64);
  const hf = (b?: Uint8Array, decl = true) => {
    const f = { path: 'assets/h/h.glb', sha256: sha, byteLength: glb.length };
    const h = { path: 'assets/h/h.hooks.json', sha256: sha, byteLength: b?.length ?? 1 };
    const meta = { id: 'h', kind: 'model' as const, directory: 'h', metadata: { clips: [] } };
    const arts = [{ path: f.path, bytes: glb }, ...(b ? [{ path: h.path, bytes: b }] : [])];
    const pk = { ...single, assets: [{ source: 'h', id: 'm.h', path: 'm/h' }] };
    return compileGamePack(pk, [{ ...meta, files: decl ? [f, h] : [f] }], arts);
  };
  const hM = async (b: Uint8Array) =>
    readGameAssetManifest(JSON.parse(Buffer.from((await hf(b))[1]!.bytes).toString()))
      .assets[0] as { colliders?: unknown; damageState?: unknown };
  const col = { profile: 'prop', aabb: { min: [0, 0, 0], max: [1, 1, 1] }, colliders: [] };
  const dmg = { state: 'intact' };
  const hErr = (x: { code?: string; message?: string }) =>
    x.code === 'pack.source' && String(x.message).includes('h.hooks.json');
  await assert.rejects(hf(undefined, false), /Missing asset hooks/);
  assert.deepEqual((await hM(Buffer.from(JSON.stringify({ colliders: col })))).colliders, col);
  const validH = await hM(Buffer.from(JSON.stringify({ colliders: col, damageState: dmg })));
  assert.deepEqual([validH.colliders, validH.damageState], [col, dmg]);
  for (const s of [
    undefined,
    '{',
    '[]',
    '{"anchors":[]}',
    '{"colliders":false}',
    JSON.stringify({ colliders: col, damageState: false }),
  ])
    await assert.rejects(hf(s === undefined ? undefined : Buffer.from(s)), hErr);
  console.log('game audio: shared encode bound, preflight, and byte parity ok');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
